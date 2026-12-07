// Drive health alert conditions, kept apart from rules.js. See collectors/smart.js.
const pct = (v) => `${Math.round(v)}%`;

export function smartConditions(s, out) {
  for (const d of s.storage?.smart?.drives || []) {
    const name = `${d.model || d.device} (${d.device})`;
    const base = { category: 'storage', holdSec: 0 };
    if (d.kind === 'nvme') {
      out.push({
        ...base, key: `smart-critical:${d.device}`, raise: d.criticalWarning > 0, clear: d.criticalWarning === 0, urgent: true,
        title: 'Drive reports a critical warning', body: `${name}: warning flags 0x${(d.criticalWarning || 0).toString(16)}`,
      });
      if (Number.isFinite(d.availableSpare) && Number.isFinite(d.spareThreshold)) {
        out.push({
          ...base, key: `smart-spare:${d.device}`, raise: d.availableSpare < d.spareThreshold, clear: d.availableSpare >= d.spareThreshold + 5, urgent: true,
          title: 'Drive spare capacity is low', body: `${name}: ${pct(d.availableSpare)} spare left (threshold ${pct(d.spareThreshold)})`,
        });
      }
    }
    if (d.passed === false) {
      out.push({ ...base, key: `smart-failed:${d.device}`, raise: true, clear: false, urgent: true, title: 'Drive failed its SMART check', body: name });
    }
    if (Number.isFinite(d.percentUsed)) {
      out.push({
        ...base, key: `smart-wear:${d.device}`, raise: d.percentUsed >= 80, clear: d.percentUsed < 78,
        title: `Drive ${pct(d.percentUsed)} worn`, body: `${name} has used ${pct(d.percentUsed)} of its rated endurance`,
      });
      out.push({
        ...base, key: `smart-wear-critical:${d.device}`, raise: d.percentUsed >= 90, clear: d.percentUsed < 88, urgent: true,
        title: `Drive ${pct(d.percentUsed)} worn, replace soon`, body: `${name} is close to its rated endurance`,
      });
    }
    if (Number.isFinite(d.errorsIncreased)) {
      out.push({
        ...base, key: `smart-errors:${d.device}`, raise: d.errorsIncreased > 0, clear: d.errorsIncreased === 0, urgent: true,
        title: 'Drive errors are increasing', body: `${name}: ${d.errorsIncreased} new media/sector errors in the last week`,
      });
    }
  }
}
