'use strict';
/** Tiny leveled logger with optional file sink. Never logs secrets. */
const fs = require('fs');
const path = require('path');

const LEVELS = { debug: 10, info: 20, warn: 30, error: 40 };
let threshold = LEVELS[process.env.LOG_LEVEL] || LEVELS.info;
let stream = null;

function init(filePath) {
  if (!filePath) return;
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  stream = fs.createWriteStream(filePath, { flags: 'a' });
}
const SECRET_RE = /(token|password|secret|authorization|api[_-]?key)"?\s*[:=]\s*"?([^\s",}]{6,})/gi;
function redact(msg) {
  return String(msg).replace(SECRET_RE, (m, k) => `${k}=***`);
}
['info', 'warn', 'error', 'debug'].forEach(level => {
  module.exports[level] = (...args) => {
    if (LEVELS[level] < threshold) return;
    const line = `[${new Date().toISOString()}] ${level.toUpperCase()} ${redact(args.map(a => typeof a === 'string' ? a : (a && a.stack) || JSON.stringify(a)).join(' '))}`;
    if (level === 'error') console.error(line); else console.log(line);
    if (stream) stream.write(line + '\n');
  };
});
module.exports.init = init;
module.exports.redact = redact;
