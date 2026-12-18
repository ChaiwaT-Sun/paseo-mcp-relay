# MCP relay

Connects this machine's Paseo daemon to a remote MCP relay, so tools on the relay can read and drive agents on this machine. The same plugin runs on several machines; each one identifies itself with a machine id.

## How it works

When the plugin loads, it first calls `GET {relay_url}/plugin/health` and stops if the relay says the token belongs to a different machine than the config names. It then long-polls `POST {relay_url}/plugin/poll` with a Bearer token. The relay holds each poll for up to 25 seconds and answers with one command or nothing. Each poll sends the machine id, Paseo and plugin versions, and the MCP schemas of the allowed tools. The plugin runs the command through the Paseo SDK on the local daemon and posts the outcome to `POST {relay_url}/plugin/result`. It polls again right after each answer and backs off exponentially, up to 60 seconds, after errors (or as long as a 429's Retry-After says). Commands whose `expires_at` has passed are skipped.

## Setup

Each machine needs a config file at `~/.paseo-mcp-relay/config.json`: either a one-time `pairing_code` from the relay, which the plugin exchanges for its own `token` and `machine_id`, or a `token` and `machine_id` directly. `relay_url` defaults to `https://paseo.tomatolab.tech`. The file stays outside the plugin folder and should be readable only by you. Requires Paseo 0.21.1 or later.

## Capabilities

Only these tools run: `list_workspaces`, `list_agents`, `get_agent_status`, `get_agent_activity`, `list_profiles`, `create_agent`, `send_agent_prompt`, `cancel_agent`, `create_profile`, and `update_profile`. Everything else is rejected, including terminals, permission approval, kill, archive, and delete. Every result, success or error, and every list item includes the machine id.

## Data

Workspace and agent metadata, agent activity, and profiles are sent to the configured relay when it asks for them. The plugin logs only command ids, tool names, and HTTP status codes; it never logs the token, prompts, or agent output. A sidebar row shows the machine name, connection state, last poll time, and last command.
