import { z } from "zod";

/** Relay holds a poll for up to 25 s; give it margin before we treat it as a hang. */
export const POLL_TIMEOUT_MS = 35_000;
export const RESULT_TIMEOUT_MS = 15_000;
export const HEALTH_TIMEOUT_MS = 10_000;

export interface PollBody {
  machine_id: string;
  paseo_version: string;
  plugin_version: string;
  capabilities: string[];
  tools?: Array<{ name: string; description: string; inputSchema: Record<string, unknown> }>;
}

/** GET /plugin/health: the machine name the relay has bound to this token. */
export interface RelayHealth {
  machine: string;
  owner: string | null;
  serverTime: string | null;
}

export interface EnrollBody {
  pairing_code: string;
  machine_id?: string;
  paseo_version?: string;
  plugin_version?: string;
}

export interface Enrollment {
  machine_id: string;
  owner: string | null;
  token: string;
}

/** A pairing attempt the relay refused for good (bad/used code, name taken, name mismatch). */
export class EnrollRejectedError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
  ) {
    super(
      code === "invalid_pairing_code"
        ? "pairing code is invalid, expired or already used; create a new one on the relay"
        : code === "machine_name_taken"
          ? "machine name is already taken on the relay"
          : code === "machine_mismatch"
            ? "config machine_id differs from the machine this pairing code is for"
            : `relay refused pairing (HTTP ${status})`,
    );
    this.name = "EnrollRejectedError";
  }
}

export const commandSchema = z.object({
  id: z.string().min(1),
  tool: z.string().min(1),
  args: z.record(z.string(), z.unknown()).nullish(),
  expires_at: z.union([z.string(), z.number()]),
});

export type RelayCommand = z.infer<typeof commandSchema>;

/** Every result carries this machine's name, success or failure. */
export type RelayResultBody =
  | { id: string; machine_id: string; ok: true; data: unknown }
  | { id: string; machine_id: string; ok: false; error: string };

export type PollOutcome =
  | { kind: "command"; command: RelayCommand }
  | { kind: "empty" }
  | { kind: "invalid"; id: string | null; reason: string };

/** HTTP failure with a status code; message never contains the token or response body. */
export class RelayHttpError extends Error {
  constructor(
    readonly status: number,
    readonly endpoint: string,
    /** From a 429's Retry-After header. */
    readonly retryAfterMs: number | null = null,
  ) {
    super(`relay ${endpoint} returned HTTP ${status}`);
  }
  get unauthorized(): boolean {
    return this.status === 401 || this.status === 403;
  }
}

export interface RelayClientOptions {
  relayUrl: string;
  token: string;
  fetchImpl?: typeof fetch;
}

export class RelayClient {
  private readonly base: string;
  private token: string;
  private readonly fetchImpl: typeof fetch;

  constructor(options: RelayClientOptions) {
    this.base = options.relayUrl.replace(/\/+$/, "");
    this.token = options.token;
    this.fetchImpl = options.fetchImpl ?? fetch;
  }

  /** Exchanges a one-time pairing code for this machine's token. Sends no Authorization header. */
  async enroll(body: EnrollBody, signal: AbortSignal): Promise<Enrollment> {
    const response = await this.request("POST", "/plugin/enroll", body, signal, HEALTH_TIMEOUT_MS, false);
    const json = (await response.json().catch(() => null)) as Record<string, unknown> | null;
    if (response.status === 401 || response.status === 409 || response.status === 400) {
      throw new EnrollRejectedError(response.status, typeof json?.error === "string" ? json.error : "rejected");
    }
    if (!response.ok) throw new RelayHttpError(response.status, "enroll", retryAfter(response));
    if (!json || typeof json.token !== "string" || json.token.length < 16 || typeof json.machine_id !== "string") {
      throw new RelayHttpError(502, "enroll");
    }
    return { machine_id: json.machine_id, token: json.token, owner: typeof json.owner === "string" ? json.owner : null };
  }

