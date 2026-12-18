import { saveEnrollment, type RelayConfig } from "./config";
import { EnrollRejectedError, RelayHttpError, type RelayClient } from "./relay-client";
import { backoffDelay, PLUGIN_VERSION } from "./relay-loop";
import type { StatusStore } from "./status-store";

export interface PairingOptions {
  config: RelayConfig;
  configPath: string;
  relay: RelayClient;
  status: StatusStore;
  log: (line: string) => void;
  signal: AbortSignal;
  backoff?: (failures: number) => number;
}

/**
 * Returns this machine's credentials. With a token and machine_id in the config, those are used and
 * any pairing_code is ignored. Otherwise the pairing_code is exchanged at /plugin/enroll, and the
 * token is saved to the config. Returns null when pairing failed for good or was aborted.
 */
export async function resolveCredentials(options: PairingOptions): Promise<{ machineId: string; token: string } | null> {
  const { config, relay, status, log, signal } = options;
  if (config.token && config.machine_id) return { machineId: config.machine_id, token: config.token };
  const code = config.pairing_code;
  if (!code) return null; // the config schema prevents this

  status.update({ state: "pairing", machineId: config.machine_id ?? null, lastError: null });
  log("[mcp-relay] pairing with the relay using the pairing code");
  for (let failures = 0; !signal.aborted; ) {
    try {
      const enrolled = await relay.enroll(
        { pairing_code: code, plugin_version: PLUGIN_VERSION, ...(config.machine_id ? { machine_id: config.machine_id } : {}) },
        signal,
      );
      await saveEnrollment(options.configPath, { token: enrolled.token, machine_id: enrolled.machine_id });
      relay.setToken(enrolled.token);
      status.update({ machineId: enrolled.machine_id, owner: enrolled.owner, state: "connecting", nextRetryAt: null });
      log(`[mcp-relay] paired as machine "${enrolled.machine_id}"${enrolled.owner ? ` (owner ${enrolled.owner})` : ""}; token saved to config`);
      return { machineId: enrolled.machine_id, token: enrolled.token };
    } catch (error) {
      if (signal.aborted) return null;
      if (error instanceof EnrollRejectedError) {
        status.update({ state: "not_configured", lastError: `pairing failed: ${error.message}`, nextRetryAt: null });
        log(`[mcp-relay] pairing failed: ${error.message}`);
        return null;
      }
      failures += 1;
      const retryAfterMs = error instanceof RelayHttpError ? error.retryAfterMs : null;
      const delay = retryAfterMs ?? (options.backoff ?? backoffDelay)(failures);
      const reason = error instanceof RelayHttpError ? error.message : "network error";
      status.update({ lastError: `pairing: ${reason}`, nextRetryAt: new Date(Date.now() + delay).toISOString() });
      log(`[mcp-relay] pairing attempt failed (${reason}); retry in ${Math.round(delay / 1000)}s`);
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, delay);
        signal.addEventListener("abort", () => (clearTimeout(timer), resolve()), { once: true });
      });
    }
  }
  return null;
}
