#!/usr/bin/env node
'use strict';
require('../src/cli').main(process.argv.slice(2)).catch(e => { console.error(e.message); process.exitCode = 1; });
