import { parseExpiresAt, RelayHttpError, type RelayClient, type RelayCommand, type RelayResultBody } from "./relay-client";
import type { StatusStore } from "./status-store";
import { ALLOWED_TOOLS, runTool, toolDefinitions, ToolError, type ToolBackend } from "./tools";

export const PLUGIN_VERSION = "0.4.0";

export const MAX_BACKOFF_MS = 60_000;
const BASE_BACKOFF_MS = 1_000;
const COMMAND_TIMEOUT_MS = 120_000;
/** The relay rejects bodies over 256 KiB; leave room for the envelope. */
export const MAX_RESULT_BYTES = 240 * 1024;
const MAX_IN_FLIGHT = 4;
const RESULT_ATTEMPTS = 3;
const SEEN_IDS_LIMIT = 1_000;

export interface LoopBackend extends ToolBackend {
  ensureConnected(): Promise<void>;
  readonly daemonVersion: string;
}

export interface RelayLoopOptions {
  machineId: string;
  relay: RelayClient;
  backend: LoopBackend;
  status: StatusStore;
  /** Receives short operational lines only: ids, tool names, HTTP codes. */
  log?: (line: string) => void;
  capabilities?: readonly string[];
  backoff?: (failures: number) => number;
}

export function backoffDelay(failures: number): number {
  const exp = Math.min(MAX_BACKOFF_MS, BASE_BACKOFF_MS * 2 ** Math.max(0, failures - 1));
  const jitter = 0.8 + Math.random() * 0.4;
  return Math.min(MAX_BACKOFF_MS, Math.round(exp * jitter));
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) return resolve();
    const timer = setTimeout(done, ms);
    signal.addEventListener("abort", done, { once: true });
    function done() {
      clearTimeout(timer);
      signal.removeEventListener("abort", done);
      resolve();
    }
  });
}

/** The relay bound this token to a different machine than the config names. */
export class MachineMismatchError extends Error {
  constructor(
    readonly tokenMachine: string,
    readonly configuredMachine: string,
  ) {
    super(`token belongs to machine "${tokenMachine}", but config machine_id is "${configuredMachine}"`);
    this.name = "MachineMismatchError";
  }
}

/** Error text safe for logs and the panel: never the token, prompts, or agent output. */
function describeError(error: unknown): string {
  if (error instanceof RelayHttpError) {
    if (error.unauthorized) return `token rejected (HTTP ${error.status})`;
    return error.message;
  }
  if (error instanceof MachineMismatchError) return error.message;
  if (error instanceof Error) {
    if (error.name === "TimeoutError") return "request timed out";
    if (error.name === "AbortError") return "request aborted";
    const cause = (error as { cause?: { code?: string } }).cause;
    if (cause?.code) return `network error (${cause.code})`;
    if (error.message === "fetch failed") return "network error";
    if (/daemon|connect|websocket/i.test(error.message)) return "Paseo daemon unreachable";
  }
  return "unexpected error";
}

const byteLength = (value: unknown) => Buffer.byteLength(JSON.stringify(value) ?? "", "utf8");

/**
 * Keeps a result under the relay's size limit by dropping items from its largest top-level list
 * (oldest first for activity, last first otherwise) and marking it truncated.
 */
export function fitResult(data: unknown): unknown {
  if (byteLength(data) <= MAX_RESULT_BYTES) return data;
  if (!data || typeof data !== "object" || Array.isArray(data)) {
    throw new ToolError("result_too_large", "Result exceeds the relay's 256 KiB limit");
  }
  const record = { ...(data as Record<string, unknown>) };
  const listKey = Object.keys(record)
    .filter((key) => Array.isArray(record[key]))
    .sort((a, b) => byteLength(record[b]) - byteLength(record[a]))[0];
  if (!listKey) throw new ToolError("result_too_large", "Result exceeds the relay's 256 KiB limit");
  const list = [...(record[listKey] as unknown[])];
  const dropFromStart = listKey === "items"; // activity: keep the newest entries
  const total = list.length;
  while (list.length > 0 && byteLength({ ...record, [listKey]: list }) > MAX_RESULT_BYTES) {
    if (dropFromStart) list.shift();
    else list.pop();
  }
  return { ...record, [listKey]: list, truncated: true, omitted_items: total - list.length };
}

