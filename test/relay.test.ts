import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { loadConfig, saveEnrollment } from "../server/config";
import { RelayController } from "../server/controller";
import { proposedMachineName, resolveCredentials } from "../server/pairing";
import { RelayClient } from "../server/relay-client";
import { backoffDelay, fitResult, MAX_BACKOFF_MS, MAX_RESULT_BYTES, RelayLoop, type LoopBackend } from "../server/relay-loop";
import { StatusStore } from "../server/status-store";
import { ALLOWED_TOOLS } from "../server/tools";
import { MockRelay } from "./mock-relay";

const TOKEN = "test-token-0123456789abcdef";
const SECRET_PROMPT = "SECRET-PROMPT-do-not-log";
const SECRET_OUTPUT = "SECRET-AGENT-OUTPUT-do-not-log";

/** A fake Paseo SDK covering what the tools call. Records every call. */
function fakeBackend() {
  const calls: string[] = [];
  let profiles: Array<Record<string, unknown>> = [
    { id: "fast", name: "Fast", provider: "claude", model: "claude-haiku-5-5" },
  ];
  const agent = {
    id: "agent-1",
    provider: "claude",
    model: "claude-opus-5-5",
    cwd: "/repo",
    workspaceId: "ws-1",
    status: "idle",
    activeTurn: null,
    pendingPermissions: [],
    title: "Fix tests",
    createdAt: "2026-12-01T00:00:00Z",
    updatedAt: "2026-12-01T00:00:00Z",
    archivedAt: null,
  };
  const agentHandle = (id: string) => ({
    id,
    current: () => (id === "agent-1" ? agent : null),
    refresh: async () => (id === "agent-1" ? { agent, project: null } : null),
    send: async (_text: string, options: unknown) => {
      calls.push(`send:${id}:${JSON.stringify(options)}`);
    },
    timeline: {
      refetch: async () => ({
        entries: [
          { item: { type: "user_message", text: SECRET_PROMPT }, timestamp: "t1", turnId: "turn-1" },
          { item: { type: "assistant_message", text: SECRET_OUTPUT }, timestamp: "t2", turnId: "turn-1" },
          { item: { type: "tool_call", name: "Bash", status: "completed" }, timestamp: "t3", turnId: "turn-1" },
        ],
        hasOlder: false,
        error: null,
      }),
    },
  });
  const paseo = {
    workspaces: {
      list: async () => {
        calls.push("workspaces.list");
        return {
          entries: [{ id: "ws-1", name: "api", title: null, workspaceDirectory: "/repo", status: "idle", projectDisplayName: "api" }],
          pageInfo: { hasMore: false, nextCursor: null },
        };
      },
      ref: (ws: { id: string }) => ({
        agents: {
          create: async (options: { config: { provider: string }; prompt: string }) => {
            calls.push(`agents.create:${ws.id}:${options.config.provider}`);
            return { id: "agent-2", current: () => ({ ...agent, id: "agent-2", status: "running" }) };
          },
        },
      }),
    },
    agents: {
      list: async (options: unknown) => {
        calls.push(`agents.list:${JSON.stringify(options)}`);
        return { entries: [{ agent, project: null }], pageInfo: { hasMore: false, nextCursor: null } };
      },
      ref: agentHandle,
    },
    providers: {
      listModels: async () => ({ models: [{ id: "claude-opus-5-5", isDefault: true }] }),
    },
    config: {
      get: async () => ({ requestId: "r", config: { agentProfiles: profiles } }),
      patch: async (patch: { agentProfiles: Array<Record<string, unknown>> }) => {
        calls.push(`config.patch:${patch.agentProfiles.length}`);
        profiles = patch.agentProfiles;
        return { requestId: "r", config: { agentProfiles: profiles } };
      },
    },
  };
  const backend: LoopBackend = {
    paseo: paseo as never,
    daemonVersion: "0.21.1",
    ensureConnected: async () => {},
    cancelAgent: async (id: string) => {
      calls.push(`cancel:${id}`);
    },
  };
  return { backend, calls, getProfiles: () => profiles };
}

