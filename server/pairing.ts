import { hostname } from "node:os";
import { saveEnrollment, type RelayConfig } from "./config";
import { EnrollRejectedError, RelayHttpError, type Enrollment, type RelayClient } from "./relay-client";
import { backoffDelay, PLUGIN_VERSION } from "./relay-loop";
import type { StatusStore } from "./status-store";

/**
 * Name to propose when the config has none: this computer's hostname as a slug, e.g.
 * "Alice's MacBook.local" -> "alice-s-macbook". The relay may pick another name; the one it
 * returns is what gets saved.
 */
export function proposedMachineName(host = hostname()): string | undefined {
  const slug = host
    .replace(/\.(local|lan|home|localdomain)$/i, "")
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^[^a-z0-9]+|[-._]+$/g, "")
    .slice(0, 64);
  return slug || undefined;
}

export interface PairingOptions {
  config: RelayConfig;
  configPath: string;
  relay: RelayClient;
  status: StatusStore;
  log: (line: string) => void;
  signal: AbortSignal;
  backoff?: (failures: number) => number;
  /** Overrides the hostname-based name proposal (tests). */
  proposedName?: string;
}

/** Normalizes a pairing code as the relay does: spaces and dashes removed, upper case. */
export function normalizePairingCode(code: string): string {
  return code.replace(/[\s-]/g, "").toUpperCase();
}

/**
 * One /plugin/enroll exchange. If `name` was only a proposal and the code is bound to another name
 * (409 machine_mismatch), asks again without a name; the relay does not count that against the
 * code. Throws EnrollRejectedError (final) or RelayHttpError / network errors (retryable).
 */
export async function enrollWithCode(options: {
  relay: RelayClient;
  code: string;
  name: string | undefined;
  nameIsProposal: boolean;
  signal: AbortSignal;
  log: (line: string) => void;
}): Promise<Enrollment> {
  const body = (name: string | undefined) => ({
    pairing_code: normalizePairingCode(options.code),
    plugin_version: PLUGIN_VERSION,
    ...(name ? { machine_id: name } : {}),
  });
  try {
    return await options.relay.enroll(body(options.name), options.signal);
  } catch (error) {
    if (error instanceof EnrollRejectedError && error.code === "machine_mismatch" && options.nameIsProposal && options.name) {
      options.log("[mcp-relay] pairing code is bound to another name; using the relay's name");
      return await options.relay.enroll(body(undefined), options.signal);
    }
    throw error;
  }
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
  log("[mcp-relay] pairing with the relay using the pairing code from the config");
  for (let failures = 0; !signal.aborted; ) {
    try {
      const enrolled = await enrollWithCode({
        relay,
        code,
        // A machine_id set in the config must be honoured; otherwise the hostname is only a proposal.
        name: config.machine_id ?? options.proposedName ?? proposedMachineName(),
        nameIsProposal: !config.machine_id,
        signal,
        log,
      });
      await saveEnrollment(options.configPath, { token: enrolled.token, machine_id: enrolled.machine_id });
      relay.setToken(enrolled.token);
      status.update({ machineId: enrolled.machine_id, owner: enrolled.owner, state: "connecting", nextRetryAt: null, lastError: null });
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
