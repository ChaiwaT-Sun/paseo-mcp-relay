import { configPath as defaultConfigPath, loadConfig, loadPairingSettings, relayHost, saveEnrollment, type BaseConfig } from "./config";
import { enrollWithCode, normalizePairingCode, proposedMachineName, resolveCredentials } from "./pairing";
import { EnrollRejectedError, RelayClient, RelayHttpError } from "./relay-client";
import { RelayLoop, type LoopBackend } from "./relay-loop";
import type { StatusStore } from "./status-store";

export interface PairResult {
  ok: boolean;
  /** Short message for the panel; never contains the token. */
  error: string | null;
  machineId: string | null;
}

export interface ControllerOptions {
  status: StatusStore;
  log: (line: string) => void;
  /** Creates the connection to the local Paseo daemon. Called at most once. */
  createBackend: (config: BaseConfig) => LoopBackend & { close(): Promise<void> };
  configPath?: string;
  /** Overrides the hostname proposal (tests). */
  proposedName?: string;
  backoff?: (failures: number) => number;
}

/**
 * Owns the plugin's lifecycle: starts from the config file (token, or pairing_code as a fallback),
 * and lets the panel pair or re-pair with a code, restarting the poll loop without a reload.
 */
export class RelayController {
  private readonly abort = new AbortController();
  private readonly path: string;
  private backend: (LoopBackend & { close(): Promise<void> }) | null = null;
  private loop: RelayLoop | null = null;
  private pairing: Promise<PairResult> | null = null;
  private starting: Promise<void> | null = null;

  constructor(private readonly options: ControllerOptions) {
    this.path = options.configPath ?? defaultConfigPath();
  }

  /** Starts from the config file. Without usable credentials, waits for a code from the panel. */
  start(): Promise<void> {
    this.starting ??= this.startFromConfig().catch((error) => {
      this.options.status.update({ state: "disconnected", lastError: "failed to start" });
      this.options.log(`[mcp-relay] failed to start: ${error instanceof Error ? error.name : "error"}`);
    });
    return this.starting;
  }

  /** Pairs this machine with a one-time code from the panel. Replaces any existing token on success. */
  pair(rawCode: string): Promise<PairResult> {
    if (this.pairing) return Promise.resolve({ ok: false, error: "Pairing is already in progress", machineId: null });
    this.pairing = this.pairWithCode(rawCode).finally(() => {
      this.pairing = null;
    });
    return this.pairing;
  }

  async stop(): Promise<void> {
    this.abort.abort();
    await this.starting;
    await this.pairing?.catch(() => {});
    await this.loop?.stop();
    await this.backend?.close();
  }

  private get signal(): AbortSignal {
    return this.abort.signal;
  }

  private async startFromConfig(): Promise<void> {
    const { status, log } = this.options;
    const result = await loadConfig(this.path);
    if (this.signal.aborted) return;
    if (!result.ok) {
      const missing = result.error === "config file not found";
      status.update({
        state: "not_configured",
        lastError: missing ? "Not paired yet: enter a pairing code" : `${result.error} (${result.path})`,
      });
      log(`[mcp-relay] not started: ${result.error} (${result.path})`);
      return;
    }
    const { config } = result;
    for (const warning of result.warnings) log(`[mcp-relay] warning: ${warning}`);
    status.update({ machineId: config.machine_id ?? null, relayHost: relayHost(config.relay_url) });

    const relay = new RelayClient({ relayUrl: config.relay_url, token: config.token ?? "" });
    const credentials = await resolveCredentials({
      config,
      configPath: this.path,
      relay,
      status,
      log,
      signal: this.signal,
      backoff: this.options.backoff,
      proposedName: this.options.proposedName,
    });
    // A panel pairing may have started the loop while a config pairing_code was being tried.
    if (!credentials || this.signal.aborted || this.loop) return;
    await this.startLoop(config, relay, credentials.machineId);
  }

  private async pairWithCode(rawCode: string): Promise<PairResult> {
    const { status, log } = this.options;
    const code = normalizePairingCode(rawCode);
    if (!/^[A-Z0-9]{8}$/.test(code)) {
      return { ok: false, error: "A pairing code has 8 letters or digits, like ABCD-EFGH", machineId: null };
    }
    const settings = await loadPairingSettings(this.path);
    if (!settings.ok) return { ok: false, error: settings.error, machineId: null };
    const config = settings.config;

    const previousState = status.get().state;
    status.update({ state: "pairing", relayHost: relayHost(config.relay_url) });
    log("[mcp-relay] pairing with a code entered in the panel");
    const relay = new RelayClient({ relayUrl: config.relay_url, token: "" });
    try {
      const enrolled = await enrollWithCode({
        relay,
        code,
        // Re-pairing proposes the current name; a first pairing proposes the hostname.
        name: config.machine_id ?? this.options.proposedName ?? proposedMachineName(),
        nameIsProposal: true,
        signal: this.signal,
        log,
      });
      await saveEnrollment(this.path, { token: enrolled.token, machine_id: enrolled.machine_id });
      relay.setToken(enrolled.token);
      log(`[mcp-relay] paired as machine "${enrolled.machine_id}"${enrolled.owner ? ` (owner ${enrolled.owner})` : ""}; token saved to config`);
      // Swap to the new credentials: stop the old loop (if any) and poll with the new token.
      await this.loop?.stop();
      this.loop = null;
      status.update({ machineId: enrolled.machine_id, owner: enrolled.owner, lastError: null, nextRetryAt: null });
      await this.startLoop(config, relay, enrolled.machine_id);
      return { ok: true, error: null, machineId: enrolled.machine_id };
    } catch (error) {
      const message = pairErrorMessage(error);
      // Leave a running loop alone: a bad code must not disconnect a working machine.
      status.update({ state: this.loop && previousState !== "pairing" ? previousState : "not_configured", lastError: `Pairing failed: ${message}` });
      log(`[mcp-relay] pairing failed: ${message}`);
      return { ok: false, error: message, machineId: null };
    }
  }

  private async startLoop(config: BaseConfig, relay: RelayClient, machineId: string): Promise<void> {
    if (this.signal.aborted) return;
    this.backend ??= this.options.createBackend(config);
    this.loop = new RelayLoop({
      machineId,
      relay,
      backend: this.backend,
      status: this.options.status,
      log: this.options.log,
      backoff: this.options.backoff,
    });
    this.loop.start();
    this.options.log(`[mcp-relay] started for machine "${machineId}" -> ${relayHost(config.relay_url)}`);
  }
}

function pairErrorMessage(error: unknown): string {
  if (error instanceof EnrollRejectedError) return error.message;
  if (error instanceof RelayHttpError) {
    if (error.status === 429) {
      const minutes = error.retryAfterMs ? Math.max(1, Math.ceil(error.retryAfterMs / 60_000)) : 15;
      return `too many wrong codes from this network; try again in about ${minutes} min`;
    }
    return `relay error (HTTP ${error.status}); try again`;
  }
  return "relay not reachable; check your network and try again";
}
