# ZK BOT CLOUD

Self-hosted bot hosting platform for **Node.js** and **Python**. Every bot runs in its own
Docker container with hard CPU / RAM / PID limits, a persistent data volume, a live WebSocket
console, and a full deployment pipeline (GitHub or ZIP). Remote nodes dial **out** to the panel,
so they work behind NAT, home connections and GitHub Codespaces without inbound ports.

```
Browser ──HTTPS──> Panel (Express + SQLite + WS)
                     │
        ┌────────────┴─────────────┐
        │ local node (in-process)  │      remote nodes (daemons)
        │ Docker CLI / process     │◄──── authenticated WS "/daemon"
        └────────────┬─────────────┘      (node dials out, no inbound ports)
                     │
              Docker containers  (zkbot-<id>)
```

## Quick start

```bash
git clone <this repo> zk-bot-cloud && cd zk-bot-cloud
./install.sh                     # prompts for admin username/password
```

The installer:

1. checks/installs Node.js 22+, `curl`, `tar`, `git`, `unzip` and Docker (where supported);
2. generates `.env` with a random `JWT_SECRET` (mode 600);
3. installs npm dependencies and runs database migrations;
4. registers the built-in **local node** and seeds settings;
5. creates the administrator account (forces a password change on first login);
6. starts the panel (systemd when available, otherwise a supervised background process);
7. waits for `/api/health` to return `ok` — it only reports success when checks actually pass;
8. prints the access URL, credentials and the runtime it selected.

Non-interactive: `ADMIN_USERNAME=admin ADMIN_PASSWORD='StrongPass123' ./install.sh --yes`.
Re-running `install.sh` is safe (idempotent). Other flags: `--port`, `--no-docker`, `--foreground`, `--skip-start`.

Then open the printed URL and sign in. Create your first bot from **My Bots → New Bot**.

## Features

**User panel** — Dashboard, My Bots, Create Bot wizard (runtime → source → limits → review),
bot overview with live stats, live console, file manager, environment variables, deployments
with logs and rollback, GitHub connection + webhook, schedules, persistent logs, backups,
account page with personal API keys, notifications.

**Admin panel** — overview with platform metrics, users and quotas, all bots, node management
(add node → one-time install command, rotate token, force reconnect, test), deployments,
resources, runtime versions and Docker images, audit logs, backups, API keys, announcements,
security posture, global settings, maintenance mode, Discord notifications.

**Runtime** — one container per bot:

```
docker run -d --name zkbot-<id> --label zk.managed=1
  --cpus N --memory Nm --memory-swap Nm --pids-limit 256
  --cap-drop ALL --security-opt no-new-privileges:true --restart no
  -v <workspace>:/app -w /app --env-file <workspace>/.zkbot.env
  --log-driver json-file --log-opt max-size=10m
  <runtime image> sh -c "<startup command>"
```

Hosted bots never see the Docker socket or the host filesystem. Workspaces live under
`DATA_DIR/<botId>` and persist across restarts, redeploys and container recreation.

**Node daemon** — dependency-free Node.js program (`daemon/`). Authenticated WebSocket to
`/daemon`, heartbeat every 5s with host telemetry, exponential backoff reconnect (1s → 60s),
persistent logs, DNS/TLS/proxy diagnostics, systemd unit when possible. The daemon never kills
hosted bots when its connection drops; containers keep running and reconnect on their own.

**Remote node protocol** — explicit request/response with correlation IDs, 45s default timeouts
(20 min for deployments), pending requests rejected on disconnect, and every inbound event scoped
to the node that owns the socket. Node tokens are `zkn_` + 64 hex chars, stored as SHA-256 hashes,
shown exactly once at creation/rotation, never returned by list endpoints.

**Real-time console** — `/ws/console?botId=&token=` streams `docker logs -f` output, replays the
buffered tail on connect/reconnect, stamps timestamps, persists to `data/logs/bots/<id>.log`,
supports filtering, search, clear, download and `docker exec` commands (admin-toggleable).

## Configuration

`.env` (see `.env.example`):