describe("relay loop against a local mock relay", () => {
  let relay: MockRelay;
  let loop: RelayLoop;
  let logs: string[];
  let status: StatusStore;
  let fake: ReturnType<typeof fakeBackend>;

  async function startLoop(options: { backoff?: (n: number) => number } = {}) {
    loop = new RelayLoop({
      machineId: "office",
      relay: new RelayClient({ relayUrl: relay.url, token: TOKEN }),
      backend: fake.backend,
      status,
      log: (line) => logs.push(line),
      ...options,
    });
    loop.start();
  }

  beforeEach(async () => {
    relay = await new MockRelay({ token: TOKEN, machineId: "office", holdMs: 300 }).start();
    logs = [];
    status = new StatusStore();
    fake = fakeBackend();
  });

  afterEach(async () => {
    await loop?.stop();
    await relay.stop();
  });

  it("polls with the Bearer token, paseo_version, and capabilities", async () => {
    await startLoop();
    await relay.waitForPolls(1);
    const poll = relay.polls[0]!;
    assert.equal(poll.auth, `Bearer ${TOKEN}`);
    const { tools: _tools, ...rest } = poll.body as Record<string, unknown>;
    assert.deepEqual(rest, { machine_id: "office", paseo_version: "0.21.1", plugin_version: "0.4.0", capabilities: ALLOWED_TOOLS });
    assert.ok(ALLOWED_TOOLS.includes("create_profile") && ALLOWED_TOOLS.includes("update_profile"));
  });

  it("re-polls immediately after a 204", async () => {
    await startLoop();
    await relay.waitForPolls(3, 5000);
    const gap = relay.polls[2]!.at - relay.polls[1]!.at;
    assert.ok(gap < 300 + 200, `gap between polls was ${gap}ms`);
    assert.equal(status.get().state, "connected");
    assert.ok(status.get().lastPollAt);
  });

  it("runs list_workspaces and includes machine_id in the result and every item", async () => {
    await startLoop();
    const id = relay.enqueue({ tool: "list_workspaces" });
    await relay.waitForResults(1);
    const result = relay.results[0] as { id: string; ok: boolean; data: { machine_id: string; workspaces: Array<{ machine_id: string }> } };
    assert.equal(result.id, id);
    assert.equal(result.ok, true);
    assert.equal(result.data.machine_id, "office");
    assert.equal(result.data.workspaces.length, 1);
    assert.ok(result.data.workspaces.every((w) => w.machine_id === "office"));
    assert.deepEqual(status.get().lastCommand && { tool: status.get().lastCommand!.tool, ok: status.get().lastCommand!.ok }, { tool: "list_workspaces", ok: true });
  });

  it("rejects tools outside the allowlist without touching Paseo", async () => {
    await startLoop();
    for (const tool of ["kill_agent", "create_terminal", "respond_to_permission", "archive_agent", "delete_profile", "__proto__"]) {
      relay.enqueue({ tool });
    }
    await relay.waitForResults(6);
    for (const result of relay.results) {
      assert.equal(result.ok, false);
      assert.match(result.error as string, /^tool_not_allowed: /);
    }
    assert.deepEqual(fake.calls, []);
  });

  it("skips expired commands without running or answering them", async () => {
    await startLoop();
    relay.enqueue({ tool: "cancel_agent", args: { agent_id: "agent-1" }, expires_at: new Date(Date.now() - 1000).toISOString() });
    relay.enqueue({ tool: "cancel_agent", args: { agent_id: "agent-1" }, expires_at: Math.floor(Date.now() / 1000) - 5 });
    const liveId = relay.enqueue({ tool: "list_profiles" });
    await relay.waitForResults(1);
    await new Promise((r) => setTimeout(r, 200));
    assert.equal(relay.results.length, 1);
    assert.equal(relay.results[0]!.id, liveId);
    assert.ok(!fake.calls.some((c) => c.startsWith("cancel:")));
    assert.equal(logs.filter((l) => l.includes("skipped expired")).length, 2);
  });

  it("validates arguments strictly", async () => {
    await startLoop();
    relay.enqueue({ tool: "send_agent_prompt", args: { agent_id: "agent-1" } });
    relay.enqueue({ tool: "list_workspaces", args: { surprise: true } });
    await relay.waitForResults(2);
    assert.ok(relay.results.every((r) => r.ok === false && String(r.error).startsWith("invalid_args: ")));
  });

  it("sends the machine name on every poll and every result, including errors", async () => {
    await startLoop();
    relay.enqueue({ tool: "list_workspaces" });
    relay.enqueue({ tool: "kill_agent" });
    relay.enqueue({ tool: "get_agent_status", args: {} });
    await relay.waitForResults(3);
    assert.equal(relay.rejectedResults, 0);
    assert.ok(relay.results.every((r) => r.machine_id === "office"));
    assert.ok(relay.results.some((r) => r.ok === false));
    assert.ok(relay.polls.every((p) => (p.body as { machine_id?: string }).machine_id === "office"));
  });

  it("refuses to poll when the token belongs to another machine", async () => {
    await relay.stop();
    relay = await new MockRelay({ token: TOKEN, machineId: "personal", holdMs: 300 }).start();
    await startLoop({ backoff: () => 50 });
    await new Promise((r) => setTimeout(r, 300));
    assert.equal(relay.polls.length, 0);
    assert.equal(status.get().state, "unauthorized");
    assert.match(status.get().lastError ?? "", /token belongs to machine "personal"/);
  });

  it("sends a too_large error when the relay answers 413", async () => {
    await relay.stop();
    relay = await new MockRelay({ token: TOKEN, machineId: "office", holdMs: 300, maxResultBytes: 300 }).start();
    await startLoop();
    relay.enqueue({ tool: "list_workspaces" });
    await relay.waitForResults(1);
    assert.equal(relay.results[0]!.ok, false);
    assert.match(String(relay.results[0]!.error), /^too_large: /);
  });

  it("sends tools with JSON schemas and plugin_version on every poll", async () => {
    await startLoop();
    await relay.waitForPolls(1);
    const body = relay.polls[0]!.body as { plugin_version: string; tools: Array<{ name: string; inputSchema: { type: string } }> };
    assert.equal(body.plugin_version, "0.4.0");
    assert.deepEqual(body.tools.map((t) => t.name), ALLOWED_TOOLS);
    assert.ok(body.tools.every((t) => t.inputSchema.type === "object"));
  });

  it("ignores a stray machine arg and every result passes the relay's strict schema", async () => {
    await startLoop();
    relay.enqueue({ tool: "list_workspaces", args: { machine: "office" } });
    relay.enqueue({ tool: "kill_agent" });
    await relay.waitForResults(2);
    assert.equal(relay.results[0]!.ok, true);
    assert.equal(relay.rejectedResults, 0);
  });

  it("runs the agent tools", async () => {
    await startLoop();
    relay.enqueue({ tool: "list_agents", args: { workspace_id: "ws-1" } });
    relay.enqueue({ tool: "get_agent_status", args: { agent_id: "agent-1" } });
    relay.enqueue({ tool: "get_agent_activity", args: { agent_id: "agent-1", limit: 10 } });
    relay.enqueue({ tool: "create_agent", args: { workspace: "api", prompt: SECRET_PROMPT, profile: "Fast" } });
    relay.enqueue({ tool: "create_agent", args: { workspace: "ws-1", prompt: SECRET_PROMPT } });
    relay.enqueue({ tool: "send_agent_prompt", args: { agent_id: "agent-1", prompt: SECRET_PROMPT } });
    relay.enqueue({ tool: "cancel_agent", args: { agent_id: "agent-1" } });
    relay.enqueue({ tool: "get_agent_status", args: { agent_id: "nope" } });
    await relay.waitForResults(8);
    const byTool = (n: number) => relay.results[n] as { ok: boolean; data: Record<string, any>; error?: { code: string } };
    // Commands run concurrently, so match results by id order of enqueue.
    const results = Object.fromEntries(relay.results.map((r) => [r.id as string, r])) as Record<string, any>;
    assert.equal(results["cmd-1"].data.agents[0].machine_id, "office");
    assert.equal(results["cmd-2"].data.agent.status, "idle");
    const activity = results["cmd-3"].data.items;
    assert.ok(activity.every((i: { machine_id: string }) => i.machine_id === "office"));
    assert.equal(activity[2].tool, "Bash");
    assert.equal(results["cmd-4"].ok, true);
    assert.equal(results["cmd-5"].ok, true);
    assert.ok(fake.calls.includes("agents.create:ws-1:claude/claude-haiku-5-5"), "profile model used");
    assert.ok(fake.calls.includes("agents.create:ws-1:claude/claude-opus-5-5"), "default model used");
    assert.ok(fake.calls.includes('send:agent-1:{"activeTurnBehavior":"queue"}'));
    assert.ok(fake.calls.includes("cancel:agent-1"));
    assert.match(results["cmd-8"].error, /^agent_not_found: /);
    void byTool;
  });

  it("creates and updates profiles through config.patch", async () => {
    await startLoop();
    relay.enqueue({ tool: "create_profile", args: { profile: { name: "Deep Review", provider: "claude", model: "claude-opus-5-5", systemPrompt: "Review carefully." } } });
    await relay.waitForResults(1);
    relay.enqueue({ tool: "update_profile", args: { profile_id: "deep-review", patch: { notes: "for PRs", system_prompt: null } } });
    relay.enqueue({ tool: "create_profile", args: { profile: { id: "fast", name: "Dup", provider: "claude" } } });
    relay.enqueue({ tool: "update_profile", args: { profile_id: "fast", patch: {} } });
    await relay.waitForResults(4);
    const byId = Object.fromEntries((relay.results as any[]).map((r) => [r.id, r]));
    const [created, updated, dup, empty] = ["cmd-1", "cmd-2", "cmd-3", "cmd-4"].map((id) => byId[id]);
    assert.equal(created.ok, true);
    assert.equal(created.data.profile.id, "deep-review");
    assert.equal(created.data.profile.machine_id, "office");
    assert.equal(updated.ok, true, JSON.stringify(updated));
    assert.equal(updated.data.profile.notes, "for PRs");
    assert.equal(updated.data.profile.system_prompt, null);
    assert.equal(created.data.profile.system_prompt, "Review carefully.", "camelCase alias accepted");
    assert.match(dup.error, /^profile_exists: /);
    assert.match(empty.error, /^invalid_args: /);
    assert.equal(fake.getProfiles().length, 2, "existing profile kept, one added");
  });

  it("backs off exponentially on errors and recovers", async () => {
    relay.failNextPolls = { count: 3, status: 503 };
    const delays: number[] = [];
    await startLoop({
      backoff: (n) => {
        delays.push(n);
        return 20;
      },
    });
    await relay.waitForPolls(5);
    assert.deepEqual(delays, [1, 2, 3]);
    await relay.waitForPolls(6);
    assert.equal(status.get().state, "connected");
  });

  it("stops with re-pair needed on 401 instead of retrying forever", async () => {
    loop = new RelayLoop({
      machineId: "office",
      relay: new RelayClient({ relayUrl: relay.url, token: "wrong-token-0123456789" }),
      backend: fake.backend,
      status,
      log: (line) => logs.push(line),
      backoff: () => 20,
    });
    loop.start();
    while (status.get().state !== "unauthorized") await new Promise((r) => setTimeout(r, 10));
    await new Promise((r) => setTimeout(r, 200));
    assert.equal(relay.healthChecks, 1, "no retries after a rejected token");
    assert.equal(relay.polls.length, 0, "never polls with a rejected token");
    assert.match(status.get().lastError ?? "", /pairing code/);
    assert.equal(status.get().nextRetryAt, null);
  });

  it("stops when a verified token is revoked mid-session (poll gets 401)", async () => {
    await startLoop({ backoff: () => 20 });
    await relay.waitForPolls(1);
    relay.failNextPolls = { count: 100, status: 401 };
    while (status.get().state !== "unauthorized") await new Promise((r) => setTimeout(r, 10));
    const polls = relay.polls.length;
    await new Promise((r) => setTimeout(r, 200));
    assert.equal(relay.polls.length, polls, "no more polls after 401");
    assert.equal(status.get().owner, "alice");
  });

  it("stops promptly while a poll is held", async () => {
    relay = await (async () => {
      await relay.stop();
      return new MockRelay({ token: TOKEN, holdMs: 25_000 }).start();
    })();
    await startLoop();
    await relay.waitForPolls(1);
    const started = Date.now();
    await loop.stop();
    assert.ok(Date.now() - started < 1000, `stop took ${Date.now() - started}ms`);
    assert.equal(status.get().state, "stopped");
  });

  it("never logs the token, prompts, or agent output", async () => {
    relay.failNextPolls = { count: 1, status: 500 };
    await startLoop({ backoff: () => 20 });
    relay.enqueue({ tool: "send_agent_prompt", args: { agent_id: "agent-1", prompt: SECRET_PROMPT } });
    relay.enqueue({ tool: "get_agent_activity", args: { agent_id: "agent-1" } });
    relay.enqueue({ tool: "create_agent", args: { workspace: "missing", prompt: SECRET_PROMPT } });
    await relay.waitForResults(3);
    const all = logs.join("\n") + JSON.stringify(status.get());
    for (const secret of [TOKEN, SECRET_PROMPT, SECRET_OUTPUT]) assert.ok(!all.includes(secret), `leaked ${secret}`);
  });
});

