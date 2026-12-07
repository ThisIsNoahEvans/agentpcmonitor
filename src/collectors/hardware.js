import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

async function collectGpu() {
  try {
    const { stdout } = await execFileAsync(
      'nvidia-smi',
      [
        '--query-gpu=name,temperature.gpu,utilization.gpu,utilization.memory,memory.used,memory.total,power.draw,power.limit,fan.speed,pstate,driver_version',
        '--format=csv,noheader,nounits',
      ],
      { timeout: 3000 }
    );
    const line = stdout.trim().split('\n')[0];
    if (!line) return null;
    const parts = line.split(',').map((s) => s.trim());
    const num = (v) => {
      const n = Number(v);
      return Number.isFinite(n) ? n : null;
    };
    return {
      available: true,
      name: parts[0],
      tempC: num(parts[1]),
      utilPct: num(parts[2]),
      memUtilPct: num(parts[3]),
      memUsedMB: num(parts[4]),
      memTotalMB: num(parts[5]),
      powerDrawW: num(parts[6]),
      powerLimitW: num(parts[7]),
      fanPct: num(parts[8]),
      pstate: parts[9] || 'N/A',
      driver: parts[10] || 'N/A',
    };
  } catch {
    return { available: false };
  }
}

async function collectSensors() {
  try {
    const { stdout } = await execFileAsync('sensors', ['-j'], { timeout: 3000 });
    const raw = JSON.parse(stdout);
    const readings = [];
    for (const [chip, data] of Object.entries(raw)) {
      if (!data || typeof data !== 'object') continue;
      for (const [label, metrics] of Object.entries(data)) {
        if (!metrics || typeof metrics !== 'object') continue;
        for (const [k, v] of Object.entries(metrics)) {
          if (k.endsWith('_input') && k.startsWith('temp') && typeof v === 'number') {
            let friendlyChip = chip;
            if (chip.startsWith('k10temp')) friendlyChip = 'CPU';
            else if (chip.startsWith('nvme')) friendlyChip = chip.replace('-pci-', ' ');
            else if (chip.startsWith('spd5118')) friendlyChip = 'DDR5 DIMM';
            else if (chip.startsWith('r8169')) friendlyChip = 'NIC';
            readings.push({
              chip: friendlyChip,
              label,
              tempC: Number(v.toFixed(1)),
            });
          }
        }
      }
    }
    return readings;
  } catch {
    return [];
  }
}

export async function collectHardware() {
  const [gpu, sensors] = await Promise.all([collectGpu(), collectSensors()]);
  return { gpu, sensors };
}
