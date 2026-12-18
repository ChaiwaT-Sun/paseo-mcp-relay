import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";

/**
 * A local stand-in for a relay, implementing the same contract:
 *   POST /plugin/poll   (Bearer) {machine_id, paseo_version, capabilities} -> 200 {command} | 204 after holdMs
 *   POST /plugin/result (Bearer) {id, machine_id, ok, data | error}  -> 204 | 409 machine mismatch | 413 too large
 *   GET  /plugin/health (Bearer) -> {ok, machine, owner, server_time};  GET /healthz -> {ok}
 *   POST /plugin/enroll (no auth) {pairing_code, machine_id?} -> {machine_id, owner, token} | 401 | 409 | 429
 * Plus local-only admin endpoints for driving it:
 *   POST /admin/enqueue {tool, args?, ttl_ms?, id?, expires_at?} -> {id}
 *   GET  /admin/results                                            -> [results]
 *   GET  /admin/polls                                              -> [poll bodies]
 */
export interface MockCommand {
  id: string;
  tool: string;
  args: Record<string, unknown>;
  expires_at: string | number;
}

export interface MockRelayOptions {
  token: string;
  /** Machine name bound to the token. A poll or result naming another machine gets 403. */
  machineId?: string;
  /** Pairing codes /plugin/enroll accepts once each: normalized code -> machine name. */
  pairingCodes?: Record<string, string>;
  /** Answer the next N enroll calls with this status (for retry tests). */
  failNextEnrolls?: { count: number; status: number };
  /** Results larger than this get 413 (the real relay: 256 KiB). */
  maxResultBytes?: number;
  holdMs?: number;
  port?: number;
  /** Respond to the next N polls with this HTTP status (for backoff tests). */
  failNextPolls?: { count: number; status: number };
}

export class MockRelay {
  readonly polls: Array<{ at: number; auth: string | undefined; body: unknown }> = [];
  readonly results: Array<Record<string, unknown>> = [];
  private readonly queue: MockCommand[] = [];
  private readonly waiters = new Set<() => void>();
  private resultWaiters: Array<{ count: number; resolve: () => void }> = [];
  private server: Server | null = null;
  private seq = 0;
  failNextPolls: { count: number; status: number } | undefined;
  rejectedResults = 0;
  healthChecks = 0;
  /** Names owned by someone else, for unbound-code tests. */
  readonly takenNames = new Set<string>();
  readonly enrolls: Array<{ auth: string | undefined; body: unknown }> = [];

  constructor(private readonly options: MockRelayOptions) {
    this.failNextPolls = options.failNextPolls;
  }

  get url(): string {
    const address = this.server?.address() as AddressInfo | null;
    if (!address) throw new Error("mock relay not started");
    return `http://127.0.0.1:${address.port}`;
  }

  async start(): Promise<this> {
    this.server = createServer((req, res) => {
      void this.route(req, res).catch(() => {
        if (!res.headersSent) res.writeHead(500).end();
      });
    });
    await new Promise<void>((resolve) => this.server!.listen(this.options.port ?? 0, "127.0.0.1", resolve));
    return this;
  }

  async stop(): Promise<void> {
    for (const wake of this.waiters) wake();
    this.server?.closeAllConnections();
    await new Promise<void>((resolve) => (this.server ? this.server.close(() => resolve()) : resolve()));
    this.server = null;
  }

  enqueue(command: { tool: string; args?: Record<string, unknown>; ttlMs?: number; id?: string; expires_at?: string | number }): string {
    const id = command.id ?? `cmd-${++this.seq}`;
    this.queue.push({
      id,
      tool: command.tool,
      args: command.args ?? {},
      expires_at: command.expires_at ?? new Date(Date.now() + (command.ttlMs ?? 60_000)).toISOString(),
    });
    for (const wake of this.waiters) wake();
    return id;
  }

