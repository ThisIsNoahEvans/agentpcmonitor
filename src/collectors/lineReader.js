// Fast, incremental NDJSON reader. Reads a file from a byte offset in large chunks and
// splits on '\n' at the Buffer level, so lines that fail a cheap substring prefilter are
// never decoded to strings (readline decodes and regex-splits every byte).
import { open } from 'node:fs/promises';

const CHUNK = 1024 * 1024;

/**
 * Feed every complete line (and a final unterminated line that is valid JSON) from
 * `start` to EOF to `onLine(text)`. Lines are only decoded when they contain at least
 * one of `needles` (all of `needles` when `every` is true). Returns the byte offset just
 * past the last consumed line, which is where a later call should resume.
 */
export async function readLinesFrom(file, start, onLine, { needles = [], every = false } = {}) {
  const fh = await open(file, 'r');
  try {
    const { size } = await fh.stat();
    const buf = Buffer.allocUnsafe(CHUNK);
    let pos = start;
    let carry = null; // bytes of an incomplete line from the previous chunk
    let consumed = start;
    const accept = (b) => {
      if (!needles.length) return true;
      return every ? needles.every((n) => b.includes(n)) : needles.some((n) => b.includes(n));
    };
    while (pos < size) {
      const { bytesRead } = await fh.read(buf, 0, Math.min(CHUNK, size - pos), pos);
      if (!bytesRead) break;
      pos += bytesRead;
      const chunk = carry ? Buffer.concat([carry, buf.subarray(0, bytesRead)]) : buf.subarray(0, bytesRead);
      const base = pos - chunk.length; // file offset of chunk[0]
      let s = 0;
      let nl;
      while ((nl = chunk.indexOf(10, s)) !== -1) {
        const line = chunk.subarray(s, nl);
        if (line.length && accept(line)) onLine(line.toString('utf8'));
        s = nl + 1;
        consumed = base + s;
      }
      carry = s < chunk.length ? Buffer.from(chunk.subarray(s)) : null;
    }
    if (carry && carry.length) {
      // Unterminated tail: count it only if it is already complete JSON, as readline would.
      const text = carry.toString('utf8');
      let ok = true;
      try { JSON.parse(text); } catch { ok = false; }
      if (ok) {
        if (accept(carry)) onLine(text);
        consumed = pos;
      }
    }
    return consumed;
  } finally {
    await fh.close();
  }
}
