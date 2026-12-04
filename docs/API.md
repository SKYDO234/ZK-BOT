# ZK BOT CLOUD — API reference

Base URL: `https://<panel>/api`. All responses are JSON. Errors use
`{"error": "message"}` with a matching HTTP status (`400`, `401`, `403`, `404`, `409`, `429`, `503`).

## Authentication

Two mechanisms:

1. **Session JWT** — `POST /api/auth/login`, then send `Authorization: Bearer <token>`.
   Tokens expire after 7 days. Logging out simply discards the token client-side.
2. **API key** — send `X-API-Key: zk_…`. Keys carry scopes and can never be used where a scope
   is missing. Admin-scoped keys are required for `/api/admin/*`.

```bash
TOKEN=$(curl -s -X POST https://panel/api/auth/login \
  -H 'content-type: application/json' \
  -d '{"username":"admin","password":"secret"}' | jq -r .token)
curl -s https://panel/api/bots -H "authorization: Bearer $TOKEN"
```

Scopes: `bots:read`, `bots:write`, `bots:delete`, `files`, `env`, `deploy`, `logs`, `backups`,
`nodes:read`, `admin`.

Rate limits: login 12 attempts / 15 min / IP; API 300 requests / min / identity;
writes 60 / min / identity. Limits return `429` with `Retry-After`.

## Health & public

| Method | Path | Description |
|---|---|---|
| GET | `/api/health` | `200` when database and local node are healthy, `503` otherwise |
| GET | `/api/public/config` | Branding, maintenance state, announcements, runtime availability |
| POST | `/api/webhooks/github/:botId?secret=…` | GitHub push webhook (HMAC `X-Hub-Signature-256` or `secret` query) |

## Auth & account

| Method | Path | Body / notes |
|---|---|---|
| POST | `/api/auth/login` | `{username, password}` → `{token, user, mustChangePassword}` |
| GET | `/api/auth/me` | Current user + quotas |
| POST | `/api/auth/logout` | Audit entry only (stateless JWT) |
| POST | `/api/auth/change-password` | `{currentPassword, newPassword}` |
| PATCH | `/api/auth/account` | `{email}` |
| GET | `/api/auth/account/api-keys` | List personal keys (never the secret) |
| POST | `/api/auth/account/api-keys` | `{name, scopes[], admin?}` → `{key}` shown once |
| DELETE | `/api/auth/account/api-keys/:id` | Revoke |

## Bots

| Method | Path | Notes |
|---|---|---|
| GET | `/api/dashboard` | Totals, quotas, bots, deployments, notifications, usage series |
| GET | `/api/bots` | Own bots (`?all=1` for admins) |
| POST | `/api/bots` | Create; see body below |
| GET | `/api/bots/:id` | Bot, live stats, latest deployment, `workspace {fileCount, empty}` |
| PATCH | `/api/bots/:id` | `{name, startupCommand, cpu, ram, disk, autoRestart, nodeId(admin)}` |
| DELETE | `/api/bots/:id` | Removes container, workspace, backups |
| POST | `/api/bots/:id/actions/:action` | `start` \| `stop` \| `restart` \| `kill`. `start` returns 400 `EMPTY_WORKSPACE` (or a startup-file error) instead of launching a container that cannot boot |
| GET | `/api/bots/:id/stats?hours=1` | `{current, limits, history[], uptime}` |
| GET | `/api/bots/:id/logs?tail=500&search=` | `{live, persisted[], nodeOnline}` |
| DELETE | `/api/bots/:id/logs` | Truncate persisted logs |
| POST | `/api/bots/:id/console/command` | `{command}` → `{stdout, stderr, code}` |

Create body:

```json
{
  "name": "support-bot",
  "runtime": "nodejs",
  "runtimeVersion": "20",
  "sourceType": "github",
  "repoUrl": "https://github.com/acme/support-bot",
  "branch": "main",
  "githubToken": "ghp_…",
  "startupCommand": "npm start",
  "cpu": 50, "ram": 256, "disk": 512,
  "nodeId": 1,
  "autoRestart": true,
  "env": [{"key": "DISCORD_TOKEN", "value": "…"}]
}
```

Responses never include the GitHub token; `hasGithubToken` is returned instead.

## Deployments

| Method | Path | Notes |
|---|---|---|
| POST | `/api/bots/:id/deploy` | GitHub deploy → `202 {deploymentId}` |
| POST | `/api/bots/:id/deploy/archive` | Raw ZIP body (up to 512 MB) → `202 {deploymentId}`. A single top-level project folder is flattened into the workspace root |
| GET | `/api/bots/:id/deployments?limit=25` | History |
| GET | `/api/bots/:id/deployments/:depId` | Full record including log |
| POST | `/api/bots/:id/deployments/:depId/rollback` | Restore snapshot and restart |