| Variable | Default | Notes |
|---|---|---|
| `PORT` | `3000` | HTTP port |
| `HOST` | `0.0.0.0` | Bind address |
| `JWT_SECRET` | generated | HS256 signing key — set a long random value in production |
| `DATA_ROOT` | `./data` | Parent of the database, workspaces, logs, backups and snapshots |
| `DATABASE_PATH` | `./data/zkbot.db` | SQLite file (its directory becomes the data root when set alone) |
| `DATA_DIR` | `./data/bots` | Bot workspaces |
| `LOGS_DIR` / `BACKUPS_DIR` | `<DATA_ROOT>/logs` / `<DATA_ROOT>/backups` | Override log and backup locations |
| `RUNTIME_MODE` | `auto` | `auto` \| `docker` (fail hard if missing) \| `local` (process fallback) |
| `PANEL_URL` | empty | Public URL used in node install commands; derived from the request when empty |
| `ADMIN_USERNAME` / `ADMIN_PASSWORD` | `admin` / generated | First-run credentials only |

The panel refuses to start with `RUNTIME_MODE=docker` if Docker is unavailable. In `auto` it falls
back to a process runtime and says so in the UI — that mode has no isolation and is for development.

## Remote nodes

1. **Admin → Nodes → Add node** — enter a name. The panel generates a token and a one-time
   install command signed with a 15-minute HMAC link.
2. Run the command on the target machine:

   ```bash
   curl -fsSL "https://panel.example.com/api/nodes/3/install.sh?sig=…" | sudo bash
   ```

   It installs Node.js if needed, writes `/opt/zkbot-node/config.json` with mode 600, starts the
   daemon via systemd, and verifies it. If systemd is unavailable (Codespaces, containers) it
   starts a detached process and **says so instead of pretending systemd is active**.
3. The node flips to **online** within ~15 seconds. Bots deployed to it use the same lifecycle
   abstraction as the local node.

Manual installation is also supported:

```bash
tar -xzf zkbot-daemon.tar.gz -C /opt/zkbot-node
cd /opt/zkbot-node && node index.js --panel https://panel.example.com --token zkn_…
```

Diagnostics: `tail -f /opt/zkbot-node/logs/daemon.log` (or `journalctl -u zkbot-node`).

### Panel URL safety

The Add Node dialog warns when the derived URL is `localhost`/`127.0.0.1`, a private IP,
plain HTTP on a public host, or a Codespaces `.app.github.dev` URL whose port is not Public.
Remote machines cannot reach those URLs — fix the URL (or port visibility) before installing.

## GitHub Codespaces

```bash
./install.sh --yes
```

- The forwarded port becomes the panel URL. The server binds `0.0.0.0` and accepts the
  `*.app.github.dev` origin, so the preview works out of the box.
- To add remote nodes, set the forward port to **Public** (Ports tab → right-click → Port
  Visibility), otherwise GitHub's proxy rejects the daemon handshake.
- systemd is unavailable inside Codespaces. The installer starts the panel as a background
  process and clearly states that automatic restart on reboot is not available.
- Docker-in-Docker is often available in Codespaces; if it is not, the module reports the
  process fallback instead of failing silently.

## Security model

| Concern | Implementation |
|---|---|
| Passwords | scrypt (N=16384, 64-byte digest), per-password salt, timing-safe compare |
| Sessions | HS256 JWT in the `Authorization` header, 7-day expiry, no cross-site cookies |
| API keys | `zk_` + 32 random bytes, SHA-256 hash at rest, explicit scopes, revocation |
| Node tokens | `zkn_` + 32 random bytes, authenticated during the WS upgrade, hashed at rest, rotation forces reconnect |
| Authorization | Every bot/file/deployment route checks ownership; admin routes require the admin role |
| Rate limits | Login 12/15min/IP, API 300/min, writes 60/min (configurable) |
| CSRF / CORS | Header-based JWT + `Origin` check on writes; no permissive CORS |
| Secrets | GitHub tokens, env values and webhooks are never returned in lists, logs or snapshots |
| Auditing | Login, bot lifecycle, deployments, node and settings changes recorded in `audit_log` |
| Containers | `--cap-drop ALL`, `no-new-privileges`, PID limit, memory ceiling, no Docker socket |
| Path safety | File operations are resolved inside the bot workspace; `..` escapes are rejected |

