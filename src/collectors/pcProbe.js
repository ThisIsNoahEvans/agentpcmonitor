// The hub serializes these functions for SSH. Keep their dependencies inside the functions.
export function activity(DatabaseSync, file) {
  let db;
  try {
    db = new DatabaseSync(file, { readOnly: true });
    return db.prepare(`
      WITH active AS (
        SELECT thread_id, 'running' AS state FROM orchestration_v2_projection_runs
          WHERE status IN ('preparing', 'running') AND completed_at IS NULL
        UNION ALL
        SELECT thread_id, 'waiting' FROM orchestration_v2_projection_runtime_requests
          WHERE status = 'pending'
      )
      SELECT t.thread_id AS id, t.updated_at AS updatedAt,
        substr(json_extract(t.payload_json, '$.worktreePath'),1,1024) AS worktreePath,
        substr(t.title,1,120) AS title, substr(p.title,1,60) AS project,
        CASE WHEN max(a.state = 'waiting') THEN 'waiting' ELSE 'running' END AS state
      FROM active a JOIN orchestration_v2_projection_threads t USING(thread_id)
      LEFT JOIN projection_projects p ON p.project_id = t.project_id
      WHERE t.deleted_at IS NULL GROUP BY a.thread_id
      ORDER BY state DESC, updatedAt DESC, id LIMIT 100`).all();
  } catch {
    return null; // No T3 installation, busy database or incompatible schema.
  } finally {
    db?.close();
  }
}

export async function probe() {
  const os = await import('node:os');
  const fs = await import('node:fs');
  const path = await import('node:path');
  const { DatabaseSync } = await import('node:sqlite').catch(() => ({}));
  const root = path.parse(os.homedir()).root;
  const cpu = () => os.cpus().reduce((sum, { times }) => {
    sum.idle += times.idle;
    sum.total += Object.values(times).reduce((a,b) => a+b, 0);
    return sum;
  }, { idle: 0, total: 0 });
  const start = cpu();
  let disk;
  try { disk = fs.statfsSync(root); } catch {}
  const total = os.totalmem();
  const expand = value => value?.replace(/^~(?=[/\\]|$)/, () => os.homedir());
  const userData = path.join(expand(process.env.T3CODE_HOME) || path.join(os.homedir(), '.t3'), 'userdata');
  const threads = activity(DatabaseSync, expand(process.env.T3_STATE_DB) || path.join(userData, 'statev2.sqlite'));
  const details = machineDetails(os, fs, path, threads, userData);
  await new Promise(resolve => setTimeout(resolve, 750));
  const end = cpu();
  const detail = await details;
  const elapsed = end.total - start.total;
  return {
    hostname: os.hostname(), platform: os.type() === 'Windows_NT' ? 'Windows' : os.type(),
    uptime: os.uptime(), model: os.cpus()[0]?.model || '', cores: os.cpus().length,
    cpu: elapsed > 0 ? Math.max(0, 100 * (1 - (end.idle - start.idle) / elapsed)) : null,
    disk: disk ? { root, total: disk.blocks * disk.bsize, used: (disk.blocks - disk.bfree) * disk.bsize } : null,
    threads, seen: Date.now(), status: 'online',
    ...detail,
    memory: { total, used: total - os.freemem(), ...detail.memory },
  };
}

