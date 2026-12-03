/**
 * Minimal example bot for ZK BOT CLOUD.
 * Upload the folder as a ZIP (or point a GitHub repository at it) and start it
 * with `node index.js`.
 *
 * The panel streams stdout/stderr to the live console, applies CPU/RAM limits,
 * restarts it after a crash when auto-restart is enabled, and preserves files in
 * this workspace between restarts.
 */
const fs = require('fs');
const path = require('path');

const INTERVAL = Number(process.env.TICK_SECONDS || 10) * 1000;
const DATA_FILE = path.join(__dirname, 'data', 'state.json');

fs.mkdirSync(path.dirname(DATA_FILE), { recursive: true });
let state = { startedAt: new Date().toISOString(), ticks: 0 };
try { state = { ...state, ...JSON.parse(fs.readFileSync(DATA_FILE, 'utf8')) }; } catch (_) {}

console.log('example bot starting');
console.log(`  token configured: ${process.env.BOT_TOKEN ? 'yes' : 'no (set BOT_TOKEN in Variables)'}`);
console.log(`  persisted ticks: ${state.ticks}`);

const timer = setInterval(() => {
  state.ticks += 1;
  fs.writeFileSync(DATA_FILE, JSON.stringify(state, null, 2));
  console.log(`tick ${state.ticks} at ${new Date().toISOString()}`);
  if (process.env.SIMULATE_CRASH === '1' && state.ticks === 3) {
    console.error('simulated crash — auto-restart will bring the bot back');
    process.exit(1);
  }
}, INTERVAL);

function shutdown(signal) {
  console.log(`${signal} received, flushing state`);
  clearInterval(timer);
  fs.writeFileSync(DATA_FILE, JSON.stringify(state, null, 2));
  process.exit(0);
}
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