Report vulnerabilities privately to the maintainer instead of opening a public issue.

## Backups

Bot backups are `.tar.gz` archives of the workspace (excluding `.zkbot.env`), stored under
`data/backups/`, retained per the `backup_retention` setting, downloadable from the UI and
restorable in place. Create them manually or on a schedule (`backup` action with any cron
expression, e.g. `0 2 * * *`). Deployment snapshots (`data/snapshots/<botId>/`) power rollback.

## Example bots

`examples/` contains real Node.js and Python bots that log, persist state and shut down
cleanly on `SIGTERM`. ZIP one and deploy it from **Deployments → Upload ZIP** to verify the
whole pipeline in under a minute — see [`examples/README.md`](examples/README.md).

## API

REST + WebSocket, documented in [`docs/API.md`](docs/API.md). Typical usage:

```bash
curl -X POST https://panel/api/auth/login -H 'content-type: application/json' \
  -d '{"username":"admin","password":"…"}'          # → { token }

curl https://panel/api/bots -H "authorization: Bearer $TOKEN"
curl -X POST https://panel/api/bots/1/actions/restart -H "authorization: Bearer $TOKEN"
curl https://panel/api/bots -H "x-api-key: zk_…"     # scoped API key
```

## Development

```bash
npm install
cp .env.example .env
node scripts/seed.js            # migrations + local node (+ admin if missing)
npm run dev                     # node --watch server/index.js
npm test                        # unit, integration, daemon and SPA render tests
```

Useful scripts: `scripts/dev.sh` (dev server with a fresh temp DB), `scripts/prod.sh`
(production start with health check), `scripts/smoke.sh` (curl-based API smoke test).

## Project structure

```
install.sh                   installer (deps, DB, services, health checks)
server/
  index.js                   bootstrap, HTTP/WS servers, graceful shutdown
  api.js                     API composition + one-time daemon installer endpoints
  auth.js                    scrypt, JWT, token hashing
  db.js                      SQLite schema, migrations, seed helpers
  runtime.js                 Docker / process runtime detection + helpers
  nodes.js                   local/remote node abstraction, tokens, install info
  bots.js                    lifecycle, deployments, supervisor, schedules, backups
  gateway.js                 authenticated /daemon WebSocket gateway
  realtime.js                panel events + console streaming
  files.js                   chunked transfer, archive helpers
  notify.js                  Discord webhook + in-app notifications
  install-script.js          generated node installer
  routes/                    public, auth, bots, admin
daemon/                      standalone node daemon (one dependency: ws)
web/                         panel SPA (no build step)
docs/API.md                  REST + WebSocket + daemon protocol reference
scripts/                     seed, dev, prod, smoke
tests/                       node:test suites
```

## Troubleshooting

| Symptom | Check |
|---|---|
| Panel not reachable | `curl localhost:3000/api/health`; logs in `data/logs/panel.log` |
| Bot stuck at *starting* | `docker ps -a`; console output; deployment log for the real error |
| `Cannot find module '/app/index.js'` | The workspace is empty or the startup command points at a missing file. The panel now refuses to start such a bot and shows what to fix — upload/deploy the files, then correct the startup command if needed |
| Console shows *stream paused* / *idle* | No container is running yet. Deploy or start the bot; the terminal attaches automatically as soon as it exists |
| Bot says *crash loop detected* | The container exited 3 times in 10 minutes, so automatic restart was paused to protect the node. Fix the error in the console, then start it again |
| Container exits immediately | Startup command, missing dependencies, console output for the traceback |
| Node stays offline | `daemon.log` diagnostics (DNS/TLS), panel URL reachable from the node, port visibility |
| `permission denied` on Docker | `sudo usermod -aG docker $USER`, then re-login |
| Codespaces daemon cannot connect | Port visibility must be **Public** |
| Reset admin password | `ADMIN_PASSWORD='NewStrongPass123' node scripts/seed.js` won't overwrite; use the admin panel or delete `data/zkbot.db` for a fresh install |

## License

MIT.