Deployments run asynchronously. Progress is streamed on the panel WebSocket as
`deployment:log` / `deployment:finished`; failures keep the real node error in `error`.

## GitHub

| Method | Path | Notes |
|---|---|---|
| GET | `/api/bots/:id/github` | Repo, branch, webhook URL, auto-deploy flag |
| PUT | `/api/bots/:id/github` | `{repoUrl, branch, token?}` |
| POST | `/api/bots/:id/github/rotate-webhook` | New webhook secret + URL |

## Files

All paths are relative to the bot workspace. Traversal outside it is rejected.

| Method | Path | Notes |
|---|---|---|
| GET | `/api/bots/:id/files?path=` | Directory listing |
| GET | `/api/bots/:id/files/content?path=` | Text content (≤ 2 MB) |
| PUT | `/api/bots/:id/files/content` | `{path, content}` |
| POST | `/api/bots/:id/files` | `{op: "mkdir"\|"rename"\|"delete", path, to?}` |
| POST | `/api/bots/:id/files/upload?path=&offset=&final=&uploadId=` | Raw chunk body (≤ 16 MB per request); `offset=0` truncates, `final=1` flushes to the node |
| GET | `/api/bots/:id/files/download?path=` | Streamed download |
| POST | `/api/bots/:id/files/extract` | `{path}` for `.zip` ≤ 50 MB |

Large uploads must be chunked; the server appends chunks to a temporary file and forwards the
assembled file to the node in bounded 48 KB frames.

## Environment variables

| Method | Path | Notes |
|---|---|---|
| GET | `/api/bots/:id/env` | `{variables: [{id, key, value}]}` |
| PUT | `/api/bots/:id/env` | `{variables: [{key, value}]}` replaces all |
| POST | `/api/bots/:id/env` | Add or update a single variable |
| DELETE | `/api/bots/:id/env/:key` | Remove |

Values are written to `.zkbot.env` on the node but excluded from backups/snapshots.
Restart the bot to apply changes.

## Schedules

| Method | Path | Notes |
|---|---|---|
| GET | `/api/bots/:id/schedules` | List |
| POST | `/api/bots/:id/schedules` | `{name, cron, action: restart\|start\|stop\|backup}` |
| PATCH | `/api/schedules/:id` | `{enabled, cron, name, action}` |
| POST | `/api/schedules/:id/run` | Execute immediately |
| DELETE | `/api/schedules/:id` | Remove |

Cron is 5 fields; `*`, `*/n`, ranges and lists are supported. `backup` archives the workspace
using the same retention as a manual backup.

## Backups

| Method | Path | Notes |
|---|---|---|
| GET | `/api/bots/:id/backups` | `{backups[], retention}` |
| POST | `/api/bots/:id/backups` | Create archive |
| POST | `/api/bots/:id/backups/:backupId/restore` | Stop → restore → start |
| GET | `/api/bots/:id/backups/:backupId/download` | Download `.tar.gz` |
| DELETE | `/api/bots/:id/backups/:backupId` | Delete file + record |

## Notifications & nodes

| Method | Path | Notes |
|---|---|---|
| GET | `/api/notifications` | Last 100 + unread count |
| POST | `/api/notifications/read` | `{ids?}` or all |
| DELETE | `/api/notifications/:id` | Delete |
| GET | `/api/nodes` | Nodes visible to the caller (no tokens) |
| GET | `/api/runtimes` | Supported runtime versions |

## Admin

Every route below requires the `admin` role (or an admin-scoped API key).

