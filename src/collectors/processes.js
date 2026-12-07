import { getLastProcScan, scanProcesses } from './procScan.js';

export async function collectProcesses(limit = 15, { procScan = null, skipScan = false } = {}) {
  const scan = procScan || (skipScan ? getLastProcScan() : scanProcesses({ limit }));
  return {
    totalCount: scan.totalCount,
    topCpu: scan.topCpu.slice(0, limit),
    topMem: scan.topMem.slice(0, limit),
  };
}
