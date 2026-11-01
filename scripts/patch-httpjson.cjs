const fs = require('fs');
const p = 'E:/qq-bridge/src/web-read-cookies.js';
let s = fs.readFileSync(p, 'utf8');
fs.writeFileSync(p + '.bak-httpfix-' + Date.now() + '.js', s);
const impFrom = "import net from 'node:net';";
const impTo = "import net from 'node:net';" + String.fromCharCode(10) + "import http from 'node:http';";
if (!s.includes(impFrom)) { console.log('MISS import'); process.exitCode = 1; }
s = s.replace(impFrom, impTo);
const i1 = s.indexOf('function httpJson(url, timeoutMs) {');
const i2 = s.indexOf('async function waitForDevtools(');
if (i1 === -1 || i2 === -1 || i2 <= i1) { console.log('MISS fn i1=' + i1 + ' i2=' + i2); process.exitCode = 1; }
else { s = s.slice(0, i1) + fs.readFileSync('E:/qq-bridge/scripts/_debug/httpjson.txt', 'utf8') + s.slice(i2); console.log('APPLIED httpjson ' + (i2 - i1) + ' chars'); }
fs.writeFileSync(p, s);
console.log('DONE');