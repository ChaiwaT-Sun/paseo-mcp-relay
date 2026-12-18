/**
 * Local mock relay for testing the installed plugin before pointing it at the real relay.
 *
 *   MOCK_RELAY_TOKEN=<token> [MOCK_RELAY_MACHINE=<name>] npm run mock-relay -- [--port 8787] [--smoke] [--verbose]
 *
 * Point the plugin's config at it with relay_url "http://127.0.0.1:8787" and the same token.
 *
 * --smoke   enqueue read-only commands plus a forbidden and an expired one, check the results, exit.
 * --verbose print full result payloads (they may contain agent output; this is your terminal only).
 *
 * Without --smoke it stays up; enqueue commands with:
 *   curl -s localhost:8787/admin/enqueue -d '{"tool":"list_agents","args":{}}'
 *   curl -s localhost:8787/admin/results
 */
import { MockRelay } from "./mock-relay";

const argv = process.argv.slice(2);
const flag = (name: string) => argv.includes(name);
const portArg = argv.indexOf("--port");
const port = portArg >= 0 ? Number(argv[portArg + 1]) : 8787;
const token = process.env.MOCK_RELAY_TOKEN ?? "";
if (token.length < 16) {
  console.error("Set MOCK_RELAY_TOKEN (16+ chars) to the token in the plugin's config.");
  process.exit(2);
}

async function main() {
  const machineId = process.env.MOCK_RELAY_MACHINE?.trim() || undefined;
  const relay = await new MockRelay({ token, machineId, port, holdMs: 25_000 }).start();
  console.log(`mock relay listening on ${relay.url}`);

  let printed = 0;
  setInterval(() => {
    while (printed < relay.results.length) {
      const r = relay.results[printed++] as { id: string; ok: boolean; data?: Record<string, unknown>; error?: unknown };
      const summary = r.ok
        ? `ok  machine_id=${String(r.data?.machine_id)} keys=${Object.keys(r.data ?? {}).join(",")}`
        : `ERR ${JSON.stringify(r.error)}`;
      console.log(`result ${r.id}: ${summary}`);
      if (flag("--verbose")) console.log(JSON.stringify(r, null, 2));
    }
  }, 200).unref();

  if (!flag("--smoke")) {
    console.log("waiting for the plugin to poll… (Ctrl+C to stop)");
    await relay.waitForPolls(1, 24 * 3600_000);
    const first = relay.polls[0]!;
    console.log(`first poll: authorized=${first.auth === `Bearer ${token}`} body=${JSON.stringify(first.body)}`);
  } else {
    const checks: Array<[string, boolean]> = [];
    console.log("smoke: waiting up to 90s for the plugin's first poll…");
    await relay.waitForPolls(1, 90_000);
    const poll = relay.polls[0]!;
    const body = poll.body as { paseo_version?: string; capabilities?: string[] };
    checks.push(["poll carries the Bearer token", poll.auth === `Bearer ${token}`]);
    checks.push(["poll body has paseo_version", typeof body?.paseo_version === "string"]);
    checks.push(["poll body has capabilities", Array.isArray(body?.capabilities) && body.capabilities.includes("list_workspaces")]);
    console.log(`  paseo_version=${body?.paseo_version} capabilities=${body?.capabilities?.join(",")}`);

    const expiredId = relay.enqueue({ tool: "list_workspaces", expires_at: new Date(Date.now() - 5000).toISOString() });
    const ids = {
      workspaces: relay.enqueue({ tool: "list_workspaces" }),
      agents: relay.enqueue({ tool: "list_agents" }),
      profiles: relay.enqueue({ tool: "list_profiles" }),
      forbidden: relay.enqueue({ tool: "kill_agent", args: { agent_id: "x" } }),
    };
    await relay.waitForResults(4, 60_000);
    await new Promise((r) => setTimeout(r, 1000));
    const byId = new Map(relay.results.map((r) => [r.id as string, r as any]));
    const machine = byId.get(ids.workspaces)?.data?.machine_id;
    for (const key of ["workspaces", "agents", "profiles"] as const) {
      const r = byId.get(ids[key]);
      const list = r?.data?.[key] as Array<{ machine_id: string }> | undefined;
      checks.push([`list_${key} ok with machine_id on result and items`, r?.ok === true && !!r.data.machine_id && (list ?? []).every((i) => i.machine_id === r.data.machine_id)]);
      console.log(`  list_${key}: ${list?.length ?? "?"} items`);
    }
    checks.push(["kill_agent rejected as tool_not_allowed", String(byId.get(ids.forbidden)?.error ?? "").startsWith("tool_not_allowed")]);
    checks.push(["expired command skipped (no result)", !byId.has(expiredId)]);
    checks.push(["every result matched the relay's strict schema", relay.rejectedResults === 0]);
    console.log(`\nmachine_id reported: ${machine}`);
    for (const [name, pass] of checks) console.log(`${pass ? "PASS" : "FAIL"}  ${name}`);
    await relay.stop();
    process.exit(checks.every(([, pass]) => pass) ? 0 : 1);
  }
}

void main();
