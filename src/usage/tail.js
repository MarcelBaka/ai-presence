'use strict';
// Incremental JSONL reader: returns only complete lines appended since the last poll and
// detects truncation/replacement (then the caller drops what it had counted from this file).
const fs = require('fs');

const MAX_LINE = 16 * 1024 * 1024;

class FileTail {
  constructor(file) { this.file = file; this.reset(); this.exists = false; this.mtimeMs = 0; }
  reset() { this.offset = 0; this.partial = Buffer.alloc(0); this.identity = null; this.skipping = false; }

  poll() {
    let fd;
    try {
      fd = fs.openSync(this.file, 'r');
      const st = fs.fstatSync(fd);
      this.exists = true; this.mtimeMs = st.mtimeMs;
      const identity = `${st.dev}:${st.ino}`;
      let reset = false;
      if ((this.identity && identity !== this.identity && st.ino !== 0) || st.size < this.offset) { this.reset(); reset = true; }
      this.identity = identity;
      const lines = [];
      const buf = Buffer.allocUnsafe(1 << 20);
      while (this.offset < st.size) {
        const n = fs.readSync(fd, buf, 0, Math.min(buf.length, st.size - this.offset), this.offset);
        if (n <= 0) break;
        this.offset += n;
        let chunk = buf.subarray(0, n);
        let start = 0;
        for (;;) {
          const lf = chunk.indexOf(10, start);
          if (lf === -1) {
            const rest = chunk.subarray(start);
            if (this.skipping) break;
            if (this.partial.length + rest.length > MAX_LINE) { this.partial = Buffer.alloc(0); this.skipping = true; }
            else this.partial = Buffer.concat([this.partial, rest]);
            break;
          }
          if (!this.skipping) {
            const piece = chunk.subarray(start, lf);
            const line = this.partial.length ? Buffer.concat([this.partial, piece]) : piece;
            lines.push(line.toString('utf8'));
          }
          this.partial = Buffer.alloc(0); this.skipping = false;
          start = lf + 1;
        }
      }
      return { lines, reset };
    } catch (e) {
      if (e.code === 'ENOENT') { this.exists = false; }
      return { lines: [], reset: false };
    } finally { if (fd !== undefined) try { fs.closeSync(fd); } catch {} }
  }
}

function parseLine(line) {
  if (!line) return null;
  try { return JSON.parse(line.charCodeAt(0) === 0xfeff ? line.slice(1) : line); } catch { return null; }
}

module.exports = { FileTail, parseLine };
