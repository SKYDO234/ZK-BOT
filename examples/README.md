# Example bots

Two small, real bots used to verify the platform end to end. They read environment
variables, persist state in their workspace, log a tick, and shut down gracefully on
`SIGTERM` (so the panel's stop path is exercised properly).

| Folder | Runtime | Startup command |
|---|---|---|
| `node-bot/` | Node.js 22 | `node index.js` |
| `python-bot/` | Python 3.11 | `python main.py` |

## Deploy in 30 seconds

1. **My Bots → New Bot**, choose the runtime and the *ZIP upload* source.
2. Create a ZIP of the folder:

   ```bash
   cd examples && zip -r node-bot.zip node-bot && cd ..
   ```

3. Open the bot → **Deployments → Upload ZIP**, pick the archive. The panel extracts it,
   streams the files to the node in chunks and starts the container.
4. Watch the **Console** — you should see `example bot starting` and a tick every 10 s.

Set `BOT_TOKEN` under **Variables** and `SIMULATE_CRASH=1` to watch auto-restart recover
the bot after a real crash. Files under `data/` persist across restarts and redeploys.
