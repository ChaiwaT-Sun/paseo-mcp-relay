# paseo-mcp-relay

A Paseo plugin that connects your Paseo daemon to a remote **MCP relay**, so Claude (or any MCP client connected to that relay) can list and drive Paseo agents on your machines.

```
Claude / MCP client  ──►  your relay (HTTPS)  ◄──  this plugin (outbound long-poll)  ──►  local Paseo daemon
```

The connection is **outbound only**: the plugin polls the relay over HTTPS, so your machine needs no open ports, tunnel or public address.

> **A relay is required.** This repository is only the plugin, the machine side. It does nothing until it is pointed at a relay server that speaks the protocol described in [Relay protocol](#relay-protocol). The relay issues one token per machine and publishes the tools to MCP clients. If someone runs a relay for you, they give you its URL, your machine name and your token.

## Prerequisites

- **Paseo 0.21.1 or later**, with its daemon running on the machine (`paseo --version`).
- **Plugins enabled** in Paseo: Settings > Plugins > Enable plugins, or set `"pluginsEnabled": true` in `~/.paseo/config.json` and run `paseo reload`.
- **Node.js 22+ and npm**. You only need them to run the tests; Paseo installs the plugin's dependencies itself.
- From your relay operator:
  - the **relay URL**, e.g. `https://relay.example.com`
  - this machine's **name** (`machine_id`), e.g. `office`
  - this machine's **token**

## Install

### 1. Get the plugin

```bash
git clone https://github.com/ChaiwaT-Sun/paseo-mcp-relay.git ~/paseo-mcp-relay
cd ~/paseo-mcp-relay
npm install
npm run typecheck && npm test      # optional: 19 tests against a local mock relay
```

### 2. Create the config file

The config lives **outside** the plugin folder, at `~/.paseo-mcp-relay/config.json`. Use one file per machine and never commit it.

```bash
mkdir -p ~/.paseo-mcp-relay && chmod 700 ~/.paseo-mcp-relay
cp config.example.json ~/.paseo-mcp-relay/config.json
chmod 600 ~/.paseo-mcp-relay/config.json
$EDITOR ~/.paseo-mcp-relay/config.json
```

```json
{
  "relay_url": "https://relay.example.com",
  "machine_id": "office",
  "token": "PASTE-THIS-MACHINE'S-TOKEN-HERE"
}
```

| Key | Required | Meaning |
| --- | --- | --- |
| `relay_url` | yes | Your relay's base URL. Must be `https://`. Plain `http://` is accepted only for `localhost`, for the mock relay. |
| `machine_id` | yes | This machine's name. It must be the name the relay has for this token: 1–64 letters, digits, `.`, `_` or `-`. |
| `token` | yes | This machine's token from the relay. It is sent only in the `Authorization: Bearer` header. |
| `daemon_url` | no | Local Paseo daemon address. Default `127.0.0.1:6767`. |
| `daemon_password` | no | Only if your local daemon has a password. |

To keep the config somewhere else, set `PASEO_MCP_RELAY_CONFIG=/path/to/config.json` in the daemon's environment.

### 3. Get a token

Tokens come from the relay. Each machine gets its own, and the relay maps it to that machine's name. How you get yours depends on the relay. If it stores tokens as files on its server, copy yours straight into the config without printing it on screen:

```bash
ssh you@relay-host cat '~/path/to/tokens/office.token' | python3 -c '
import json, os, sys
p = os.path.expanduser("~/.paseo-mcp-relay/config.json")
d = json.load(open(p)); d["token"] = sys.stdin.read().strip()
open(p, "w").write(json.dumps(d, indent=2) + "\n")'
chmod 600 ~/.paseo-mcp-relay/config.json
```

Don't paste tokens into chats, issues or commits. If one leaks, ask the relay operator to issue a new one.

### 4. Install into Paseo

```bash
paseo plugin install ~/paseo-mcp-relay      # use the absolute path of the clone
paseo plugin enable paseo-mcp-relay         # if `paseo plugin ls` shows it disabled
```

After you edit the config or pull a new version, run `paseo plugin reload paseo-mcp-relay`.

### 5. Check that it connects

```bash
paseo plugin ls                             # paseo-mcp-relay  running  yes
paseo plugin logs paseo-mcp-relay
```

A working setup logs:

```
[mcp-relay] started for machine "office" -> relay.example.com
[mcp-relay office] token verified for machine "office"
```

After that the log stays quiet until a command arrives, then shows lines like `command cmd_… list_agents ok in 12ms`. The Paseo sidebar also shows a **Relay · office** row with the connection state.

You can also check the relay itself:

```bash
curl -s https://relay.example.com/healthz          # {"ok":true}
```

| Log / panel shows | Meaning | Fix |
| --- | --- | --- |
| `not started: config file not found` | No config file | Do step 2 |
| `invalid config: …` | Bad or missing key | Fix the field it names |
| `token rejected (HTTP 401)` | Wrong token | Copy the token again (step 3) |
| `token belongs to machine "X", but config machine_id is "Y"` | Name doesn't match the token | Set `machine_id` to `X` |
| `network error (ECONNREFUSED)` / `request timed out` | Relay not reachable | Check `relay_url` and the relay; the plugin keeps retrying, waiting up to 60 s between tries |

## What the relay can do on your machine

Only these tools run. Everything else is rejected, including terminals, permission approval, kill, archive and delete.

| Tool | Args | Notes |
| --- | --- | --- |
| `list_workspaces` | — | |
| `list_agents` | `workspace_id?`, `include_archived?` | |
| `get_agent_status` | `agent_id` | |
| `get_agent_activity` | `agent_id`, `limit?` (1–200, default 20) | Latest timeline items. Text is cut at 4,000 characters; reasoning is left out. |
| `list_profiles` | — | |
| `create_agent` | `workspace` (id, name or directory), `prompt`, `profile?` (id or name), `title?` | Without a profile: Claude with its default model. |
| `send_agent_prompt` | `agent_id`, `prompt`, `active_turn_behavior?` (`queue` default, `interrupt`, `steer`) | |
| `cancel_agent` | `agent_id` | Cancels the running turn only. |
| `create_profile` | `profile: {name, provider, id?, model?, mode_id?, thinking_option_id?, system_prompt?, notes?, icon?, color?, options?}` | The id is derived from the name if omitted. |
| `update_profile` | `profile_id` (id or name), `patch: {…}`; `null` clears a field | No delete. |

Arguments are strict: unknown keys fail with `invalid_args`. The plugin sends these JSON schemas to the relay on every poll.

**Data sent to the relay:** workspace and agent metadata, agent activity and profiles, but only when the relay asks. The plugin logs only command ids, tool names, durations and HTTP codes. It never logs the token, prompts or agent output, and the panel shows only the relay host.

## Relay protocol

For anyone writing or running a relay. Every call sends `Authorization: Bearer <token>`, and the relay maps each token to one machine name.

- `GET /plugin/health` → `200 {"ok": true, "machine": "<name>", "server_time": "<ISO>"}`. The plugin calls it before the first poll and after any 401/403. If `machine` differs from `machine_id`, the plugin doesn't poll.
- `POST /plugin/poll`, body `{"machine_id", "paseo_version", "plugin_version", "capabilities": [...], "tools": [{name, description, inputSchema}]}`. The relay holds the request for up to 25 s, then answers `200 {"command": {"id", "tool", "args", "expires_at"}}` or `204`. The client times out at 35 s, and on 429 it waits for `Retry-After`.
- `POST /plugin/result`, body `{"id", "machine_id", "ok": true, "data"}` or `{"id", "machine_id", "ok": false, "error": "<code>: <message>"}`. `data` also carries `machine_id`. Network errors, 429 and 5xx are retried up to 3 times; 404 and 409 are final. On 413 the plugin sends a `too_large: …` error instead.
- Results over 240 KiB are trimmed: the largest list drops items and the result gets `truncated: true` and `omitted_items`.
- `expires_at` may be ISO-8601, epoch seconds or epoch milliseconds. The plugin skips expired commands without sending a result and stops a command at its `expires_at`. Up to 4 commands run at once, and duplicate ids are ignored.
- After errors, the plugin waits 1 s, 2 s, 4 s … up to 60 s between retries, with ±20% jitter.

## Development

```
paseo-plugin.json       manifest (id: paseo-mcp-relay, requires Paseo >= 0.21.1)
index.server.ts         daemon entry: config, poll loop, status stream
index.client.tsx        app entry: sidebar row + status popover
server/config.ts        reads ~/.paseo-mcp-relay/config.json
server/relay-client.ts  /plugin/health, /plugin/poll, /plugin/result
server/relay-loop.ts    long-poll loop, backoff, expiry, dispatch, result posting
server/tools.ts         allowlisted tools, argument schemas, Paseo SDK calls
server/paseo-backend.ts SDK connection to the local daemon
test/                   mock relay, unit tests, live smoke test
```

```bash
npm run typecheck
npm test
MOCK_RELAY_TOKEN=local-mock-token-0123456789 MOCK_RELAY_MACHINE=office npm run mock-relay -- --smoke
```

To try the installed plugin without a real relay, point `relay_url` at `http://127.0.0.1:8787`, use the same mock token and machine name, run the mock relay, then `paseo plugin reload paseo-mcp-relay`. To drive it by hand:

```bash
curl -s localhost:8787/admin/enqueue -d '{"tool":"list_agents","args":{}}'
curl -s localhost:8787/admin/results
```

A live smoke test runs the server modules against your real daemon and the mock relay, with read-only tools only. It needs Node 22+:

```bash
SMOKE_MACHINE=office npx tsx test/live-daemon-smoke.ts
```
