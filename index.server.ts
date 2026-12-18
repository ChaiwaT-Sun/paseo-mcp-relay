import type { PluginServerContext } from "@getpaseo/plugin/server";
import { loadConfig, relayHost } from "./server/config";
import { PaseoBackend } from "./server/paseo-backend";
import { resolveCredentials } from "./server/pairing";
import { RelayClient } from "./server/relay-client";
import { RelayLoop } from "./server/relay-loop";
import { StatusStore } from "./server/status-store";
import { relayStatusSubscription } from "./shared/status";

export default function contribute(server: PluginServerContext) {
  const status = new StatusStore();
  const log = (line: string) => console.log(line);
  let loop: RelayLoop | null = null;
  let backend: PaseoBackend | null = null;
  let stopped = false;
  const abort = new AbortController();

  server.handle(relayStatusSubscription, async (_input, { push, signal }) => {
    await push(status.get());
    const unsubscribe = status.subscribe((next) => {
      if (!signal.aborted) void push(next).catch(() => {});
    });
    return unsubscribe;
  });

  const starting = (async () => {
    const result = await loadConfig();
    if (stopped) return;
    if (!result.ok) {
      status.update({ state: "not_configured", lastError: `${result.error} (${result.path})` });
      log(`[mcp-relay] not started: ${result.error} (${result.path})`);
      return;
    }
    const { config } = result;
    for (const warning of result.warnings) log(`[mcp-relay] warning: ${warning}`);
    status.update({ machineId: config.machine_id ?? null, relayHost: relayHost(config.relay_url) });

    const relay = new RelayClient({ relayUrl: config.relay_url, token: config.token ?? "" });
    const credentials = await resolveCredentials({
      config,
      configPath: result.path,
      relay,
      status,
      log,
      signal: abort.signal,
    });
    if (!credentials || stopped) return;

    backend = new PaseoBackend({
      daemonUrl: config.daemon_url,
      password: config.daemon_password,
      onStateChange: (connected) => status.update({ daemonConnected: connected }),
    });
    loop = new RelayLoop({ machineId: credentials.machineId, relay, backend, status, log });
    loop.start();
    log(`[mcp-relay] started for machine "${credentials.machineId}" -> ${relayHost(config.relay_url)}`);
  })().catch((error) => {
    status.update({ state: "disconnected", lastError: "failed to start" });
    log(`[mcp-relay] failed to start: ${error instanceof Error ? error.name : "error"}`);
  });

  return async () => {
    stopped = true;
    abort.abort();
    await starting;
    await loop?.stop();
    await backend?.close();
    log("[mcp-relay] stopped");
  };
}