describe("fitResult", () => {
  it("trims the largest list under 256 KiB, keeping the newest activity", () => {
    const items = Array.from({ length: 200 }, (_, n) => ({ n, text: "x".repeat(4000) }));
    const fitted = fitResult({ machine_id: "office", items }) as { items: Array<{ n: number }>; truncated: boolean; omitted_items: number };
    assert.ok(Buffer.byteLength(JSON.stringify(fitted)) <= MAX_RESULT_BYTES);
    assert.equal(fitted.truncated, true);
    assert.equal(fitted.items.at(-1)!.n, 199);
    assert.equal(fitted.items.length + fitted.omitted_items, 200);
    const small = { machine_id: "office", items: [1, 2] };
    assert.equal(fitResult(small), small);
  });
});

describe("backoffDelay", () => {
  it("grows exponentially and caps at 60s", () => {
    assert.ok(backoffDelay(1) <= 1200 && backoffDelay(1) >= 800);
    assert.ok(backoffDelay(3) >= 3200 && backoffDelay(3) <= 4800);
    for (let n = 7; n < 30; n++) assert.ok(backoffDelay(n) <= MAX_BACKOFF_MS);
    assert.ok(backoffDelay(30) >= MAX_BACKOFF_MS * 0.8);
  });
});

describe("pairing with a one-time code", () => {
  let relay: MockRelay;
  let dir: string;
  let path: string;
  let status: StatusStore;
  const logs: string[] = [];

  async function writeConfig(config: Record<string, unknown>) {
    await writeFile(path, JSON.stringify(config), { mode: 0o600 });
    const result = await loadConfig(path);
    assert.ok(result.ok, result.ok ? "" : result.error);
    return result.config;
  }

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "relay-pairing-"));
    path = join(dir, "config.json");
    status = new StatusStore();
  });

  afterEach(async () => {
    await relay?.stop();
    await rm(dir, { recursive: true, force: true });
  });

  it("enrolls, saves token and machine_id with mode 600, and removes pairing_code", async () => {
    relay = await new MockRelay({ token: TOKEN, pairingCodes: { ABCDEFGH: "alice-laptop" } }).start();
    const config = await writeConfig({ relay_url: relay.url, pairing_code: "abcd-efgh", daemon_url: "127.0.0.1:7000" });
    const client = new RelayClient({ relayUrl: config.relay_url, token: "" });
    const creds = await resolveCredentials({ config, configPath: path, relay: client, status, log: (l) => logs.push(l), signal: new AbortController().signal });
    assert.deepEqual(creds, { machineId: "alice-laptop", token: TOKEN });
    assert.equal(relay.enrolls[0]!.auth, undefined, "enroll sends no Authorization header");
    assert.equal((relay.enrolls[0]!.body as { pairing_code: string }).pairing_code, "ABCDEFGH");
    const saved = JSON.parse(await readFile(path, "utf8"));
    assert.deepEqual(saved, { relay_url: relay.url, daemon_url: "127.0.0.1:7000", machine_id: "alice-laptop", token: TOKEN });
    assert.equal((await stat(path)).mode & 0o777, 0o600);
    assert.equal(status.get().owner, "alice");
    assert.ok(!logs.join("\n").includes(TOKEN), "token never logged");
  });

  it("proposes a name for unbound codes and saves the name the relay assigns", async () => {
    relay = await new MockRelay({ token: TOKEN, pairingCodes: { ABCDEFGH: "*", JKMNPQRS: "*" } }).start();
    let config = await writeConfig({ pairing_code: "ABCD-EFGH", relay_url: relay.url });
    const run = (c: typeof config) =>
      resolveCredentials({ config: c, configPath: path, relay: new RelayClient({ relayUrl: relay.url, token: "" }), status, log: () => {}, signal: new AbortController().signal, proposedName: "bobs-mac" });
    assert.equal((await run(config))?.machineId, "bobs-mac");
    assert.equal((relay.enrolls[0]!.body as { machine_id: string }).machine_id, "bobs-mac");
    relay.takenNames.add("bobs-mac");
    config = await writeConfig({ pairing_code: "JKMN-PQRS", relay_url: relay.url });
    assert.equal((await run(config))?.machineId, "alice-1", "takes the relay's name, not the proposed one");
    assert.equal(JSON.parse(await readFile(path, "utf8")).machine_id, "alice-1");
  });

  it("drops a proposed name when the code is bound to another name", async () => {
    relay = await new MockRelay({ token: TOKEN, pairingCodes: { ABCDEFGH: "alice-laptop" } }).start();
    const config = await writeConfig({ pairing_code: "ABCDEFGH", relay_url: relay.url });
    const creds = await resolveCredentials({ config, configPath: path, relay: new RelayClient({ relayUrl: relay.url, token: "" }), status, log: () => {}, signal: new AbortController().signal, proposedName: "bobs-mac" });
    assert.equal(creds?.machineId, "alice-laptop");
    assert.equal(relay.enrolls.length, 2);
    assert.equal((relay.enrolls[1]!.body as { machine_id?: string }).machine_id, undefined);
  });

  it("stops on machine_mismatch when machine_id was set in the config", async () => {
    relay = await new MockRelay({ token: TOKEN, pairingCodes: { ABCDEFGH: "alice-laptop" } }).start();
    const config = await writeConfig({ pairing_code: "ABCDEFGH", machine_id: "bobs-mac", relay_url: relay.url });
    const creds = await resolveCredentials({ config, configPath: path, relay: new RelayClient({ relayUrl: relay.url, token: "" }), status, log: () => {}, signal: new AbortController().signal });
    assert.equal(creds, null);
    assert.equal(relay.enrolls.length, 1);
  });

  it("slugs the hostname into a proposed name", () => {
    assert.equal(proposedMachineName("Alice's MacBook Pro.local"), "alice-s-macbook-pro");
    assert.equal(proposedMachineName("office-pc"), "office-pc");
    assert.equal(proposedMachineName("..."), undefined);
  });

  it("stops without retrying on an invalid code", async () => {
    relay = await new MockRelay({ token: TOKEN, pairingCodes: {} }).start();
    const config = await writeConfig({ relay_url: relay.url, pairing_code: "ZZZZ-ZZZZ" });
    const creds = await resolveCredentials({ config, configPath: path, relay: new RelayClient({ relayUrl: relay.url, token: "" }), status, log: () => {}, signal: new AbortController().signal, backoff: () => 10 });
    assert.equal(creds, null);
    assert.equal(relay.enrolls.length, 1);
    assert.equal(status.get().state, "not_configured");
    assert.match(status.get().lastError ?? "", /invalid, expired or already used/);
    assert.ok(JSON.parse(await readFile(path, "utf8")).pairing_code, "config left as is");
  });

  it("retries on 429 and then enrolls", async () => {
    relay = await new MockRelay({ token: TOKEN, pairingCodes: { ABCDEFGH: "*" }, failNextEnrolls: { count: 2, status: 429 } }).start();
    const config = await writeConfig({ relay_url: relay.url, pairing_code: "ABCDEFGH" });
    const creds = await resolveCredentials({ config, configPath: path, relay: new RelayClient({ relayUrl: relay.url, token: "" }), status, log: () => {}, signal: new AbortController().signal, backoff: () => 10 });
    assert.ok(creds?.machineId);
    assert.equal(relay.enrolls.length, 3);
  });

  it("ignores pairing_code when a token is already configured", async () => {
    relay = await new MockRelay({ token: TOKEN }).start();
    const config = await writeConfig({ relay_url: relay.url, machine_id: "personal", token: TOKEN, pairing_code: "ABCDEFGH" });
    const creds = await resolveCredentials({ config, configPath: path, relay: new RelayClient({ relayUrl: relay.url, token: TOKEN }), status, log: () => {}, signal: new AbortController().signal });
    assert.deepEqual(creds, { machineId: "personal", token: TOKEN });
    assert.equal(relay.enrolls.length, 0);
  });

  it("defaults relay_url and rejects a config with neither token nor pairing_code", async () => {
    await writeFile(path, JSON.stringify({ pairing_code: "ABCDEFGH" }));
    const ok = await loadConfig(path);
    assert.ok(ok.ok && ok.config.relay_url === "https://paseo.tomatolab.tech");
    await writeFile(path, JSON.stringify({ machine_id: "x" }));
    const bad = await loadConfig(path);
    assert.ok(!bad.ok && /pairing_code/.test(bad.error));
    relay = await new MockRelay({ token: TOKEN }).start();
  });
});

