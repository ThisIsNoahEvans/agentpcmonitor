// Permissioned remote maintenance (issue #60).
//
// Fleet module contract (see docs/management.md):
//   collect({pc, now})                    every machine: advertise what this machine allows
//   sample({snapshot, now, dataDir})      host: per-machine availability -> snapshot.fleet.management
//   action({body, role, send, now, snapshot})  host: POST /api/fleet/management
//   execute({payload, now})               companion (and the host for itself): preview / run
//
// Safety model:
//   - Off unless APM_MANAGEMENT=1 on the machine that would do the work. Every operation
//     is also individually allowlisted there (services, cleanup roots, tasks, updates).
//   - No arbitrary shell: only the fixed operations below, run with execFile argv.
//   - Admin role only, one explicit machine per request (never "all").
//   - Two-step: preview -> confirm. The confirm must repeat the machine's hostname and
//     present a single-use preview id that expires; the target machine re-checks with its
//     own single-use token and runs only what it previewed (replay protection on both ends).
//   - Every attempt, including refusals, is appended to an audit log on the host and the
//     target machine.
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

export const KINDS = ['service-restart', 'process-stop', 'storage-cleanup', 'monitor-update', 'maintenance', 'wake'];
export const PREVIEW_TTL_MS = 2 * 60_000;
const COLLECT_TTL_MS = 30_000;
const KILL_GRACE_MS = 5_000;
const MAX_PENDING = 32;
const NAME_RE = /^[A-Za-z0-9@._:-]{1,100}$/;
const MAC_RE = /^[0-9a-f]{2}([:-][0-9a-f]{2}){5}$/i;
const SHA_RE = /^[0-9a-f]{40}$/;

/** Predefined maintenance tasks. Fixed argv; nothing from the request reaches them. */
export const TASKS = {
  'docker-builder-prune': { label: 'Prune Docker build cache', cmd: 'docker', args: ['builder', 'prune', '--force'], platforms: ['linux', 'darwin', 'win32'] },
  'npm-cache-verify': { label: 'Verify and garbage-collect the npm cache', cmd: 'npm', args: ['cache', 'verify'], platforms: ['linux', 'darwin', 'win32'] },
  'journal-vacuum': { label: 'Trim user journal to 14 days', cmd: 'journalctl', args: ['--user', '--vacuum-time=14d'], platforms: ['linux'] },
};

const SUPPORT = {
  'service-restart': { linux: 'systemctl --user', darwin: 'launchctl kickstart' },
  'process-stop': { linux: 'ps + signals', darwin: 'ps + signals' },
};

const list = (v) => String(v || '').split(',').map((s) => s.trim()).filter(Boolean);
const expandHome = (p, home) => (p === '~' ? home : p.startsWith('~/') ? path.join(home, p.slice(2)) : p);
const digest = (v) => crypto.createHash('sha256').update(JSON.stringify(v ?? null)).digest('hex');
const nonce = () => crypto.randomBytes(16).toString('hex');
const isObj = (v) => v && typeof v === 'object' && !Array.isArray(v);

