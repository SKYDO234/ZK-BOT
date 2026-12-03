"""
Minimal example bot for ZK BOT CLOUD (Python).
Upload the folder as a ZIP or connect a GitHub repo, then start with `python main.py`.
"""
import json
import os
import signal
import sys
import time
from datetime import datetime, timezone
from pathlib import Path

INTERVAL = float(os.environ.get("TICK_SECONDS", "10"))
DATA_FILE = Path(__file__).parent / "data" / "state.json"
DATA_FILE.parent.mkdir(parents=True, exist_ok=True)

state = {"started_at": datetime.now(timezone.utc).isoformat(), "ticks": 0}
if DATA_FILE.exists():
    try:
        state.update(json.loads(DATA_FILE.read_text()))
    except Exception:
        pass


def persist() -> None:
    DATA_FILE.write_text(json.dumps(state, indent=2))


def shutdown(signum, _frame):
    print(f"signal {signum} received, flushing state", flush=True)
    persist()
    sys.exit(0)


signal.signal(signal.SIGTERM, shutdown)
signal.signal(signal.SIGINT, shutdown)

print("example python bot starting", flush=True)
print(f"  bot token configured: {'yes' if os.environ.get('BOT_TOKEN') else 'no (set BOT_TOKEN in Variables)'}", flush=True)
print(f"  persisted ticks: {state['ticks']}", flush=True)

while True:
    state["ticks"] += 1
    persist()
    print(f"tick {state['ticks']} at {datetime.now(timezone.utc).isoformat()}", flush=True)
    if os.environ.get("SIMULATE_CRASH") == "1" and state["ticks"] == 3:
        print("simulated crash — auto-restart will bring the bot back", file=sys.stderr, flush=True)
        sys.exit(1)
    time.sleep(INTERVAL)
