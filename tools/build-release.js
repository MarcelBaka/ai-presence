#!/usr/bin/env node
'use strict';
// Builds the release downloads, without dependencies or external tools:
//   dist/ai-presence-<version>-windows.zip  (install-windows.cmd, CRLF)
//   dist/ai-presence-<version>-macos.zip    (install-macos.command, executable)
//   dist/ai-presence-<version>-linux.zip    (install-linux.sh, executable)
//   dist/SHA256SUMS.txt
// Each ZIP has one top folder ai-presence-<version>/ with the app and its installer.
// Usage: node tools/build-release.js [outDir]
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const crypto = require('crypto');

const ROOT = path.resolve(__dirname, '..');
const VERSION = require('../package.json').version;
const COMMON = ['bin', 'src', 'assets', 'package.json', 'README.md', 'LICENSE', 'CHANGELOG.md'];

const CRC = (() => { const t = new Uint32Array(256); for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; t[n] = c >>> 0; } return t; })();
function crc32(buf) { let c = 0xffffffff; for (const b of buf) c = CRC[(c ^ b) & 0xff] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; }

// entries: [{ name, data, mode }] – names ending in "/" are directories
function zip(entries, when) {
  const dosTime = (when.getHours() << 11) | (when.getMinutes() << 5) | Math.floor(when.getSeconds() / 2);
  const dosDate = ((when.getFullYear() - 1980) << 9) | ((when.getMonth() + 1) << 5) | when.getDate();
  const local = []; const central = []; let offset = 0;
  for (const e of entries) {
    const name = Buffer.from(e.name, 'utf8');
    const dir = e.name.endsWith('/');
    const data = dir ? Buffer.alloc(0) : e.data;
    const comp = dir ? data : zlib.deflateRawSync(data, { level: 9 });
    const method = dir ? 0 : 8; const crc = crc32(data);
    const mode = (dir ? 0o040000 : 0o100000) | (e.mode || (dir ? 0o755 : 0o644));
    const lh = Buffer.alloc(30);
    lh.writeUInt32LE(0x04034b50, 0); lh.writeUInt16LE(20, 4); lh.writeUInt16LE(0x0800, 6); lh.writeUInt16LE(method, 8);
    lh.writeUInt16LE(dosTime, 10); lh.writeUInt16LE(dosDate, 12); lh.writeUInt32LE(crc, 14);
    lh.writeUInt32LE(comp.length, 18); lh.writeUInt32LE(data.length, 22); lh.writeUInt16LE(name.length, 26);
    local.push(lh, name, comp);
    const ch = Buffer.alloc(46);
    ch.writeUInt32LE(0x02014b50, 0); ch.writeUInt16LE(0x0314, 4); ch.writeUInt16LE(20, 6); ch.writeUInt16LE(0x0800, 8);
    ch.writeUInt16LE(method, 10); ch.writeUInt16LE(dosTime, 12); ch.writeUInt16LE(dosDate, 14); ch.writeUInt32LE(crc, 16);
    ch.writeUInt32LE(comp.length, 20); ch.writeUInt32LE(data.length, 24); ch.writeUInt16LE(name.length, 28);
    ch.writeUInt32LE(((mode << 16) | (dir ? 0x10 : 0)) >>> 0, 38); ch.writeUInt32LE(offset, 42);
    central.push(ch, name);
    offset += lh.length + name.length + comp.length;
  }
  const cd = Buffer.concat(central); const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(entries.length, 8); end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(cd.length, 12); end.writeUInt32LE(offset, 16);
  return Buffer.concat([...local, cd, end]);
}

function collect(rel, top, out) {
  const abs = path.join(ROOT, rel);
  if (!fs.existsSync(abs)) return out;
  const st = fs.statSync(abs);
  if (st.isDirectory()) {
    out.push({ name: `${top}/${rel}/` });
    for (const n of fs.readdirSync(abs).sort()) collect(path.posix.join(rel, n), top, out);
  } else out.push({ name: `${top}/${rel}`, data: fs.readFileSync(abs), mode: (st.mode & 0o111) ? 0o755 : 0o644 });
  return out;
}

function posixInstaller(os, howto) {
  return fs.readFileSync(path.join(ROOT, 'installer', 'install-posix.sh.tpl'), 'utf8').replace('__OS__', os).replace('__HOWTO__', howto);
}

function build(outDir = path.join(ROOT, 'dist')) {
  fs.mkdirSync(outDir, { recursive: true });
  const top = `ai-presence-${VERSION}`;
  const when = new Date();
  const targets = {
    windows: { file: 'install-windows.cmd', data: Buffer.from(fs.readFileSync(path.join(ROOT, 'installer', 'install-windows.cmd'), 'utf8').replace(/\r?\n/g, '\r\n')), mode: 0o644 },
    macos: { file: 'install-macos.command', data: Buffer.from(posixInstaller('macOS', 'Double-click in Finder (first time: right-click → Open → Open), or run: bash install-macos.command')), mode: 0o755 },
    linux: { file: 'install-linux.sh', data: Buffer.from(posixInstaller('Linux', 'Run in a terminal: bash install-linux.sh (or "Run in Terminal" from your file manager)')), mode: 0o755 },
  };
  const sums = [];
  for (const [os, inst] of Object.entries(targets)) {
    const entries = [{ name: `${top}/` }];
    for (const rel of COMMON) collect(rel, top, entries);
    entries.push({ name: `${top}/${inst.file}`, data: inst.data, mode: inst.mode });
    const name = `ai-presence-${VERSION}-${os}.zip`;
    const buf = zip(entries, when);
    fs.writeFileSync(path.join(outDir, name), buf);
    sums.push(`${crypto.createHash('sha256').update(buf).digest('hex')}  ${name}`);
  }
  fs.writeFileSync(path.join(outDir, 'SHA256SUMS.txt'), sums.join('\n') + '\n');
  return { outDir, files: sums };
}

if (require.main === module) { const r = build(process.argv[2]); console.log(r.files.join('\n')); }
module.exports = { build, zip };
