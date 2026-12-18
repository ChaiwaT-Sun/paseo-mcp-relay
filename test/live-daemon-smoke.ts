/**
 * Runs the plugin's server modules (outside Paseo's plugin host) against this machine's real
 * daemon and a local mock relay, using read-only tools only. Prints counts, never content.
 * Needs Node 22+ (global WebSocket); Paseo's bundled runtime works:
 *   ELECTRON_RUN_AS_NODE=1 "/Applications/Paseo.app/Contents/Frameworks/Paseo Helper (Plugin).app/Contents/MacOS/Paseo Helper (Plugin)" --import tsx test/live-daemon-smoke.ts
 */
import { PaseoBackend } from "../server/paseo-backend";
import { RelayClient } from "../server/relay-client";
import { RelayLoop } from "../server/relay-loop";
import { StatusStore } from "../server/status-store";
import { MockRelay } from "./mock-relay";

async function main() {
  const token = "live-smoke-token-0123456789";
  const machine = process.env.SMOKE_MACHINE ?? "personal";
  const relay = await new MockRelay({ token, machineId: machine, holdMs: 2000 }).start();
  const status = new StatusStore();
  const backend = new PaseoBackend({ daemonUrl: process.env.PASEO_DAEMON ?? "127.0.0.1:6767" });
  const loop = new RelayLoop({
    machineId: machine,
    relay: new RelayClient({ relayUrl: relay.url, token }),
    backend,
    status,
    log: (line) => console.log(line),
  });
  loop.start();
  await relay.waitForPolls(1, 20_000);
  const { tools, ...pollRest } = relay.polls[0]!.body as { tools?: Array<{ name: string }> };
  console.log("poll body:", JSON.stringify(pollRest), `tools=${tools?.length ?? 0}`);

  const ids = ["list_workspaces", "list_agents", "list_profiles"].map((tool) => relay.enqueue({ tool }));
  relay.enqueue({ tool: "create_terminal" });
  await relay.waitForResults(4, 30_000);
  const results = relay.results as any[];
  const agents = results.find((r) => r.id === ids[1])?.data?.agents ?? [];
  if (agents[0]) {
    relay.enqueue({ tool: "get_agent_status", args: { agent_id: agents[0].id } });
    relay.enqueue({ tool: "get_agent_activity", args: { agent_id: agents[0].id, limit: 5 } });
    await relay.waitForResults(6, 30_000);
  }
  let ok = true;
  for (const r of relay.results as any[]) {
    const data = r.data ?? {};
    const list = data.workspaces ?? data.agents ?? data.profiles ?? data.items;
    const itemsTagged = Array.isArray(list) ? list.every((i: any) => i.machine_id === machine) : true;
    const line = r.ok
      ? `ok  machine_id=${r.machine_id}/${data.machine_id} items=${Array.isArray(list) ? list.length : "-"} itemsTagged=${itemsTagged}`
      : `ERR machine_id=${r.machine_id} ${String(r.error).split(":", 1)[0]}`;
    console.log(`${r.id}: ${line}`);
    if (r.machine_id !== machine) ok = false;
    if (r.ok && (data.machine_id !== machine || !itemsTagged)) ok = false;
  }
  if (relay.rejectedResults > 0) ok = false;
  const forbidden = (relay.results as any[]).find((r) => r.id === "cmd-4");
  if (!String(forbidden?.error ?? "").startsWith("tool_not_allowed:")) ok = false;
  const { capabilities: _c, ...panel } = status.get();
  console.log("panel status:", JSON.stringify(panel));
  await loop.stop();
  await backend.close();
  await relay.stop();
  console.log(ok ? "LIVE SMOKE PASS" : "LIVE SMOKE FAIL");
  process.exit(ok ? 0 : 1);
}

void main();
