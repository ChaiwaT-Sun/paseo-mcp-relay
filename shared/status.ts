import { defineRpc, defineSubscription } from "@getpaseo/plugin";
import { z } from "zod";

/**
 * Status of this machine's relay connection, streamed to the client panel.
 * Contains no token, prompt, or agent output: only names, times, ids, and short error codes.
 */
export const relayStatusSchema = z.object({
  machineId: z.string().nullable(),
  /** Relay account that owns this machine, from /plugin/health or /plugin/enroll. */
  owner: z.string().nullable(),
  state: z.enum(["not_configured", "pairing", "connecting", "connected", "disconnected", "unauthorized", "stopped"]),
  daemonConnected: z.boolean(),
  relayHost: z.string().nullable(),
  lastPollAt: z.string().nullable(),
  lastCommand: z
    .object({
      id: z.string(),
      tool: z.string(),
      ok: z.boolean(),
      at: z.string(),
      errorCode: z.string().nullable(),
    })
    .nullable(),
  lastError: z.string().nullable(),
  nextRetryAt: z.string().nullable(),
  capabilities: z.array(z.string()),
});

export type RelayStatus = z.infer<typeof relayStatusSchema>;

export const relayStatusSubscription = defineSubscription({
  name: "relay.status",
  input: z.object({}),
  event: relayStatusSchema,
});

/** Panel -> server: pair this machine with a one-time code from the relay. */
export const relayPairRpc = defineRpc({
  name: "relay.pair",
  input: z.object({ code: z.string().max(64) }),
  output: z.object({ ok: z.boolean(), error: z.string().nullable(), machineId: z.string().nullable() }),
});