/** Parse this machine's opt-in configuration from the environment. */
export function readConfig(env = process.env, home = os.homedir()) {
  const cleanup = {};
  for (const entry of list(env.APM_MANAGEMENT_CLEANUP)) {
    const m = /^([A-Za-z0-9._-]{1,40})=(.+?)(?::(\d{1,4}))?$/.exec(entry);
    if (!m) continue;
    const root = path.resolve(expandHome(m[2], home));
    // Never the filesystem root, the home directory itself, or anything above home.
    if (!path.isAbsolute(root) || root === path.parse(root).root || root === home || home.startsWith(root + path.sep)) continue;
    if (root.split(path.sep).filter(Boolean).length < 2) continue;
    cleanup[m[1]] = { root, days: Math.max(1, Number(m[3] || 7)) };
  }
  const mac = String(env.APM_MANAGEMENT_WOL_MAC || '').trim();
  return {
    enabled: env.APM_MANAGEMENT === '1',
    services: list(env.APM_MANAGEMENT_SERVICES).filter((s) => NAME_RE.test(s)),
    cleanup,
    tasks: list(env.APM_MANAGEMENT_TASKS).filter((t) => Object.hasOwn(TASKS, t)),
    update: env.APM_MANAGEMENT_UPDATE === '1',
    updateRef: /^[A-Za-z0-9._/-]{1,80}$/.test(env.APM_MANAGEMENT_UPDATE_REF || '') ? env.APM_MANAGEMENT_UPDATE_REF : 'origin/main',
    wakeSelf: MAC_RE.test(mac) ? { mac: mac.toLowerCase().replace(/-/g, ':'), broadcast: /^[\d.]{7,15}$/.test(env.APM_MANAGEMENT_WOL_BROADCAST || '') ? env.APM_MANAGEMENT_WOL_BROADCAST : '255.255.255.255' } : null,
    wakeOthers: env.APM_MANAGEMENT_WOL === '1',
    runawayCpu: Number(env.APM_MANAGEMENT_RUNAWAY_CPU) > 0 ? Number(env.APM_MANAGEMENT_RUNAWAY_CPU) : 80,
    runawayRssMb: Number(env.APM_MANAGEMENT_RUNAWAY_MEM_MB) > 0 ? Number(env.APM_MANAGEMENT_RUNAWAY_MEM_MB) : 4096,
  };
}

/**
 * deps (all injectable; tests pass fakes):
 *   env, platform, uid, selfPid, parentPid, home, dataDir, repoDir, pollMs
 *   listProcesses() -> [{pid, uid, cpu, rssKb, start, comm}] | null (unsupported)
 *   signal(pid, sig), isAlive(pid), restartService(name)
 *   scanFiles(root, {olderThanMs}) -> {files:[{rel,size,mtimeMs}], truncated}
 *   statFile(path) -> {isFile,size,mtimeMs}|null, realpath(p), removeFile(p)
 *   git(args) -> stdout, runTask(cmd, args) -> stdout, sendMagicPacket(mac, broadcast)
 */