export class RelayLoop {
  private readonly controller = new AbortController();
  private readonly inFlight = new Set<Promise<void>>();
  private readonly seen = new Set<string>();
  private readonly capabilities: string[];
  private readonly tools = toolDefinitions();
  private running: Promise<void> | null = null;
  private failures = 0;
  /** Set once /plugin/health confirms the token belongs to this machine; cleared on auth errors. */
  private verified = false;

  constructor(private readonly options: RelayLoopOptions) {
    this.capabilities = [...(options.capabilities ?? ALLOWED_TOOLS)];
  }

  start(): void {
    if (this.running) return;
    this.options.status.update({ machineId: this.options.machineId, capabilities: this.capabilities, state: "connecting" });
    this.running = this.loop();
  }

  /** Stops polling, aborts the open poll, and waits for running commands to finish posting. */
  async stop(): Promise<void> {
    this.controller.abort();
    await this.running?.catch(() => {});
    await Promise.allSettled([...this.inFlight]);
    this.options.status.update({ state: "stopped", nextRetryAt: null });
  }

  private get signal(): AbortSignal {
    return this.controller.signal;
  }

  private log(line: string): void {
    this.options.log?.(`[mcp-relay ${this.options.machineId}] ${line}`);
  }

  private async loop(): Promise<void> {
    const { relay, backend, status } = this.options;
    while (!this.signal.aborted) {
      try {
        await backend.ensureConnected();
        if (this.signal.aborted) break;
        if (!this.verified) await this.verifyMachine();
        const outcome = await relay.poll(
          {
            machine_id: this.options.machineId,
            paseo_version: backend.daemonVersion,
            plugin_version: PLUGIN_VERSION,
            capabilities: this.capabilities,
            tools: this.tools,
          },
          this.signal,
        );
        if (this.failures > 0) this.log("reconnected");
        this.failures = 0;
        status.update({
          state: "connected",
          lastPollAt: new Date().toISOString(),
          lastError: null,
          nextRetryAt: null,
        });
        if (outcome.kind === "command") {
          this.dispatch(outcome.command);
        } else if (outcome.kind === "invalid") {
          this.log(`ignored invalid command${outcome.id ? ` ${outcome.id}` : ""}: ${outcome.reason}`);
          if (outcome.id) {
            void this.postResult(this.failure(outcome.id, "invalid_command", outcome.reason));
          }
        }
        // Keep the number of concurrent commands bounded; poll again as soon as a slot is free.
        while (this.inFlight.size >= MAX_IN_FLIGHT && !this.signal.aborted) {
          await Promise.race(this.inFlight);
        }
      } catch (error) {
        if (this.signal.aborted) break;
        this.failures += 1;
        const unauthorized =
          error instanceof MachineMismatchError || (error instanceof RelayHttpError && error.unauthorized);
        if (unauthorized) {
          // The token no longer works: the machine was removed, or paired again elsewhere (which
          // revokes this token). Retrying cannot fix that, so stop until the user re-pairs.
          const message =
            error instanceof MachineMismatchError
              ? `${error.message}; fix machine_id or re-pair`
              : `${describeError(error)}: this machine was removed or paired again elsewhere. Create a new pairing code on the relay, put it in the config as pairing_code, and reload the plugin`;
          status.update({ state: "unauthorized", lastError: message, nextRetryAt: null });
          this.log(`stopped polling: ${message}`);
          break;
        }
        const retryAfterMs = error instanceof RelayHttpError ? error.retryAfterMs : null;
        const delay = retryAfterMs ?? (this.options.backoff ?? backoffDelay)(this.failures);
        const message = describeError(error);
        status.update({
          state: unauthorized ? "unauthorized" : "disconnected",
          lastError: message,
          nextRetryAt: new Date(Date.now() + delay).toISOString(),
        });
        this.log(`poll failed (${message}); retry in ${Math.round(delay / 1000)}s`);
        await sleep(delay, this.signal);
      }
    }
  }

