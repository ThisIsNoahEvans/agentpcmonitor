import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { access, mkdir, mkdtemp, rm, symlink, utimes, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { runSafeCleanup } from '../src/collectors/storage.js';

const execFileAsync = promisify(execFile);
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const hygieneScript = path.join(root, 'scripts/storage-hygiene.py');
const skipPosixOnly = process.platform === 'win32' ? 'POSIX-only storage-hygiene.py test' : false;

test('APM_HYGIENE_HOME isolates storage-hygiene.py from host paths and ambient env vars', { skip: skipPosixOnly }, async () => {
  const hygieneHome = await mkdtemp(path.join(os.tmpdir(), 'apm-hygiene-iso-'));
  try {
    const env = {
      ...process.env,
      APM_HYGIENE_HOME: hygieneHome,
      // Point host overrides at real system paths to confirm APM_HYGIENE_HOME takes precedence.
      T3CODE_HOME: path.join(os.homedir(), '.t3'),
      APM_RUNNERS_DIR: path.join(os.homedir(), 'actions-runner'),
      APM_T3_TMP_DIR: '/var/tmp/t3-tmp',
      APM_GO_CACHE_DIR: '/var/tmp/go-cache',
    };

    const emptyRes = await runSafeCleanup(true, { env });
    assert.equal(emptyRes.dryRun, true);
    assert.equal(emptyRes.actionCount, 0);
    assert.equal(emptyRes.freedBytes, 0);
    assert.deepEqual(emptyRes.actions, []);

    const cacheDir = path.join(hygieneHome, 't3-tmp', 'node-compile-cache');
    const staleFile = path.join(cacheDir, 'old.cache');
    await mkdir(cacheDir, { recursive: true });
    await writeFile(staleFile, 'x'.repeat(256));
    const oldDate = new Date(Date.now() - 48 * 3600 * 1000);
    await utimes(staleFile, oldDate, oldDate);

    const dryRes = await runSafeCleanup(true, { env });
    assert.equal(dryRes.dryRun, true);
    assert.equal(dryRes.actionCount, 1);
    assert.equal(dryRes.freedBytes, 256);
    assert.equal(dryRes.actions[0].category, 'node-compile-cache');
    assert.equal(dryRes.actions[0].path, cacheDir);
    await access(staleFile);

    const { stdout } = await execFileAsync('python3', [hygieneScript, '--json'], { env, timeout: 10_000 });
    const applyRes = JSON.parse(stdout);
    assert.equal(applyRes.dryRun, false);
    assert.equal(applyRes.actionCount, 1);
    assert.equal(applyRes.freedBytes, 256);
    await assert.rejects(access(staleFile));
  } finally {
    await rm(hygieneHome, { recursive: true, force: true });
  }
});

test('storage-hygiene.py does not follow symlink loops or symlinked claude temp dirs', { skip: skipPosixOnly }, async () => {
  const hygieneHome = await mkdtemp(path.join(os.tmpdir(), 'apm-hygiene-sym-'));
  try {
    const t3Tmp = path.join(hygieneHome, 't3-tmp');
    const staleDir = path.join(t3Tmp, 'stale-loop-dir');
    await mkdir(staleDir, { recursive: true });
    await writeFile(path.join(staleDir, 'payload.bin'), 'a'.repeat(128));
    await symlink('.', path.join(staleDir, 'self-loop'));
    await symlink('..', path.join(staleDir, 'parent-loop'));
    await symlink('/', path.join(staleDir, 'root-escape'));

    const oldDate = new Date(Date.now() - 10 * 86_400 * 1000);
    await utimes(staleDir, oldDate, oldDate);

    const uid = process.getuid();
    const claudeTmp = path.join(t3Tmp, `claude-${uid}`);
    const targetDir = path.join(hygieneHome, 'real-target');
    await mkdir(claudeTmp, { recursive: true });
    await mkdir(targetDir, { recursive: true });
    await writeFile(path.join(targetDir, 'keep.txt'), 'important');
    const encodedPrefix = `${path.join(hygieneHome, '.t3', 'worktrees').replace(/[/.]/g, '-')}-`;
    await symlink(targetDir, path.join(claudeTmp, `${encodedPrefix}symlink-wt`));

    const env = { ...process.env, APM_HYGIENE_HOME: hygieneHome };
    const result = await runSafeCleanup(true, { env });
    assert.equal(result.dryRun, true);
    assert.equal(result.actionCount, 1);
    assert.equal(result.actions[0].category, 'stale-t3-tmp');
    assert.equal(result.actions[0].path, staleDir);
    assert.ok(result.freedBytes >= 128 && result.freedBytes < 4096, `expected bounded size, got ${result.freedBytes}`);
  } finally {
    await rm(hygieneHome, { recursive: true, force: true });
  }
});
