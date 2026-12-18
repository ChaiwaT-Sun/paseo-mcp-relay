# paseo-mcp-relay

A Paseo plugin that connects your Paseo daemon to a remote **MCP relay**, so Claude (or any MCP client connected to that relay) can list and drive Paseo agents on your machines.

```
Claude / MCP client  ──►  your relay (HTTPS)  ◄──  this plugin (outbound long-poll)  ──►  local Paseo daemon
```

The connection is **outbound only**: the plugin polls the relay over HTTPS, so your machine needs no open ports, tunnel or public address.

> **A relay is required.** This repository is only the plugin, the machine side. It does nothing without a relay server that speaks the protocol described in [Relay protocol](#relay-protocol). By default the plugin uses the team relay at `https://paseo.tomatolab.tech`; to use another relay, set `relay_url` in the config.

## Team install (paseo.tomatolab.tech)

You need the **team code** from whoever runs the relay. You don't need an invite or a password.

### Prerequisites

- **Paseo 0.21.1 or later**, with its daemon running on this machine (`paseo --version`).
- **Plugins enabled** in Paseo: Settings > Plugins > Enable plugins, or set `"pluginsEnabled": true` in `~/.paseo/config.json` and run `paseo reload`.
- **git, Node.js 22+ and npm**.

### 1. Install the plugin

```bash
git clone https://github.com/ChaiwaT-Sun/paseo-mcp-relay.git ~/paseo-mcp-relay
cd ~/paseo-mcp-relay && npm install
paseo plugin install ~/paseo-mcp-relay      # use the absolute path of the clone
paseo plugin enable paseo-mcp-relay         # if `paseo plugin ls` shows it disabled
```

### 2. Add the connector in Claude

In Claude, add a custom connector with the URL **`https://paseo.tomatolab.tech/mcp`**. On the connect page, enter the **team code** and **your name**. The relay creates your account and shows two codes:

- an **account code** (`PSA-…`). **It is shown only once, so save it** somewhere safe, such as a password manager. You need it to connect Claude again later.
- a **pairing code** like `ABCD-EFGH`. It works once and expires after **30 minutes**.

Leave that page open for the next step.

### 3. Enter the pairing code in the plugin

In Paseo, click **Relay · pair this machine** in the sidebar. Type the pairing code into the box and click **Pair**.

The plugin trades the code for this machine's own token and saves the token and machine name to `~/.paseo-mcp-relay/config.json` (folder 700, file 600). It starts working right away, without a reload, and you never handle the token yourself. Then click **"กลับไปที่ Claude"** (back to Claude) on the connect page.

The plugin proposes this computer's hostname as the machine name, for example `alices-macbook-pro`. The relay keeps that name if it's free; otherwise it picks one such as `alice-2`.

If something goes wrong, the panel shows the reason under the box: the code is wrong, expired or already used; the name is taken; or there were too many wrong codes from your network. Ask Claude for a new code and try again.

<details>
<summary>Fallback: pair through the config file</summary>

Put the code in the config yourself, then reload the plugin:

```bash
mkdir -p ~/.paseo-mcp-relay && chmod 700 ~/.paseo-mcp-relay
printf '{\n  "pairing_code": "ABCD-EFGH"\n}\n' > ~/.paseo-mcp-relay/config.json   # your code
chmod 600 ~/.paseo-mcp-relay/config.json
paseo plugin reload paseo-mcp-relay
```

To choose the machine name yourself, add `"machine_id": "my-laptop"` next to `pairing_code`. If someone else owns that name, pairing fails and says so.
</details>

### 4. Check that it connects

The sidebar row changes to **Relay · alices-macbook-pro (alice)** with a green dot. Click it to see the relay host, the last poll and the last command. Or run:

```bash
paseo plugin logs paseo-mcp-relay
```

```
[mcp-relay] paired as machine "alices-macbook-pro" (owner alice); token saved to config
[mcp-relay] started for machine "alices-macbook-pro" -> paseo.tomatolab.tech
[mcp-relay alices-macbook-pro] token verified for machine "alices-macbook-pro" (owner alice)
```

In Claude, ask it to list your Paseo machines. Claude sees only your own machines.

### Later: reconnect Claude, add machines, re-pair

- **Reconnect a connector** (new Claude account, or the connector was removed): add `https://paseo.tomatolab.tech/mcp` again and choose **"เคยเชื่อมแล้ว – ใช้รหัสบัญชีเดิม"** (already connected: use my existing account code). Then enter your `PSA-…` account code.
- **Another machine, or a fresh code:** ask Claude **"ขอรหัสจับคู่ Paseo ใหม่"** ("give me a new Paseo pairing code"). You get a new 30-minute code. Enter it in the plugin panel on that machine.
- **Re-pair this machine:** if the token is rejected (the machine was removed, or paired again elsewhere), the sidebar shows **Relay · re-pair needed** and the panel shows the code box. Enter a new code there. To re-pair a machine that still works, open the panel and click **Re-pair with a new code…**

### Troubleshooting

| Log / panel shows | Meaning | Fix |
| --- | --- | --- |
| Sidebar: **Relay · pair this machine** | Not paired yet | Enter a pairing code in the panel (step 3) |
| `pairing failed: pairing code is invalid, expired or already used` | Bad, expired (30 min) or already-used code | Ask Claude for a new code and enter it in the panel |
| `pairing failed: machine name is already taken` | Someone else owns the `machine_id` you set | Remove `machine_id` from the config, or choose another name |
| `pairing attempt failed (… 429)` | Too many wrong codes from your network | The plugin waits and retries on its own |
| `stopped polling: token rejected (HTTP 401): … re-pair` / panel "re-pair needed" | The machine was removed, or paired again on another install, which cancels this token | Enter a new code in the panel (sidebar shows **Relay · re-pair needed**) |
| `token belongs to machine "X", but config machine_id is "Y"` | Config edited by hand | Set `machine_id` to `X`, or re-pair |
| `network error (ECONNREFUSED)` / `request timed out` | Relay not reachable | Check `relay_url` and your network; the plugin keeps retrying, waiting up to 60 s between tries |

## Config reference

The config is `~/.paseo-mcp-relay/config.json`. It sits outside the plugin folder, and you should never commit it. To keep it elsewhere, set `PASEO_MCP_RELAY_CONFIG=/path/to/config.json` in the daemon's environment.

| Key | Meaning |
| --- | --- |
| `relay_url` | Relay base URL. Default `https://paseo.tomatolab.tech`. Must be `https://`; plain `http://` is accepted only for `localhost`. |
| `pairing_code` | Fallback to the panel: a one-time code from the relay (valid 30 min). Used only when there is no `token`; removed after pairing. |
| `machine_id` | This machine's name. Pairing writes the name the relay assigned. Optional before pairing (otherwise the hostname is proposed). With a `token`, it must be the token's machine. |
| `token` | This machine's token. Written by pairing, and sent only in the `Authorization: Bearer` header. When a token is present, `pairing_code` is ignored. |
| `daemon_url` | Local Paseo daemon address. Default `127.0.0.1:6767`. |
| `daemon_password` | Only if your local daemon has a password. |

You need either `pairing_code`, or `token` plus `machine_id`. A relay without pairing codes can still hand out a token directly:

```json
{ "relay_url": "https://relay.example.com", "machine_id": "office", "token": "…" }
```

Don't paste tokens into chats, issues or commits. If one leaks, re-pair the machine: the new token cancels the old one.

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

For anyone writing or running a relay. Every call except `/plugin/enroll` sends `Authorization: Bearer <token>`, and the relay maps each token to one machine name.

- `POST /plugin/enroll` (no auth), body `{"pairing_code", "machine_id"?, "plugin_version"?}`, returns `200 {"machine_id", "owner", "token"}`. `machine_id` is the configured name or, failing that, the hostname. The plugin saves the `machine_id` the relay returns. If only a hostname was proposed and the code is bound to another name (`409 machine_mismatch`), the plugin retries once without a name. A `401`/`409` is final: the plugin shows the error and stops. On `429`/`5xx` it waits (`Retry-After` if given) and tries again.
- `GET /plugin/health` → `200 {"ok": true, "machine": "<name>", "owner"?: "<user>", "server_time": "<ISO>"}`. The plugin calls it before the first poll. If `machine` differs from `machine_id`, it doesn't poll.
- A `401`/`403` on health or poll means the token was revoked. The plugin stops and shows "re-pair needed" instead of retrying.
- `POST /plugin/poll`, body `{"machine_id", "paseo_version", "plugin_version", "capabilities": [...], "tools": [{name, description, inputSchema}]}`. The relay holds the request for up to 25 s, then answers `200 {"command": {"id", "tool", "args", "expires_at"}}` or `204`. The client times out at 35 s, and on 429 it waits for `Retry-After`.
- `POST /plugin/result`, body `{"id", "machine_id", "ok": true, "data"}` or `{"id", "machine_id", "ok": false, "error": "<code>: <message>"}`. `data` also carries `machine_id`. Network errors, 429 and 5xx are retried up to 3 times; 404 and 409 are final. On 413 the plugin sends a `too_large: …` error instead.
- Results over 240 KiB are trimmed: the largest list drops items and the result gets `truncated: true` and `omitted_items`.
- `expires_at` may be ISO-8601, epoch seconds or epoch milliseconds. The plugin skips expired commands without sending a result and stops a command at its `expires_at`. Up to 4 commands run at once, and duplicate ids are ignored.
- After other errors, the plugin waits 1 s, 2 s, 4 s … up to 60 s between retries, with ±20% jitter.

## Development

```
paseo-plugin.json       manifest (id: paseo-mcp-relay, requires Paseo >= 0.21.1)
index.server.ts         daemon entry: config, poll loop, status stream
index.client.tsx        app entry: sidebar row + status popover
server/config.ts        reads ~/.paseo-mcp-relay/config.json
server/relay-client.ts  /plugin/enroll, /plugin/health, /plugin/poll, /plugin/result
server/pairing.ts       pairing_code -> token, saved to the config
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