  /** Resolves once at least `count` results have arrived in total. */
  waitForResults(count: number, timeoutMs = 10_000): Promise<void> {
    if (this.results.length >= count) return Promise.resolve();
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`timed out waiting for ${count} results (have ${this.results.length})`)), timeoutMs);
      this.resultWaiters.push({
        count,
        resolve: () => {
          clearTimeout(timer);
          resolve();
        },
      });
    });
  }

  waitForPolls(count: number, timeoutMs = 10_000): Promise<void> {
    const started = Date.now();
    return new Promise((resolve, reject) => {
      const check = () => {
        if (this.polls.length >= count) return resolve();
        if (Date.now() - started > timeoutMs) return reject(new Error(`timed out waiting for ${count} polls (have ${this.polls.length})`));
        setTimeout(check, 10);
      };
      check();
    });
  }

  private machineMatches(body: unknown): boolean {
    if (!this.options.machineId) return true;
    return (body as { machine_id?: unknown } | undefined)?.machine_id === this.options.machineId;
  }

  private authorized(req: IncomingMessage): boolean {
    return req.headers.authorization === `Bearer ${this.options.token}`;
  }

  private async route(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? "/", "http://localhost");
    const body = req.method === "POST" ? await readJson(req) : undefined;

    if (url.pathname === "/healthz" && req.method === "GET") return json(res, 200, { ok: true });
    if (url.pathname === "/plugin/enroll" && req.method === "POST") {
      this.enrolls.push({ auth: req.headers.authorization, body });
      const fail = this.options.failNextEnrolls;
      if (fail && fail.count > 0) {
        fail.count -= 1;
        res.setHeader("retry-after", "0");
        return json(res, fail.status, { error: "too_many_attempts" });
      }
      const input = body as { pairing_code?: string; machine_id?: string };
      const code = String(input?.pairing_code ?? "").replace(/[\s-]/g, "").toUpperCase();
      const machine = this.options.pairingCodes?.[code];
      if (!machine) return json(res, 401, { error: "invalid_pairing_code" });
      // "*" = a code not bound to a name: the relay takes the proposed name if free, else "<owner>-<n>".
      let assigned = machine;
      if (machine === "*") assigned = input.machine_id && !this.takenNames.has(input.machine_id) ? input.machine_id : "alice-1";
      else if (input.machine_id && input.machine_id !== machine) return json(res, 409, { error: "machine_mismatch", machine });
      delete this.options.pairingCodes![code];
      this.options.machineId = assigned;
      return json(res, 200, { machine_id: assigned, owner: "alice", token: this.options.token, relay_url: this.url });
    }
    if (url.pathname === "/plugin/health" && req.method === "GET") {
      this.healthChecks += 1;
      if (!this.authorized(req)) return json(res, 401, { error: "unauthorized" });
      return json(res, 200, { ok: true, machine: this.options.machineId ?? "office", owner: "alice", server_time: new Date().toISOString() });
    }

    if (url.pathname === "/plugin/poll" && req.method === "POST") {
      this.polls.push({ at: Date.now(), auth: req.headers.authorization, body });
      if (!this.authorized(req)) return void res.writeHead(401).end();
      if (!this.machineMatches(body)) return void res.writeHead(403).end();
      if (this.failNextPolls && this.failNextPolls.count > 0) {
        this.failNextPolls.count -= 1;
        return void res.writeHead(this.failNextPolls.status).end();
      }
      const command = await this.nextCommand(res);
      if (!command) return void res.writeHead(204).end();
      return json(res, 200, { command });
    }

    if (url.pathname === "/plugin/result" && req.method === "POST") {
      if (!this.authorized(req)) return void res.writeHead(401).end();
      // Same strict shape the real relay enforces (src/app.ts): extra keys or a non-string error -> 400.
      if (JSON.stringify(body).length > (this.options.maxResultBytes ?? 256 * 1024)) return void res.writeHead(413).end();
      if (!this.machineMatches(body)) return void res.writeHead(409).end();
      if (!validResult(body)) {
        this.rejectedResults += 1;
        return void res.writeHead(400).end();
      }
      this.results.push(body as Record<string, unknown>);
      this.resultWaiters = this.resultWaiters.filter((w) => {
        if (this.results.length >= w.count) {
          w.resolve();
          return false;
        }
        return true;
      });
      return void res.writeHead(204).end();
    }

    if (url.pathname === "/admin/enqueue" && req.method === "POST") {
      const input = body as { tool: string; args?: Record<string, unknown>; ttl_ms?: number; id?: string; expires_at?: string | number };
      const id = this.enqueue({ tool: input.tool, args: input.args, ttlMs: input.ttl_ms, id: input.id, expires_at: input.expires_at });
      return json(res, 200, { id });
    }
    if (url.pathname === "/admin/results" && req.method === "GET") return json(res, 200, this.results);
    if (url.pathname === "/admin/polls" && req.method === "GET") {
      // Never echo the Authorization header back.
      return json(res, 200, this.polls.map((p) => ({ at: p.at, authorized: p.auth === `Bearer ${this.options.token}`, body: p.body })));
    }
    res.writeHead(404).end();
  }

  private nextCommand(res: ServerResponse): Promise<MockCommand | null> {
    const ready = this.queue.shift();
    if (ready) return Promise.resolve(ready);
    return new Promise((resolve) => {
      const finish = () => {
        clearTimeout(timer);
        this.waiters.delete(wake);
        res.off("close", onClose);
      };
      const wake = () => {
        finish();
        resolve(this.queue.shift() ?? null);
      };
      const onClose = () => {
        finish();
        resolve(null);
      };
      const timer = setTimeout(wake, this.options.holdMs ?? 25_000);
      this.waiters.add(wake);
      // Response "close" fires if the plugin aborts its poll (e.g. on reload).
      res.on("close", onClose);
    });
  }
}

function validResult(body: unknown): boolean {
  if (!body || typeof body !== "object") return false;
  const b = body as Record<string, unknown>;
  const keys = Object.keys(b).sort().join(",");
  if (typeof b.id !== "string" || !b.id) return false;
  if (typeof b.machine_id !== "string" || !b.machine_id) return false;
  if (b.ok === true) return keys === "data,id,machine_id,ok" && b.data !== undefined;
  if (b.ok === false) return keys === "error,id,machine_id,ok" && typeof b.error === "string" && b.error.length <= 100_000;
  return false;
}

async function readJson(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk as Buffer);
  const text = Buffer.concat(chunks).toString("utf8");
  if (!text) return undefined;
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

function json(res: ServerResponse, status: number, value: unknown): void {
  res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(value));
}