| Method | Path | Notes |
|---|---|---|
| GET | `/api/admin/dashboard` | Platform counts, series, nodes, audit |
| GET/POST | `/api/admin/users` | List / create (`{username, password?, role, cpu, ram, disk, maxBots}`) |
| PATCH/DELETE | `/api/admin/users/:id` | Update, delete (cascades bots) |
| POST | `/api/admin/users/:id/reset-password` | New password returned once |
| GET | `/api/admin/bots` | All bots with owners |
| POST | `/api/admin/bots/:id/actions/:action` | Admin lifecycle control |
| DELETE | `/api/admin/bots/:id` | Force delete |
| GET/POST | `/api/admin/nodes` | List / create (`{name, location?}` → node + install command) |
| PATCH/DELETE | `/api/admin/nodes/:id` | Update / remove (bots must be moved) |
| POST | `/api/admin/nodes/:id/rotate-token` | New token + install command (old token invalid at once) |
| GET | `/api/admin/nodes/:id/install` | One-time install command (410 after the token is consumed) |
| POST | `/api/admin/nodes/:id/reconnect` | Force the daemon to reconnect |
| POST | `/api/admin/nodes/:id/test` | Live `hostInfo` round-trip |
| GET | `/api/admin/deployments` | All deployments (`?status=&limit=`) |
| GET | `/api/admin/deployments/:id` | Full deployment with log |
| GET | `/api/admin/resources` | Per-node telemetry, allocation per user |
| GET | `/api/admin/runtimes` | Versions + local Docker images |
| POST | `/api/admin/images/pull` | `{runtime, version}` |
| GET | `/api/admin/logs` | Audit log (`?search=&limit=`) |
| GET | `/api/admin/backups` | All backups + total size |
| GET | `/api/admin/api-keys` | All keys |
| DELETE | `/api/admin/api-keys/:id` | Revoke |
| GET/POST/DELETE | `/api/admin/announcements` | Announcement CRUD |
| GET | `/api/admin/settings` | Settings + security snapshot |
| PATCH | `/api/admin/settings` | Update settings (see below) |
| POST | `/api/admin/maintenance` | `{enabled, message?}` |
| GET | `/api/admin/security` | Security posture |
| POST | `/api/admin/notifications/test` | Discord webhook test |
| GET | `/api/admin/system` | Process info, containers, nodes |

Settings keys: `platform_name`, `backup_retention`, `console_commands`, `github_autodeploy`,
`rate_limit_enabled`, `registration_enabled`, `maintenance_mode`, `maintenance_message`,
`discord_webhook`, `discord_events`, `default_cpu`, `default_ram`, `default_disk`.

## Signed daemon installer

| Method | Path | Auth |
|---|---|---|
| GET | `/api/nodes/:id/install.sh?sig=…` | HMAC signature, 15 min TTL, single use |
| GET | `/api/nodes/:id/bundle.tar.gz?sig=…` | Same signature |

The script embeds the raw node token (kept in panel memory only until the daemon first connects).

## WebSockets

### Panel events — `/ws?token=<JWT>`

Server messages: `{type, data, at}`.

| Type | Payload |
|---|---|
| `hello` | `{user, serverTime}` |
| `bot:status` | `{botId, status}` |
| `bot:created` / `bot:deleted` | `{botId, bot?}` |
| `deployment:log` | `{botId, deploymentId, line}` |
| `deployment:started` / `deployment:finished` | `{botId, deploymentId, status?}` |
| `notification` | In-app notification payload |
| `node:connected` / `node:disconnected` / `node:heartbeat` | `{nodeId, …}` (admins only) |

Bots are scoped: users receive events only for their own bots; admins receive all.

### Console — `/wc/console` → `/ws/console?botId=<id>&token=<JWT>`

Client accepts: `{type:"command", command}`, `{type:"resync", tail}`, `{type:"ping"}`.

Server messages: `ready`, `history`, `log` (chunk), `status`, `pong`, `command:result`,
`error`. Reconnects replay the buffered tail, so the terminal never sits empty.

### Daemon — `/daemon?token=zkn_…`

The token is validated during the HTTP upgrade; invalid tokens get `401`/`403` before a socket
is created. One active socket per node; newer connections evict older ones.

```jsonc
// daemon → panel
{"type":"hello","daemonVersion":"1.0.0","hostInfo":{...},"capabilities":{"docker":true},"containers":[...]}
{"type":"heartbeat","hostInfo":{...},"containers":[...]}
{"type":"response","id":"<uuid>","ok":true,"result":{...}}
{"type":"event","event":"log","data":{"botId":3,"chunk":"..."}}

// panel → daemon
{"type":"welcome","node":{"id":3,"name":"vps-1"}}
{"type":"request","id":"<uuid>","action":"start","payload":{...}}
{"type":"revoked","reason":"token rotated"}
```

Actions: `inspect`, `provision`, `start`, `stop`, `restart`, `kill`, `command`, `stats`, `logs`,
`fs:op`, `deploy`, `stream:start`, `stream:stop`, `images`, `hostInfo`, `listManaged`.

Timeout is 45 s by default (20 min for `deploy`). Pending requests are rejected when the socket
closes, and the panel verifies the responding socket owns the node. Inbound `nodeId` values are
ignored — the socket identity is authoritative.