export function createManagement(deps = {}) {
  const env = deps.env || process.env;
  const home = deps.home || os.homedir();
  const config = readConfig(env, home);
  const platform = deps.platform || process.platform;
  let dataDir = deps.dataDir || (env.APM_DATA_DIR ? expandHome(env.APM_DATA_DIR, home) : path.join(home, '.local', 'share', 'agentpcmonitor'));
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  // ---- audit -------------------------------------------------------------
  async function audit(file, entry, now) {
    try {
      await fs.mkdir(dataDir, { recursive: true, mode: 0o700 });
      await fs.appendFile(path.join(dataDir, file), `${JSON.stringify({ ts: new Date(now).toISOString(), ...entry })}\n`, { mode: 0o600 });
    } catch {}
  }

  async function readAudit(limit = 50) {
    try {
      const raw = await fs.readFile(path.join(dataDir, 'management-audit.log'), 'utf8');
      return raw.trim().split('\n').slice(-limit).reverse().map((l) => {
        try { return JSON.parse(l); } catch { return null; }
      }).filter(Boolean);
    } catch {
      return [];
    }
  }

  // ---- target-machine side ----------------------------------------------
  const plans = new Map(); // token -> {kind, target, plan, expiresAt}
  const seenNonces = new Map(); // nonce -> expiresAt
  let collected = null;

  function prune(now) {
    for (const [k, v] of plans) if (v.expiresAt <= now) plans.delete(k);
    for (const [k, v] of seenNonces) if (v <= now) seenNonces.delete(k);
  }

  async function runaways() {
    const rows = await deps.listProcesses();
    if (!rows) return null;
    return rows
      .filter((p) => p.uid === deps.uid && p.pid > 1 && p.pid !== deps.selfPid && p.pid !== deps.parentPid)
      .filter((p) => p.cpu >= config.runawayCpu || p.rssKb / 1024 >= config.runawayRssMb)
      .sort((a, b) => b.cpu - a.cpu || b.rssKb - a.rssKb)
      .slice(0, 8)
      .map((p) => ({ pid: p.pid, comm: p.comm, cpu: Math.round(p.cpu), rssMb: Math.round(p.rssKb / 1024), start: p.start }));
  }

  function capability(kind, extra = {}) {
    const os = SUPPORT[kind];
    if (os && !os[platform]) return { supported: false, reason: `Not supported on ${platform}`, ...extra };
    return { supported: true, ...extra };
  }

  async function describe(now) {
    if (!config.enabled) return { version: 1, enabled: false, platform, reason: 'APM_MANAGEMENT is not 1 on this machine' };
    let runaway = null;
    try {
      runaway = SUPPORT['process-stop'][platform] ? await runaways() : null;
    } catch {}
    const tasks = config.tasks.filter((t) => TASKS[t].platforms.includes(platform)).map((id) => ({ id, label: TASKS[id].label }));
    return {
      version: 1,
      enabled: true,
      platform,
      checkedAt: now,
      ops: {
        'service-restart': config.services.length ? capability('service-restart', { targets: config.services }) : { supported: false, reason: 'No services allowlisted' },
        'process-stop': runaway ? capability('process-stop', { targets: runaway, thresholds: { cpu: config.runawayCpu, rssMb: config.runawayRssMb } }) : { supported: false, reason: SUPPORT['process-stop'][platform] ? 'Process list unavailable' : `Not supported on ${platform}` },
        'storage-cleanup': Object.keys(config.cleanup).length ? { supported: true, targets: Object.entries(config.cleanup).map(([id, c]) => ({ id, days: c.days })) } : { supported: false, reason: 'No cleanup roots allowlisted' },
        'monitor-update': config.update ? { supported: true, ref: config.updateRef } : { supported: false, reason: 'Updates not enabled' },
        maintenance: tasks.length ? { supported: true, targets: tasks } : { supported: false, reason: 'No tasks allowlisted for this OS' },
      },
      wake: config.wakeSelf,
    };
  }

  async function collect({ now = Date.now() } = {}) {
    if (!collected || now - collected.at >= COLLECT_TTL_MS) {
      collected = { at: now, value: describe(now) };
    }
    return collected.value;
  }

  // Build the exact plan the run step will be held to.
  async function plan(kind, target, now) {
    if (kind === 'service-restart') {
      if (!SUPPORT[kind][platform]) throw refusal(`Not supported on ${platform}`);
      if (typeof target !== 'string' || !config.services.includes(target)) throw refusal('Service is not allowlisted');
      return { service: target, method: SUPPORT[kind][platform] };
    }
    if (kind === 'process-stop') {
      if (!SUPPORT[kind][platform]) throw refusal(`Not supported on ${platform}`);
      if (!isObj(target) || !Number.isInteger(target.pid) || typeof target.start !== 'string') throw refusal('Invalid process');
      const found = (await runaways() || []).find((p) => p.pid === target.pid && p.start === target.start);
      if (!found) throw refusal('Process is not a current runaway owned by the monitor user');
      return { ...found, signal: `SIGTERM, then SIGKILL after ${KILL_GRACE_MS / 1000}s` };
    }
    if (kind === 'storage-cleanup') {
      const c = typeof target === 'string' && Object.hasOwn(config.cleanup, target) ? config.cleanup[target] : null;
      if (!c) throw refusal('Cleanup root is not allowlisted');
      const { files, truncated } = await deps.scanFiles(c.root, { olderThanMs: now - c.days * 86_400_000 });
      files.sort((a, b) => (a.rel < b.rel ? -1 : 1));
      const bytes = files.reduce((s, f) => s + f.size, 0);
      return { target, olderThanDays: c.days, count: files.length, bytes, truncated, sample: files.slice(0, 12).map((f) => f.rel), files };
    }
    if (kind === 'monitor-update') {
      if (!config.update) throw refusal('Updates not enabled');
      await deps.git(['fetch', '--quiet', '--no-tags', 'origin']);
      const current = (await deps.git(['rev-parse', 'HEAD'])).trim();
      const next = (await deps.git(['rev-parse', '--verify', `${config.updateRef}^{commit}`])).trim();
      if (!SHA_RE.test(current) || !SHA_RE.test(next)) throw refusal('Could not resolve revisions');
      if (current === next) return { current, target: next, commits: 0, upToDate: true };
      try {
        await deps.git(['merge-base', '--is-ancestor', current, next]);
      } catch {
        throw refusal('Update is not a fast-forward');
      }
      try {
        await deps.git(['verify-commit', next]);
      } catch {
        throw refusal('Target commit signature did not verify');
      }
      const commits = Number((await deps.git(['rev-list', '--count', `${current}..${next}`])).trim()) || 0;
      const subject = (await deps.git(['log', '-1', '--format=%s', next])).trim().slice(0, 120);
      return { current, target: next, commits, subject, verified: true };
    }
    if (kind === 'maintenance') {
      if (typeof target !== 'string' || !config.tasks.includes(target) || !TASKS[target].platforms.includes(platform)) throw refusal('Task is not allowlisted');
      const t = TASKS[target];
      return { task: target, label: t.label, command: [t.cmd, ...t.args].join(' ') };
    }
    throw refusal('Unknown operation');
  }

  async function perform(kind, p, now) {
    if (kind === 'service-restart') {
      await deps.restartService(p.service);
      return { outcome: 'restarted' };
    }
    if (kind === 'process-stop') {
      const still = (await deps.listProcesses() || []).find((x) => x.pid === p.pid);
      if (!still || still.start !== p.start || still.comm !== p.comm || still.uid !== deps.uid) throw refusal('Process changed since preview');
      deps.signal(p.pid, 'SIGTERM');
      const deadline = Date.now() + (deps.killGraceMs ?? KILL_GRACE_MS);
      while (deps.isAlive(p.pid) && Date.now() < deadline) await sleep(deps.pollMs ?? 200);
      if (!deps.isAlive(p.pid)) return { outcome: 'terminated' };
      deps.signal(p.pid, 'SIGKILL');
      return { outcome: 'killed' };
    }
    if (kind === 'storage-cleanup') {
      const root = await deps.realpath(config.cleanup[p.target].root);
      let removed = 0;
      let freed = 0;
      let skipped = 0;
      for (const f of p.files) {
        const full = path.join(root, f.rel);
        try {
          const dir = await deps.realpath(path.dirname(full));
          const st = await deps.statFile(full);
          if ((dir !== root && !dir.startsWith(root + path.sep)) || !st?.isFile || st.size !== f.size || st.mtimeMs !== f.mtimeMs) {
            skipped++;
            continue;
          }
          await deps.removeFile(full);
          removed++;
          freed += f.size;
        } catch {
          skipped++;
        }
      }
      return { outcome: 'cleaned', removed, freed, skipped };
    }
    if (kind === 'monitor-update') {
      if (p.upToDate) return { outcome: 'up-to-date' };
      const head = (await deps.git(['rev-parse', 'HEAD'])).trim();
      if (head !== p.current) throw refusal('Repository changed since preview');
      await deps.git(['verify-commit', p.target]);
      await deps.git(['merge', '--ff-only', '--quiet', p.target]);
      const after = (await deps.git(['rev-parse', 'HEAD'])).trim();
      if (after !== p.target) throw new Error('Update did not land on the previewed commit');
      return { outcome: 'updated', head: after, note: 'Restart the monitor service to load the update' };
    }
    if (kind === 'maintenance') {
      const t = TASKS[p.task];
      const out = await deps.runTask(t.cmd, t.args);
      return { outcome: 'done', output: String(out || '').slice(-600) };
    }
    throw refusal('Unknown operation');
  }

  function publicPlan(kind, p) {
    if (kind !== 'storage-cleanup') return p;
    const { files, ...rest } = p;
    return rest;
  }

  /** Target machine: handle a preview or run request delivered by the host. */
  async function execute({ payload, now = Date.now() } = {}) {
    prune(now);
    const p = isObj(payload) ? payload : {};
    const kind = KINDS.includes(p.kind) && p.kind !== 'wake' ? p.kind : null;
    const entry = { side: 'target', phase: p.phase, kind: kind || String(p.kind).slice(0, 30), target: summarize(p.target) };
    const fail = async (error) => {
      await audit('management-audit.log', { ...entry, result: 'refused', reason: error }, now);
      return { ok: false, error };
    };
    if (!config.enabled) return fail('Management is not enabled on this machine');
    if (p.v !== 1 || !kind || !['preview', 'run'].includes(p.phase)) return fail('Invalid request');
    if (typeof p.nonce !== 'string' || !/^[0-9a-f]{32}$/.test(p.nonce)) return fail('Invalid nonce');
    if (!Number.isFinite(p.expiresAt) || p.expiresAt <= now || p.expiresAt > now + PREVIEW_TTL_MS + 30_000) return fail('Request expired');
    if (seenNonces.has(p.nonce)) return fail('Replay refused');
    seenNonces.set(p.nonce, p.expiresAt);
    try {
      if (p.phase === 'preview') {
        if (plans.size >= MAX_PENDING) return fail('Too many pending previews');
        const full = await plan(kind, p.target, now);
        const token = nonce();
        const expiresAt = now + PREVIEW_TTL_MS;
        plans.set(token, { kind, target: p.target, plan: full, digest: digest(full), expiresAt });
        await audit('management-audit.log', { ...entry, result: 'previewed' }, now);
        return { ok: true, token, digest: digest(full), plan: publicPlan(kind, full), expiresAt };
      }
      const held = typeof p.token === 'string' ? plans.get(p.token) : null;
      if (held) plans.delete(p.token); // single use, whatever happens next
      if (!held || held.expiresAt <= now) return fail('Preview expired or already used');
      if (held.kind !== kind || digest(held.target) !== digest(p.target) || held.digest !== p.digest) return fail('Request does not match the preview');
      const result = await perform(kind, held.plan, now);
      collected = null;
      await audit('management-audit.log', { ...entry, result: 'ok', outcome: result.outcome }, now);
      return { ok: true, ...result };
    } catch (err) {
      if (err.refusal) return fail(err.message);
      await audit('management-audit.log', { ...entry, result: 'error', reason: String(err.message).slice(0, 160) }, now);
      return { ok: false, error: 'Operation failed' };
    }
  }

  // ---- host side ---------------------------------------------------------
  const previews = new Map(); // previewId -> {...}
  const wakeBook = new Map(); // pc.id -> {mac, broadcast, hostname, seen}
  let wakeLoaded = false;

  async function loadWake() {
    if (wakeLoaded) return;
    wakeLoaded = true;
    try {
      const raw = JSON.parse(await fs.readFile(path.join(dataDir, 'management-wake.json'), 'utf8'));
      for (const [id, w] of Object.entries(raw)) if (MAC_RE.test(w?.mac || '')) wakeBook.set(id, w);
    } catch {}
  }

  async function saveWake() {
    try {
      await fs.mkdir(dataDir, { recursive: true, mode: 0o700 });
      await fs.writeFile(path.join(dataDir, 'management-wake.json'), JSON.stringify(Object.fromEntries(wakeBook)), { mode: 0o600 });
    } catch {}
  }

  function availability(pc) {
    const m = pc.extensions?.management;
    const wake = wakeBook.has(pc.id) && config.wakeOthers && pc.id !== 'local';
    const base = { id: pc.id, hostname: pc.hostname, status: pc.status, wake: wake && pc.status !== 'online' };
    if (!m || !isObj(m)) return { ...base, available: false, reason: pc.id === 'local' ? 'Management module not loaded' : 'Not a paired companion' };
    if (!m.enabled) return { ...base, available: false, reason: 'Disabled on this machine', platform: m.platform };
    if (pc.status !== 'online') return { ...base, available: false, reason: `Machine is ${pc.status}`, platform: m.platform };
    return { ...base, available: true, platform: m.platform };
  }

  async function sample({ snapshot, now = Date.now(), dataDir: dir } = {}) {
    if (dir) dataDir = dir;
    await loadWake();
    let changed = false;
    for (const pc of snapshot?.pcs || []) {
      const w = pc.extensions?.management?.wake;
      if (pc.status === 'online' && isObj(w) && MAC_RE.test(w.mac || '')) {
        const prev = wakeBook.get(pc.id);
        if (!prev || prev.mac !== w.mac || prev.broadcast !== w.broadcast) changed = true;
        wakeBook.set(pc.id, { mac: w.mac, broadcast: w.broadcast || '255.255.255.255', hostname: pc.hostname, seen: now });
      }
    }
    if (changed) await saveWake();
    for (const [k, v] of previews) if (v.expiresAt <= now) previews.delete(k);
    const machines = {};
    for (const pc of snapshot?.pcs || []) machines[pc.id] = availability(pc);
    return { version: 1, hostWake: config.wakeOthers, machines, pending: previews.size };
  }

  function findPc(snapshot, pcId) {
    if (typeof pcId !== 'string' || !pcId || pcId === 'all') return null;
    return (snapshot?.pcs || []).find((pc) => pc.id === pcId) || null;
  }

  async function dispatch(pc, send, payload, now) {
    if (pc.id === 'local') return execute({ payload, now });
    if (typeof send !== 'function') return { ok: false, error: 'Companion channel unavailable' };
    const res = await send(pc.id, payload);
    return isObj(res) ? res : { ok: false, error: 'No response from companion' };
  }

  async function action({ body, role, send, now = Date.now(), snapshot } = {}) {
    const b = isObj(body) ? body : {};
    const op = String(b.op || '');
    const base = { side: 'host', op: op.slice(0, 20), role: role === 'admin' ? 'admin' : 'viewer', pcId: typeof b.pcId === 'string' ? b.pcId.slice(0, 80) : null };
    const refuse = async (error, extra = {}, status = 400) => {
      await audit('management-audit.log', { ...base, ...extra, result: 'refused', reason: error }, now);
      return { ok: false, status, error };
    };
    if (role !== 'admin') return refuse('Admin role required', {}, 403);
    for (const [k, v] of previews) if (v.expiresAt <= now) previews.delete(k);

    if (op === 'audit') return { ok: true, entries: await readAudit(Math.min(200, Number(b.limit) || 50)) };

    if (op === 'cancel') {
      const had = previews.delete(String(b.previewId || ''));
      return { ok: true, cancelled: had };
    }

    if (op === 'preview') {
      const kind = KINDS.includes(b.kind) ? b.kind : null;
      const extra = { kind: kind || String(b.kind).slice(0, 30), target: summarize(b.target) };
      if (!kind) return refuse('Unknown operation', extra);
      const pc = findPc(snapshot, b.pcId);
      if (!pc) return refuse('Choose one specific machine', extra);
      if (previews.size >= MAX_PENDING) return refuse('Too many pending previews', extra, 429);
      Object.assign(base, { hostname: pc.hostname });
      const id = nonce();
      const expiresAt = now + PREVIEW_TTL_MS;

      if (kind === 'wake') {
        await loadWake();
        const w = wakeBook.get(pc.id);
        if (!config.wakeOthers) return refuse('Wake-on-LAN is not enabled on the host', extra);
        if (pc.id === 'local') return refuse('The host cannot wake itself', extra);
        if (pc.status === 'online') return refuse('Machine is already online', extra);
        if (!w) return refuse('No Wake-on-LAN address known for this machine', extra);
        const planOut = { mac: w.mac, broadcast: w.broadcast, lastSeenOnline: w.seen };
        previews.set(id, { pcId: pc.id, hostname: pc.hostname, kind, target: null, plan: planOut, expiresAt });
        await audit('management-audit.log', { ...base, ...extra, result: 'previewed' }, now);
        return { ok: true, previewId: id, expiresAt, kind, plan: planOut, confirmPhrase: pc.hostname };
      }

      const avail = availability(pc);
      if (!avail.available) return refuse(avail.reason, extra, 409);
      const offered = pc.extensions.management.ops?.[kind];
      if (!offered?.supported) return refuse(offered?.reason || 'Operation not offered by this machine', extra, 409);
      const res = await dispatch(pc, send, { v: 1, phase: 'preview', kind, target: b.target, nonce: nonce(), expiresAt }, now);
      if (!res.ok) return refuse(res.error || 'Preview failed', extra, 409);
      previews.set(id, { pcId: pc.id, hostname: pc.hostname, kind, target: b.target, token: res.token, digest: res.digest, plan: res.plan, expiresAt: Math.min(expiresAt, res.expiresAt || expiresAt) });
      await audit('management-audit.log', { ...base, ...extra, result: 'previewed' }, now);
      return { ok: true, previewId: id, expiresAt: previews.get(id).expiresAt, kind, plan: res.plan, confirmPhrase: pc.hostname };
    }

    if (op === 'confirm') {
      const id = typeof b.previewId === 'string' ? b.previewId : '';
      const held = previews.get(id);
      if (held) previews.delete(id); // single use: a second confirm is a replay
      if (!held) return refuse('Preview expired or already used', {}, 409);
      const extra = { kind: held.kind, target: summarize(held.target), hostname: held.hostname };
      if (held.expiresAt <= now) return refuse('Preview expired', extra, 409);
      if (b.pcId !== held.pcId) return refuse('Machine does not match the preview', extra, 409);
      if (typeof b.confirmText !== 'string' || b.confirmText.trim() !== held.hostname) return refuse('Type the machine name to confirm', extra);
      const pc = findPc(snapshot, held.pcId);
      if (!pc) return refuse('Machine is no longer listed', extra, 409);

      try {
        let res;
        if (held.kind === 'wake') {
          if (pc.status === 'online') return refuse('Machine is already online', extra, 409);
          await deps.sendMagicPacket(held.plan.mac, held.plan.broadcast);
          res = { ok: true, outcome: 'packet-sent' };
        } else {
          if (!availability(pc).available) return refuse(availability(pc).reason, extra, 409);
          res = await dispatch(pc, send, { v: 1, phase: 'run', kind: held.kind, target: held.target, token: held.token, digest: held.digest, nonce: nonce(), expiresAt: now + 60_000 }, now);
        }
        await audit('management-audit.log', { ...base, ...extra, result: res.ok ? 'ok' : 'failed', outcome: res.outcome, reason: res.ok ? undefined : res.error }, now);
        return res.ok ? res : { ok: false, status: 502, error: res.error || 'Operation failed' };
      } catch (err) {
        await audit('management-audit.log', { ...base, ...extra, result: 'error', reason: String(err.message).slice(0, 160) }, now);
        return { ok: false, status: 502, error: 'Operation failed' };
      }
    }

    return refuse('Unknown request');
  }

  return { config, collect, sample, action, execute, _state: { previews, plans, wakeBook } };
}

function refusal(message) {
  const err = new Error(message);
  err.refusal = true;
  return err;
}

function summarize(target) {
  if (typeof target === 'string') return target.slice(0, 80);
  if (isObj(target)) return { pid: Number.isInteger(target.pid) ? target.pid : null };
  return null;
}

// ---- default instance wired to the real OS --------------------------------
let instance = null;
async function real() {
  if (!instance) {
    const { systemDeps } = await import('./management-system.js');
    instance = createManagement(systemDeps());
  }
  return instance;
}

export const collect = async (ctx) => (await real()).collect(ctx);
export const sample = async (ctx) => (await real()).sample(ctx);
export const action = async (ctx) => (await real()).action(ctx);
export const execute = async (ctx) => (await real()).execute(ctx);
