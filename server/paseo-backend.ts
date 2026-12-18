import { createPaseoApi, type PaseoApi } from "@getpaseo/client";
import { createHostClient } from "@getpaseo/client/node";
import type { ToolBackend } from "./tools";

/**
 * A Paseo SDK connection to this machine's daemon.
 *
 * Why not the `paseo` from handler contexts: Paseo only hands that to RPC, subscription, hook, and
 * agent-tool handlers. The relay loop starts when the plugin loads, before any handler runs, so it
 * opens its own SDK client to the local daemon. `createHostClient` (from the public
 * `@getpaseo/client/node` entry) also exposes `cancelAgent`, which PaseoApi does not.
 */
export class PaseoBackend implements ToolBackend {
  private client: ReturnType<typeof createHostClient> | null = null;
  private api: PaseoApi | null = null;
  private connecting: Promise<void> | null = null;

  constructor(
    private readonly options: { daemonUrl: string; password?: string; onStateChange?: (connected: boolean) => void },
  ) {}

  get paseo(): PaseoApi {
    if (!this.api) throw new Error("Paseo daemon is not connected");
    return this.api;
  }

  get connected(): boolean {
    return this.client?.getConnectionState().status === "connected";
  }

  get daemonVersion(): string {
    return this.client?.getLastServerInfoMessage()?.version ?? "unknown";
  }

  /** Connects if needed. Safe to call before every command. */
  async ensureConnected(): Promise<void> {
    if (this.connected && this.api) return;
    this.connecting ??= this.connect().finally(() => {
      this.connecting = null;
    });
    await this.connecting;
  }

  async cancelAgent(agentId: string): Promise<void> {
    if (!this.client) throw new Error("Paseo daemon is not connected");
    await this.client.cancelAgent(agentId);
  }

  async close(): Promise<void> {
    const api = this.api;
    const client = this.client;
    this.api = null;
    this.client = null;
    await api?.dispose().catch(() => {});
    await client?.close().catch(() => {});
    this.options.onStateChange?.(false);
  }

  private async connect(): Promise<void> {
    await this.close();
    const client = createHostClient(this.options.daemonUrl, {
      clientId: `paseo-mcp-relay-${process.pid}`,
      clientType: "cli",
      reconnect: { enabled: true, baseDelayMs: 1000, maxDelayMs: 30_000 },
      connectTimeoutMs: 10_000,
      ...(this.options.password ? { password: this.options.password } : {}),
    });
    client.subscribeConnectionStatus((state) => this.options.onStateChange?.(state.status === "connected"));
    try {
      await client.connect();
    } catch (error) {
      await client.close().catch(() => {});
      throw error;
    }
    this.client = client;
    this.api = createPaseoApi(client);
    this.options.onStateChange?.(true);
  }
}
