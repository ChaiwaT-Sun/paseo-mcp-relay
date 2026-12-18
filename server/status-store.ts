import type { RelayStatus } from "../shared/status";

type Listener = (status: RelayStatus) => void;

/** In-memory status for the client panel. Holds no secrets or agent content. */
export class StatusStore {
  private status: RelayStatus = {
    machineId: null,
    owner: null,
    state: "connecting",
    daemonConnected: false,
    relayHost: null,
    lastPollAt: null,
    lastCommand: null,
    lastError: null,
    nextRetryAt: null,
    capabilities: [],
  };
  private readonly listeners = new Set<Listener>();

  get(): RelayStatus {
    return this.status;
  }

  update(patch: Partial<RelayStatus>): void {
    this.status = { ...this.status, ...patch };
    for (const listener of this.listeners) {
      try {
        listener(this.status);
      } catch {
        // A failing listener must not break the loop.
      }
    }
  }

  subscribe(listener: Listener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }
}