  /** Refuses to poll unless the relay says this token belongs to the configured machine. */
  private async verifyMachine(): Promise<void> {
    const health = await this.options.relay.health(this.signal);
    if (health.machine !== this.options.machineId) throw new MachineMismatchError(health.machine, this.options.machineId);
    this.verified = true;
    this.options.status.update({ owner: health.owner });
    this.log(`token verified for machine "${health.machine}"${health.owner ? ` (owner ${health.owner})` : ""}`);
  }

  private dispatch(command: RelayCommand): void {
    const task = this.execute(command).finally(() => this.inFlight.delete(task));
    this.inFlight.add(task);
  }

  private async execute(command: RelayCommand): Promise<void> {
    const { id, tool } = command;
    if (this.seen.has(id)) {
      this.log(`skipped duplicate command ${id}`);
      return;
    }
    this.remember(id);

    const expiresAt = parseExpiresAt(command.expires_at);
    if (expiresAt === null) {
      this.log(`rejected command ${id}: unreadable expires_at`);
      await this.postResult(this.failure(id, "invalid_command", "expires_at is not a valid time"));
      return;
    }
    if (expiresAt <= Date.now()) {
      this.log(`skipped expired command ${id} (${tool})`);
      return;
    }

    const startedAt = Date.now();
    let body: RelayResultBody;
    try {
      const data = await this.withTimeout(
        runTool(tool, command.args ?? {}, {
          machineId: this.options.machineId,
          backend: this.options.backend,
          signal: this.signal,
        }),
        // No point running past expiry: the relay answers 409 to late results.
        Math.max(1_000, Math.min(COMMAND_TIMEOUT_MS, expiresAt - Date.now())),
      );
      body = { id, machine_id: this.options.machineId, ok: true, data: fitResult(data) };
    } catch (error) {
      const toolError =
        error instanceof ToolError ? error : new ToolError("internal_error", "Command failed unexpectedly");
      body = this.failure(id, toolError.code, toolError.message);
    }
    const errorCode = body.ok ? null : body.error.split(":", 1)[0]!;
    this.options.status.update({
      lastCommand: { id, tool, ok: body.ok, at: new Date().toISOString(), errorCode },
    });
    this.log(`command ${id} ${tool} ${body.ok ? "ok" : `failed (${errorCode})`} in ${Date.now() - startedAt}ms`);
    await this.postResult(body);
  }

  private failure(id: string, code: string, message: string): RelayResultBody {
    return { id, machine_id: this.options.machineId, ok: false, error: `${code}: ${message}` };
  }

  private async withTimeout<T>(work: Promise<T>, ms: number): Promise<T> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(
        () => reject(new ToolError("timeout", `Command did not finish within ${Math.round(ms / 1000)}s`)),
        ms,
      );
    });
    try {
      return await Promise.race([work, timeout]);
    } finally {
      clearTimeout(timer);
    }
  }

  /** Posts a result, retrying briefly. Runs even during stop so finished work is not lost. */
  private async postResult(body: RelayResultBody): Promise<void> {
    for (let attempt = 1; attempt <= RESULT_ATTEMPTS; attempt++) {
      try {
        await this.options.relay.sendResult(body, new AbortController().signal);
        return;
      } catch (error) {
        if (error instanceof RelayHttpError && error.status === 413 && body.ok) {
          // The relay refuses bodies over 256 KiB for good; tell it the command failed instead.
          this.log(`result ${body.id} too large for relay; sending too_large error`);
          body = this.failure(body.id, "too_large", "Result exceeds the relay's 256 KiB limit");
          attempt -= 1;
          continue;
        }
        const final = attempt === RESULT_ATTEMPTS || (error instanceof RelayHttpError && error.status < 500 && error.status !== 429);
        this.log(`result ${body.id} not delivered (${describeError(error)})${final ? "; giving up" : "; retrying"}`);
        if (final) return;
        await new Promise((resolve) => setTimeout(resolve, 1000 * 2 ** (attempt - 1)));
      }
    }
  }

  private remember(id: string): void {
    this.seen.add(id);
    if (this.seen.size > SEEN_IDS_LIMIT) {
      const oldest = this.seen.values().next().value;
      if (oldest !== undefined) this.seen.delete(oldest);
    }
  }
}