  /** Asks the relay which machine this token belongs to. */
  async health(signal: AbortSignal): Promise<RelayHealth> {
    const response = await this.request("GET", "/plugin/health", undefined, signal, HEALTH_TIMEOUT_MS);
    if (!response.ok) {
      await response.body?.cancel().catch(() => {});
      throw new RelayHttpError(response.status, "health", retryAfter(response));
    }
    const json = (await response.json().catch(() => null)) as { machine?: unknown; owner?: unknown; server_time?: unknown } | null;
    if (!json || typeof json.machine !== "string" || !json.machine) throw new RelayHttpError(502, "health");
    return {
      machine: json.machine,
      owner: typeof json.owner === "string" ? json.owner : null,
      serverTime: typeof json.server_time === "string" ? json.server_time : null,
    };
  }

  async poll(body: PollBody, signal: AbortSignal): Promise<PollOutcome> {
    const response = await this.request("POST", "/plugin/poll", body, signal, POLL_TIMEOUT_MS);
    if (response.status === 204) return { kind: "empty" };
    if (!response.ok) {
      await response.body?.cancel().catch(() => {});
      throw new RelayHttpError(response.status, "poll", retryAfter(response));
    }
    const text = await response.text();
    if (!text.trim()) return { kind: "empty" };
    let json: unknown;
    try {
      json = JSON.parse(text);
    } catch {
      return { kind: "invalid", id: null, reason: "poll response is not JSON" };
    }
    const envelope = json as { command?: unknown } | null;
    if (!envelope || envelope.command == null) return { kind: "empty" };
    const parsed = commandSchema.safeParse(envelope.command);
    if (!parsed.success) {
      const rawId = (envelope.command as { id?: unknown }).id;
      return { kind: "invalid", id: typeof rawId === "string" ? rawId : null, reason: "malformed command" };
    }
    return { kind: "command", command: parsed.data };
  }

  /** Switches to the token issued by /plugin/enroll. */
  setToken(token: string): void {
    this.token = token;
  }

  async sendResult(body: RelayResultBody, signal: AbortSignal): Promise<void> {
    const response = await this.request("POST", "/plugin/result", body, signal, RESULT_TIMEOUT_MS);
    await response.body?.cancel().catch(() => {});
    if (!response.ok) throw new RelayHttpError(response.status, "result", retryAfter(response));
  }

  private async request(
    method: "GET" | "POST",
    path: string,
    body: unknown,
    signal: AbortSignal,
    timeoutMs: number,
    withAuth = true,
  ): Promise<Response> {
    // Combine the caller's signal with a timeout. (AbortSignal.any/timeout exist at runtime, but
    // React Native's global types hide them from this project's typecheck.)
    const controller = new AbortController();
    const abort = () => controller.abort();
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, timeoutMs);
    if (signal.aborted) controller.abort();
    else signal.addEventListener("abort", abort, { once: true });
    try {
      const headers: Record<string, string> = { accept: "application/json" };
      if (withAuth) headers.authorization = `Bearer ${this.token}`;
      if (method === "POST") headers["content-type"] = "application/json";
      return await this.fetchImpl(`${this.base}${path}`, {
        method,
        headers,
        body: method === "POST" ? JSON.stringify(body) : undefined,
        signal: controller.signal,
      });
    } catch (error) {
      if (timedOut) {
        const timeout = new Error(`relay ${path} timed out`);
        timeout.name = "TimeoutError";
        throw timeout;
      }
      throw error;
    } finally {
      clearTimeout(timer);
      signal.removeEventListener("abort", abort);
    }
  }
}

/** Retry-After as milliseconds (seconds or HTTP date), capped at 60 s. */
function retryAfter(response: Response): number | null {
  const value = response.headers.get("retry-after")?.trim();
  if (!value) return null;
  const seconds = Number(value);
  const ms = Number.isFinite(seconds) ? seconds * 1000 : Date.parse(value) - Date.now();
  return Number.isFinite(ms) ? Math.min(60_000, Math.max(0, ms)) : null;
}

/** Parses expires_at given as ISO-8601, epoch seconds, or epoch milliseconds. */
export function parseExpiresAt(value: string | number): number | null {
  if (typeof value === "number") {
    if (!Number.isFinite(value)) return null;
    return value < 1e12 ? value * 1000 : value;
  }
  const trimmed = value.trim();
  if (/^\d+(\.\d+)?$/.test(trimmed)) return parseExpiresAt(Number(trimmed));
  const ms = Date.parse(trimmed);
  return Number.isNaN(ms) ? null : ms;
}
