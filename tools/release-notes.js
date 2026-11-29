#!/usr/bin/env node
'use strict';
// Prints the release notes for a version from CHANGELOG.md plus install instructions.
// Usage: node tools/release-notes.js <version>
const fs = require('fs');
const path = require('path');
const v = process.argv[2] || require('../package.json').version;
const log = fs.readFileSync(path.join(__dirname, '..', 'CHANGELOG.md'), 'utf8');
const section = log.split(/^## /m).find(s => s.startsWith(v + ' ')) || '';
const body = section.split('\n').slice(1).join('\n').trim();
process.stdout.write(`**Download the ZIP for your system, unzip it and run the installer** (Node.js 18+ required, https://nodejs.org):

| System | File | Run |
|---|---|---|
| Windows | \`ai-presence-${v}-windows.zip\` | double-click \`install-windows.cmd\` (SmartScreen: More info → Run anyway) |
| macOS | \`ai-presence-${v}-macos.zip\` | double-click \`install-macos.command\` (first time: right-click → Open) |
| Linux | \`ai-presence-${v}-linux.zip\` | \`bash install-linux.sh\` |

Then restart open agent sessions. Codex: start the Codex CLI once and choose \`Trust all and continue\` on the "Hooks need review" screen – until then Codex skips the hooks silently.

${body}

Checksums: \`SHA256SUMS.txt\`. Not affiliated with Anthropic, OpenAI, Google or Discord.
`);
