import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  accountHeadroom, accountMaxUsed, esc, fmtBytes, fmtDur, fmtEta, fmtTemp, fmtTokens, isLimitErr,
} from '../src/public/fmt.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PUBLIC_DIR = path.join(ROOT, 'src', 'public');

test('frontend formatting & AI capacity helpers handle normal and edge inputs', () => {
  assert.equal(esc('<script>"&\'</script>'), '&lt;script&gt;&quot;&amp;&#39;&lt;/script&gt;');
  assert.equal(fmtBytes(0), '0 B');
  assert.equal(fmtBytes(1536), '1.5 KB');
  assert.equal(fmtBytes(5 * 1024 ** 3), '5.0 GB');
  assert.equal(fmtTemp(38.4, 'C'), '38°C');
  assert.equal(fmtTemp(0, 'F'), '32°F');
  assert.equal(fmtTemp(100, 'F'), '212°F');
  assert.equal(fmtTokens(950), '950');
  assert.equal(fmtTokens(42_500), '43k');
  assert.equal(fmtTokens(3_500_000), '3.5M');
  assert.equal(fmtDur(45_000), '45s');
  assert.equal(fmtDur(90 * 60_000), '1h 30m');
  assert.equal(fmtEta(25 * 60_000), '25m');
  assert.equal(fmtEta(5 * 3_600_000), '5h');
  assert.equal(fmtEta(72 * 3_600_000), '3d');

  assert.equal(accountMaxUsed({ sessionUsedPct: 12, weeklyUsedPct: 68 }), 68);
  assert.equal(accountHeadroom({ sessionUsedPct: 12, weeklyUsedPct: 68, status: 'ok' }), 32);
  assert.equal(accountHeadroom({ status: 'untracked' }), -1);
  assert.equal(isLimitErr({ status: 'error', note: 'needs sign-in' }), true);
  assert.equal(isLimitErr({ status: 'ok', sessionUsedPct: 10, weeklyUsedPct: 20, updatedAt: Date.now() }), false);
});

test('all public HTML assets and JS module imports exist and are registered in server.js and sw.js', async () => {
  const [html, serverSrc, swSrc] = await Promise.all([
    fs.readFile(path.join(PUBLIC_DIR, 'index.html'), 'utf8'),
    fs.readFile(path.join(ROOT, 'src', 'server.js'), 'utf8'),
    fs.readFile(path.join(PUBLIC_DIR, 'sw.js'), 'utf8'),
  ]);

  const files = await fs.readdir(PUBLIC_DIR);
  const jsFiles = files.filter((f) => f.endsWith('.js') && f !== 'sw.js');
  const referenced = new Set(['/style.css']);

  for (const m of html.matchAll(/(?:src|href)="(\/[^"?]+)(?:\?[^"]*)?"/g)) {
    const p = m[1];
    if (p.endsWith('.js') || p.endsWith('.css')) referenced.add(p);
  }

  for (const f of jsFiles) {
    const src = await fs.readFile(path.join(PUBLIC_DIR, f), 'utf8');
    for (const m of src.matchAll(/import\s+(?:[\s\S]*?\s+from\s+)?['"]\.\/([^'"]+)['"]/g)) {
      const target = m[1];
      assert.ok(files.includes(target), `${f} imports missing file ./${target}`);
      referenced.add(`/${target}`);
    }
  }

  for (const asset of referenced) {
    assert.ok(serverSrc.includes(`'${asset}'`), `src/server.js STATIC_FILES missing ${asset}`);
    assert.ok(swSrc.includes(`'${asset}'`), `src/public/sw.js ASSETS missing ${asset}`);
  }
});

test('the timeline search keeps a visible label that names and focuses it', async () => {
  const html = await fs.readFile(path.join(PUBLIC_DIR, 'index.html'), 'utf8');
  assert.match(html, /<label for="tl-search">[^<\s][^<]*<\/label>/);
  const input = html.match(/<input id="tl-search"[^>]*>/)[0];
  // aria-label would override the visible text as the accessible name.
  assert.doesNotMatch(input, /aria-label/);
});