export async function machineDetails(os, fs, path, threads, userData) {
  const { execFile } = await import('node:child_process');
  const osName = os.platform();
  const run = (file, args) => new Promise(resolve => {
    execFile(file, args, { timeout: 2500, maxBuffer: 512 * 1024, windowsHide: true,
      env: { ...process.env, LC_ALL: 'C' } }, (error, stdout) => resolve(error ? null : stdout));
  });
  const read = file => {
    try { return fs.readFileSync(file, 'utf8').trim(); } catch { return null; }
  };
  const list = dir => {
    try { return fs.readdirSync(dir).slice(0, 128); } catch { return []; }
  };
  const num = value => value != null && String(value).trim() && Number.isFinite(Number(value))
    ? Number(value) : null;
  const metric = (text, pattern) => num(text?.match(pattern)?.[1]);
  const percent = (value, max) => value !== null && max > 0 ? 100 * value / max : null;
  const batteryResult = (percent, charging, healthPercent = null, cycleCount = null) =>
    percent === null && charging === null && healthPercent === null && cycleCount === null
      ? null : { percent, charging, healthPercent, cycleCount };
  const memory = { pressure: null, compressedBytes: null };
  let battery = null;
  let thermal = null;
  let gpu = null;
  let processes = null;

  if (osName === 'linux' || osName === 'darwin') {
    const linux = osName === 'linux';
    const [ps, pressure, vm, power, thermalState, graphics, batteryInfo] = await Promise.all([
      run('/bin/ps', ['-axo', 'pid=,ppid=,pcpu=,rss=,comm=']),
      linux ? read('/proc/pressure/memory') : run('/usr/bin/memory_pressure', []),
      linux ? read('/sys/block/zram0/mm_stat') : run('/usr/bin/vm_stat', []),
      linux ? null : run('/usr/bin/pmset', ['-g', 'batt']),
      linux ? null : run('/usr/bin/pmset', ['-g', 'therm']),
      linux ? run('nvidia-smi', ['--query-gpu=name,utilization.gpu,temperature.gpu,memory.used,memory.total',
        '--format=csv,noheader,nounits']) : run('/usr/sbin/ioreg', ['-r', '-c', 'IOAccelerator', '-d', '1', '-w', '0']),
      linux ? null : run('/usr/sbin/ioreg', ['-r', '-c', 'AppleSmartBattery', '-d', '1', '-w', '0']),
    ]);
    if (ps !== null) {
      processes = ps.split('\n').flatMap(line => {
        const match = /^\s*(\d+)\s+(\d+)\s+([\d.]+)\s+(\d+)\s+(.+)$/.exec(line);
        return match ? [{ pid: +match[1], ppid: +match[2], cpuPct: +match[3], rssBytes: +match[4] * 1024,
          name: path.basename(match[5]).slice(0, 100) }] : [];
      }).sort((a, b) => b.cpuPct - a.cpuPct || b.rssBytes - a.rssBytes).slice(0, 64);
      if (linux) {
        for (const proc of processes) {
          try { proc.cwd = fs.readlinkSync('/proc/' + proc.pid + '/cwd'); } catch {}
        }
      } else if (processes.length) {
        const output = await run('/usr/sbin/lsof', ['-nP', '-a', '-p', processes.map(p => p.pid).join(','), '-d', 'cwd', '-Fpn']);
        const directories = new Map();
        let pid;
        for (const line of output?.split('\n') ?? []) {
          if (line.startsWith('p')) pid = Number(line.slice(1));
          if (line.startsWith('n')) directories.set(pid, line.slice(1));
        }
        for (const proc of processes) proc.cwd = directories.get(proc.pid);
      }
    }
    if (linux) {
      const avg10 = metric(pressure, /^some avg10=([\d.]+)/m);
      if (avg10 !== null) memory.pressure = { someAvg10Pct: avg10, fullAvg10Pct: metric(pressure, /^full avg10=([\d.]+)/m) };
      memory.compressedBytes = num(vm?.split(/\s+/)[1]);
      const zones = list('/sys/class/thermal').filter(name => /^thermal_zone\d+$/.test(name)).slice(0, 16)
        .flatMap(name => {
          const base = '/sys/class/thermal/' + name;
          const temp = num(read(base + '/temp'));
          return temp === null ? [] : [{ name: read(base + '/type') || name, tempC: temp / 1000 }];
        });
      thermal = zones.length ? { sensors: zones } : null;
      const base = list('/sys/class/power_supply').map(name => '/sys/class/power_supply/' + name)
        .find(dir => read(dir + '/type') === 'Battery' && read(dir + '/present') !== '0');
      if (base) {
        const get = key => read(base + '/' + key);
        const status = get('status');
        battery = batteryResult(num(get('capacity')), status === 'Charging' ? true :
          ['Full', 'Discharging', 'Not charging'].includes(status) ? false : null,
        percent(num(get('energy_full')), num(get('energy_full_design'))) ??
          percent(num(get('charge_full')), num(get('charge_full_design'))), num(get('cycle_count')));
      }
      if (graphics) gpu = graphics.trim().split('\n').slice(0, 8).map(line => {
        const [name, usage, temp, used, total] = line.split(',').map(part => part.trim());
        return { name, usagePct: num(usage), tempC: num(temp),
          memoryUsedBytes: num(used) === null ? null : num(used) * 1048576,
          memoryTotalBytes: num(total) === null ? null : num(total) * 1048576 };
      });
      if (!gpu) {
        const cards = list('/sys/class/drm').filter(name => /^card\d+$/.test(name)).slice(0, 8);
        const devices = cards.flatMap(name => {
          const base = '/sys/class/drm/' + name + '/device/';
          const usagePct = num(read(base + 'gpu_busy_percent'));
          return usagePct === null ? [] : [{ name, usagePct,
            memoryUsedBytes: num(read(base + 'mem_info_vram_used')),
            memoryTotalBytes: num(read(base + 'mem_info_vram_total')) }];
        });
        if (devices.length) gpu = devices;
      }
    } else {
      const freePct = metric(pressure, /free percentage: (\d+)%/);
      if (freePct !== null) memory.pressure = { freePct };
      const pages = metric(vm, /Pages occupied by compressor:\s*(\d+)/);
      const pageSize = metric(vm, /page size of (\d+) bytes/);
      if (pages !== null && pageSize !== null) memory.compressedBytes = pages * pageSize;
      const speedLimitPct = metric(thermalState, /CPU_Speed_Limit\s*=\s*(\d+)/);
      if (speedLimitPct !== null) thermal = { speedLimitPct };
      const chargeState = power?.match(/\d+%;\s*([^;]+)/)?.[1]?.trim();
      battery = batteryResult(metric(power, /(\d+)%/), chargeState === 'charging' ? true :
        ['discharging', 'charged', 'finishing charge', 'AC attached', 'not charging'].includes(chargeState) ?
          chargeState === 'finishing charge' : null,
      percent(metric(batteryInfo, /"NominalChargeCapacity"\s*=\s*(\d+)/) ??
        metric(batteryInfo, /"AppleRawMaxCapacity"\s*=\s*(\d+)/),
        metric(batteryInfo, /"DesignCapacity"\s*=\s*(\d+)/)),
      metric(batteryInfo, /"CycleCount"\s*=\s*(\d+)/));
      const usagePct = metric(graphics, /"Device Utilization %"\s*=\s*(\d+)/);
      if (usagePct !== null) gpu = [{ name: 'Apple GPU', usagePct }];
    }
  }

  if (osName === 'win32') {
    const powershell = script => run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script]);
    const [output, extras] = await Promise.all([powershell(`
      $b = Get-CimInstance Win32_Battery -ErrorAction SilentlyContinue | Select-Object -First 1
      $v = @(Get-CimInstance Win32_VideoController -ErrorAction SilentlyContinue |
        Select-Object -First 8 -ExpandProperty Name)
      $p = @(Get-CimInstance Win32_PerfFormattedData_PerfProc_Process -ErrorAction SilentlyContinue |
        Where-Object IDProcess -gt 0 | Sort-Object PercentProcessorTime -Descending |
        Select-Object -First 64 IDProcess, CreatingProcessID, Name, PercentProcessorTime, WorkingSet)
      @{ battery = $b.EstimatedChargeRemaining; state = $b.BatteryStatus; video = $v; processes = $p } |
        ConvertTo-Json -Compress -Depth 4
    `), powershell(`
      $static = Get-CimInstance -Namespace root/wmi -ClassName BatteryStaticData -ErrorAction SilentlyContinue |
        Select-Object -First 1
      $full = Get-CimInstance -Namespace root/wmi -ClassName BatteryFullChargedCapacity -ErrorAction SilentlyContinue |
        Where-Object InstanceName -eq $static.InstanceName | Select-Object -First 1
      $thermal = @(Get-CimInstance -Namespace root/wmi -ClassName MSAcpi_ThermalZoneTemperature -ErrorAction SilentlyContinue |
        Select-Object -First 16 InstanceName, CurrentTemperature)
      @{ design = $static.DesignedCapacity; full = $full.FullChargedCapacity; thermal = $thermal } |
        ConvertTo-Json -Compress -Depth 4
    `)]);
    let health = null;
    try {
      const data = JSON.parse(extras);
      health = percent(num(data.full), num(data.design));
      const sensors = data.thermal.filter(sensor => sensor.CurrentTemperature > 0).map(sensor => ({
        name: String(sensor.InstanceName).slice(0, 100), tempC: sensor.CurrentTemperature / 10 - 273.15,
      }));
      if (sensors.length) thermal = { sensors };
    } catch {}
    battery = batteryResult(null, null, health);
    try {
      const data = JSON.parse(output);
      battery = batteryResult(num(data.battery), [6, 7, 8, 9].includes(data.state) ? true :
        [1, 3, 11].includes(data.state) ? false : null, health);
      gpu = data.video.length ? data.video.map(name => ({ name, usagePct: null })) : null;
      processes = data.processes.length ? data.processes.map(p => ({
        pid: num(p.IDProcess), ppid: num(p.CreatingProcessID), name: String(p.Name).slice(0, 100),
        cpuPct: num(p.PercentProcessorTime), rssBytes: num(p.WorkingSet),
      })) : null;
    } catch {}
  }

  const environmentId = read(path.join(userData, 'environment-id'));
  let origin = null;
  try {
    const url = new URL(process.env.APM_T3_WEB_URL);
    if (['http:', 'https:'].includes(url.protocol) && !url.username && !url.password) origin = url.origin;
  } catch {}
  const paths = [...new Set(threads?.map(t => t.worktreePath).filter(Boolean))].sort((a, b) => b.length - a.length);
  for (const proc of processes ?? []) {
    proc.worktreePath = proc.cwd ? paths.find(dir => {
      const relative = path.relative(dir, proc.cwd);
      return !path.isAbsolute(relative) && relative !== '..' && !relative.startsWith('..' + path.sep);
    }) ?? null : null;
    delete proc.cwd;
  }
  const worktrees = threads === null ? null : paths.map(dir => {
    const matching = processes?.filter(p => p.worktreePath === dir);
    return { path: dir, resources: matching?.length ? {
      cpuPct: matching.reduce((sum, p) => sum + p.cpuPct, 0),
      rssBytes: matching.reduce((sum, p) => sum + p.rssBytes, 0),
      processCount: matching.length, source: 'sampled-worktree-cwd',
    } : null };
  });
  const byPath = new Map(worktrees?.map(item => [item.path, item.resources]));
  const threadCounts = new Map();
  for (const thread of threads ?? []) {
    threadCounts.set(thread.worktreePath, (threadCounts.get(thread.worktreePath) ?? 0) + 1);
  }
  for (const thread of threads ?? []) {
    thread.url = origin && environmentId
      ? origin + '/threads/' + encodeURIComponent(environmentId) + '/' + encodeURIComponent(thread.id) : null;
    thread.resources = threadCounts.get(thread.worktreePath) === 1 ? byPath.get(thread.worktreePath) ?? null : null;
  }
  const candidates = ['t3', 'codex', 'claude', 'gemini', 'cursor-agent', 'gh', 'git', 'docker'];
  const pathEntries = (process.env.PATH ?? '').split(path.delimiter).filter(dir => path.isAbsolute(dir)).slice(0, 64);
  const extensions = osName === 'win32' ? ['.exe', '.cmd', '.bat'] : [''];
  const tools = candidates.filter(name => pathEntries.some(dir => extensions.some(ext => {
    try {
      const file = path.join(dir, name + ext);
      fs.accessSync(file, fs.constants.X_OK);
      return fs.statSync(file).isFile();
    } catch { return false; }
  })));
  return { memory, battery, thermal, gpu, processes, worktrees, tools, limits: null, usage: null };
}

// Install as pcProbe.mjs to use this file as a fixed SSH command.
if (process.argv[1]) {
  const { pathToFileURL } = await import('node:url');
  if (pathToFileURL(process.argv[1]).href === import.meta.url) {
    console.log(JSON.stringify(await probe()));
  }
}
