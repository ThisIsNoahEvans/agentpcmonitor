import { fmtTokens } from './fmt.js';

const money = new Intl.NumberFormat(undefined, { style: 'currency', currency: 'USD' });
const count = new Intl.NumberFormat();
const date = (timestamp) => Number.isFinite(timestamp) ? new Date(timestamp).toLocaleString() : 'Unknown';

function element(parent, tag, text) {
  const node = document.createElement(tag);
  if (text !== undefined) node.textContent = text;
  parent.append(node);
  return node;
}

function cost(row) {
  const amount = row.cost === null ? 'Unavailable' : money.format(row.cost);
  return row.unpriced ? `${amount} (${count.format(row.unpriced)} unpriced)` : amount;
}

function table(parent, columns, rows) {
  const grid = element(parent, 'table');
  grid.className = 'data';
  const header = element(element(grid, 'thead'), 'tr');
  for (const column of columns) element(header, 'th', column).scope = 'col';
  const body = element(grid, 'tbody');
  for (const values of rows) {
    const row = element(body, 'tr');
    values.forEach((value, i) => {
      const cell = element(row, 'td', value);
      if (i) cell.setAttribute('data-label', columns[i]);
      else cell.className = 'lead';
    });
  }
}

function details(root, title, open = false) {
  const node = element(root, 'details');
  node.open = open;
  element(node, 'summary', title);
  return node;
}

const labels = {
  provider: 'Providers', model: 'Models', project: 'Projects', sessionRef: 'Provider sessions', thread: 'T3 threads',
  task: 'Tasks', pr: 'Merged pull requests',
};

export function render(root, { snapshot, scope, view }) {
  if (view !== 'ai') return;
  const fleet = snapshot.fleet?.analytics;
  const report = scope === 'all' ? fleet?.all : fleet?.byPC?.[scope];
  const signature = JSON.stringify([scope, report]);
  if (root.dataset.analyticsReport === signature) return;
  root.dataset.analyticsReport = signature;
  const expanded = new Map([...root.querySelectorAll('details')].map((node) =>
    [node.firstElementChild.textContent, node.open]));
  root.replaceChildren();
  const head = element(root, 'div');
  head.className = 'card-head';
  element(head, 'h2', 'Tokens and cost');
  if (!report?.coverage.length) {
    element(root, 'p', 'Analytics is unavailable for this selection.');
    return;
  }
  const section = (title, open) => details(root, title, expanded.get(title) ?? open);

  table(root, ['Period', 'Tokens', 'Estimated cost'], [1, 7, 30].map((days) => {
    const row = report.periods[days];
    return [`Last ${days === 1 ? '24 hours' : `${days} days`}`, row.events ? fmtTokens(row.tokens) : 'No recorded activity', cost(row)];
  }));
  element(root, 'p', 'Cost estimates cover priced Codex and Claude log events. Cached tokens are included in token counts.').className = 'note';

  const coverage = section('Machine coverage', true);
  table(coverage, ['Machine', 'Telemetry', 'Log sources'], report.coverage.map((pc) => [
    pc.name, pc.fresh ? 'Current' : pc.at ? `${pc.status} · last collected ${date(pc.at)}` : `${pc.status} · unavailable`,
    [pc.sources.map((s) => s.provider + (s.incomplete ? ' (partial)' : '')).join(', ') || 'Unavailable',
      pc.truncated ? 'record cap reached' : null].filter(Boolean).join(' · '),
  ]));

  const limits = section('Allowance exhaustion', true);
  if (!report.allowances.length) element(limits, 'p', 'No provider allowance windows reported.');
  else table(limits, ['Account', 'Window', 'Used', 'Resets', 'Forecast'], report.allowances.map((row) => [
    `${row.provider} · ${row.label}${row.identified ? '' : ' (machine-local identity)'}`,
    row.window, `${row.used}%`, date(row.reset), row.stale ? 'Stale reading' : row.exhaustAt ? date(row.exhaustAt) : 'No estimate',
  ]));

  const anomalies = section('Usage signals', true);
  if (report.anomalies.spend) element(anomalies, 'p', 'Estimated cost in the last 24 hours is at least three times the preceding daily average.');
  if (report.anomalies.repeated.length) {
    element(anomalies, 'p', 'Sessions with an unusually high number of usage events in the last 24 hours.').className = 'note';
    table(anomalies, ['Session', 'Usage events'], report.anomalies.repeated.map((row) => [row.name, String(row.events)]));
  }
  for (const row of report.anomalies.repeatedTasks) {
    element(anomalies, 'p', `Task ${row.task} appeared in ${row.sessions} provider sessions in the last 24 hours.`);
  }
  if (!report.anomalies.spend && !report.anomalies.repeated.length && !report.anomalies.repeatedTasks.length) element(anomalies, 'p', 'No signals in available records.');

  for (const [key, rows] of Object.entries(report.breakdowns)) {
    const group = section(labels[key]);
    if (!rows.length) element(group, 'p', 'No recorded activity.');
    else table(group, [labels[key], 'Tokens', 'Estimated cost'], rows.map((row) =>
      [row.name, fmtTokens(row.tokens), cost(row)]));
  }
  const history = section('Model history (UTC)');
  if (!report.modelHistory.length) element(history, 'p', 'No model history available.');
  else table(history, ['Day', 'Model', 'Tokens', 'Estimated cost'], report.modelHistory.flatMap(({ day, models }) =>
    models.map((row) => [day, row.name, fmtTokens(row.tokens), cost(row)])));
}