describe("pairing from the panel (controller)", () => {
  let relay: MockRelay;
  let dir: string;
  let path: string;
  let status: StatusStore;
  let controller: RelayController;
  let logs: string[];

  function makeController() {
    const fake = fakeBackend();
    controller = new RelayController({
      status,
      log: (l) => logs.push(l),
      configPath: path,
      proposedName: "bobs-mac",
      backoff: () => 20,
      createBackend: () => ({ ...fake.backend, close: async () => {} }),
    });
    return controller;
  }

  const until = async (check: () => boolean, ms = 3000) => {
    const end = Date.now() + ms;
    while (!check()) {
      if (Date.now() > end) throw new Error("timed out");
      await new Promise((r) => setTimeout(r, 10));
    }
  };

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "relay-panel-"));
    path = join(dir, "nested", "config.json");
    status = new StatusStore();
    logs = [];
  });

  afterEach(async () => {
    await controller?.stop();
    await relay?.stop();
    await rm(dir, { recursive: true, force: true });
  });

  it("starts unpaired without a config, then pairs from the panel and polls without a reload", async () => {
    relay = await new MockRelay({ token: TOKEN, holdMs: 200, pairingCodes: { ABCDEFGH: "*" } }).start();
    makeController();
    await controller.start();
    assert.equal(status.get().state, "not_configured");
    assert.match(status.get().lastError ?? "", /enter a pairing code/);

    // The panel uses the default relay_url; point this test at the mock instead.
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, JSON.stringify({ relay_url: relay.url }));
    const result = await controller.pair("abcd-efgh");
    assert.deepEqual(result, { ok: true, error: null, machineId: "bobs-mac" });
    const saved = JSON.parse(await readFile(path, "utf8"));
    assert.deepEqual(saved, { relay_url: relay.url, machine_id: "bobs-mac", token: TOKEN });
    assert.equal((await stat(path)).mode & 0o777, 0o600);
    await relay.waitForPolls(1);
    await until(() => status.get().state === "connected");
    assert.equal((relay.polls[0]!.body as { machine_id: string }).machine_id, "bobs-mac");
    assert.ok(!logs.join("\n").includes(TOKEN), "token never logged");
  });

  it("rejects a malformed code without calling the relay", async () => {
    relay = await new MockRelay({ token: TOKEN, pairingCodes: { ABCDEFGH: "*" } }).start();
    makeController();
    const bad = await controller.pair("short");
    assert.equal(bad.ok, false);
    assert.match(bad.error ?? "", /8 letters or digits/);
    assert.equal(relay.enrolls.length, 0, "invalid format never reaches the relay");
  });

  it("creates the config folder (700) and file (600) when none exists", async () => {
    await saveEnrollment(path, { token: TOKEN, machine_id: "bobs-mac" });
    assert.equal((await stat(dirname(path))).mode & 0o777, 0o700);
    assert.equal((await stat(path)).mode & 0o777, 0o600);
    assert.deepEqual(JSON.parse(await readFile(path, "utf8")), { machine_id: "bobs-mac", token: TOKEN });
    relay = await new MockRelay({ token: TOKEN }).start();
  });

  it("shows a bad-code error and keeps a working machine connected", async () => {
    relay = await new MockRelay({ token: TOKEN, machineId: "personal", holdMs: 200, pairingCodes: {} }).start();
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, JSON.stringify({ relay_url: relay.url, machine_id: "personal", token: TOKEN }), { mode: 0o600 });
    makeController();
    await controller.start();
    await until(() => status.get().state === "connected");

    const bad = await controller.pair("ZZZZ-ZZZZ");
    assert.equal(bad.ok, false);
    assert.match(bad.error ?? "", /invalid, expired or already used/);
    assert.equal(status.get().state, "connected", "a bad code does not disconnect");
    assert.equal(JSON.parse(await readFile(path, "utf8")).token, TOKEN, "config untouched");

    relay.enqueue({ tool: "list_workspaces" });
    await relay.waitForResults(1);
  });

  it("re-pairs after the token is rejected and resumes polling", async () => {
    relay = await new MockRelay({ token: TOKEN, machineId: "personal", holdMs: 200, pairingCodes: { JKMNPQRS: "personal" } }).start();
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, JSON.stringify({ relay_url: relay.url, machine_id: "personal", token: "revoked-token-0123456789" }), { mode: 0o600 });
    makeController();
    await controller.start();
    await until(() => status.get().state === "unauthorized");

    const result = await controller.pair("JKMN PQRS");
    assert.equal(result.ok, true);
    assert.equal(result.machineId, "personal");
    await until(() => status.get().state === "connected");
    assert.equal(JSON.parse(await readFile(path, "utf8")).token, TOKEN);
    relay.enqueue({ tool: "list_workspaces" });
    await relay.waitForResults(1);
    assert.equal(relay.results[0]!.machine_id, "personal");
  });

  it("still pairs from a pairing_code in the config file (fallback)", async () => {
    relay = await new MockRelay({ token: TOKEN, holdMs: 200, pairingCodes: { ABCDEFGH: "*" } }).start();
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, JSON.stringify({ relay_url: relay.url, pairing_code: "ABCD-EFGH" }), { mode: 0o600 });
    makeController();
    await controller.start();
    await until(() => status.get().state === "connected");
    assert.equal(JSON.parse(await readFile(path, "utf8")).machine_id, "bobs-mac");
    assert.equal(JSON.parse(await readFile(path, "utf8")).pairing_code, undefined);
  });
});
