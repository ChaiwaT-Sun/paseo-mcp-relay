import type { PluginServerContext } from "@getpaseo/plugin/server";
import { RelayController } from "./server/controller";
import { PaseoBackend } from "./server/paseo-backend";
import { StatusStore } from "./server/status-store";
import { relayPairRpc, relayStatusSubscription } from "./shared/status";

export default function contribute(server: PluginServerContext) {
  const status = new StatusStore();
  const log = (line: string) => console.log(line);
  const controller = new RelayController({
    status,
    log,
    createBackend: (config) =>
      new PaseoBackend({
        daemonUrl: config.daemon_url,
        password: config.daemon_password,
        onStateChange: (connected) => status.update({ daemonConnected: connected }),
      }),
  });

  server.handle(relayStatusSubscription, async (_input, { push, signal }) => {
    await push(status.get());
    const unsubscribe = status.subscribe((next) => {
      if (!signal.aborted) void push(next).catch(() => {});
    });
    return unsubscribe;
  });

  server.handle(relayPairRpc, async ({ code }) => controller.pair(code));

  void controller.start();

  return async () => {
    await controller.stop();
    log("[mcp-relay] stopped");
  };
}
