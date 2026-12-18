import {
  type PluginSidebarItemProps,
  type PluginPopoverProps,
  useRpc,
  useSubscription,
} from "@getpaseo/plugin/client";
import { ScrollView, SidebarRow, TextInput } from "@getpaseo/plugin/client/ui";
import { useEffect, useMemo, useState } from "react";
import { Pressable, Text, View } from "react-native";
import { type RelayStatus, relayPairRpc, relayStatusSubscription } from "../shared/status";

const NO_INPUT = {};

type Theme = PluginSidebarItemProps["theme"];

function useRelayStatus() {
  const [status, setStatus] = useState<RelayStatus | null>(null);
  const connection = useSubscription(relayStatusSubscription, NO_INPUT, setStatus);
  return { status, connection };
}

/** Re-renders every few seconds so relative times stay fresh. */
function useNow(intervalMs = 5000): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), intervalMs);
    return () => clearInterval(timer);
  }, [intervalMs]);
  return now;
}

function ago(iso: string | null, now: number): string {
  if (!iso) return "never";
  const seconds = Math.max(0, Math.round((now - Date.parse(iso)) / 1000));
  if (seconds < 60) return `${seconds}s ago`;
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `${minutes}m ago`;
  return new Date(iso).toLocaleString();
}

const STATE_LABEL: Record<RelayStatus["state"], string> = {
  connected: "Connected",
  connecting: "Connecting…",
  disconnected: "Disconnected",
  unauthorized: "Token rejected: re-pair needed",
  pairing: "Pairing…",
  not_configured: "Not configured",
  stopped: "Stopped",
};

function stateColor(theme: Theme, state: RelayStatus["state"] | undefined): string {
  const c = theme.colors as Record<string, string | undefined>;
  if (state === "connected") return c.statusSuccess ?? c.accent ?? theme.colors.foreground;
  if (state === "connecting") return c.statusWarning ?? theme.colors.foregroundMuted;
  return c.statusDanger ?? theme.colors.foregroundMuted;
}

function Dot({ color }: { color: string }) {
  return <View style={{ width: 8, height: 8, borderRadius: 4, backgroundColor: color }} />;
}

function Row({ theme, label, value }: { theme: Theme; label: string; value: string }) {
  const size = theme.fontSize?.sm ?? 13;
  return (
    <View style={{ flexDirection: "row", justifyContent: "space-between", gap: 12, paddingVertical: 4 }}>
      <Text style={{ color: theme.colors.foregroundMuted, fontSize: size }}>{label}</Text>
      <Text style={{ color: theme.colors.foreground, fontSize: size, flexShrink: 1, textAlign: "right" }}>{value}</Text>
    </View>
  );
}

/** True when the plugin cannot poll until it is paired (again). */
function needsPairing(status: RelayStatus): boolean {
  return status.state === "not_configured" || status.state === "unauthorized";
}

/** Code box + "Pair" button. The code goes to the plugin's server side, never to logs. */
function PairForm({ theme, repair, onDone }: { theme: Theme; repair: boolean; onDone?: () => void }) {
  const pair = useRpc(relayPairRpc);
  const [code, setCode] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const size = theme.fontSize?.sm ?? 13;
  const ready = code.replace(/[\s-]/g, "").length === 8 && !busy;

  async function submit() {
    if (!ready) return;
    setBusy(true);
    setError(null);
    try {
      const result = await pair({ code });
      if (result.ok) {
        setCode("");
        onDone?.();
      } else {
        setError(result.error ?? "Pairing failed");
      }
    } catch {
      setError("Could not reach the plugin on this host");
    } finally {
      setBusy(false);
    }
  }

  return (
    <View style={{ gap: 8, paddingTop: 8, borderTopWidth: 1, borderTopColor: theme.colors.border }}>
      <Text style={{ color: theme.colors.foreground, fontSize: size, fontWeight: "600" }}>
        {repair ? "Re-pair this machine" : "Pair this machine"}
      </Text>
      <Text style={{ color: theme.colors.foregroundMuted, fontSize: size }}>
        Enter the pairing code from the relay (shown when you connect Claude, valid 30 minutes, or ask Claude for a new one).
      </Text>
      <View style={{ flexDirection: "row", gap: 8, alignItems: "center" }}>
        <TextInput
          value={code}
          onChangeText={(text) => {
            setCode(text.toUpperCase());
            setError(null);
          }}
          onSubmitEditing={() => void submit()}
          placeholder="ABCD-EFGH"
          placeholderTextColor={theme.colors.foregroundMuted}
          autoCapitalize="characters"
          autoCorrect={false}
          autoComplete="off"
          maxLength={16}
          editable={!busy}
          accessibilityLabel="Pairing code"
          style={{
            flex: 1,
            minWidth: 0,
            paddingHorizontal: 10,
            paddingVertical: 6,
            borderWidth: 1,
            borderRadius: 6,
            borderColor: error ? theme.colors.statusDanger : theme.colors.border,
            backgroundColor: theme.colors.surface1,
            color: theme.colors.foreground,
            fontSize: size,
            letterSpacing: 1,
          }}
        />
        <Pressable
          onPress={() => void submit()}
          disabled={!ready}
          accessibilityRole="button"
          accessibilityLabel="Pair"
          style={{
            paddingHorizontal: 14,
            paddingVertical: 7,
            borderRadius: 6,
            backgroundColor: theme.colors.accent,
            opacity: ready ? 1 : 0.5,
          }}
        >
          <Text style={{ color: theme.colors.accentForeground, fontSize: size, fontWeight: "600" }}>
            {busy ? "Pairing…" : "Pair"}
          </Text>
        </Pressable>
      </View>
      {error ? <Text style={{ color: theme.colors.statusDanger, fontSize: size }}>{error}</Text> : null}
    </View>
  );
}

function RelayPopover({ theme }: PluginPopoverProps) {
  const { status, connection } = useRelayStatus();
  const now = useNow();
  const [showRepair, setShowRepair] = useState(false);
  const styles = useMemo(
    () => ({
      root: { padding: 16, gap: 8, backgroundColor: theme.colors.surface0 },
      title: { color: theme.colors.foreground, fontSize: theme.fontSize?.lg ?? 16, fontWeight: "600" as const },
      error: { color: theme.colors.foregroundMuted, fontSize: theme.fontSize?.sm ?? 13 },
    }),
    [theme],
  );

  if (!status) {
    return (
      <View style={styles.root}>
        <Text style={styles.error}>
          {connection.status === "error" ? "Plugin server is not reachable on this host." : "Loading…"}
        </Text>
      </View>
    );
  }

  const last = status.lastCommand;
  return (
    <View style={{ flex: 1, minHeight: 0 }}>
      <ScrollView style={{ flex: 1 }}>
        <View style={styles.root}>
          <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
            <Dot color={stateColor(theme, status.state)} />
            <Text style={styles.title}>
              {status.machineId ? `${status.machineId}${status.owner ? ` (${status.owner})` : ""}` : "Unconfigured machine"}
            </Text>
          </View>
          <Row theme={theme} label="Relay" value={STATE_LABEL[status.state]} />
          <Row theme={theme} label="Relay host" value={status.relayHost ?? "—"} />
          <Row theme={theme} label="Paseo daemon" value={status.daemonConnected ? "Connected" : "Not connected"} />
          <Row theme={theme} label="Last poll" value={ago(status.lastPollAt, now)} />
          <Row
            theme={theme}
            label="Last command"
            value={last ? `${last.tool} · ${last.ok ? "ok" : `failed (${last.errorCode ?? "error"})`} · ${ago(last.at, now)}` : "none yet"}
          />
          {status.nextRetryAt && status.state !== "connected" ? (
            <Row theme={theme} label="Next retry" value={ago(status.nextRetryAt, now).replace(" ago", "")} />
          ) : null}
          {status.lastError ? (
            <Text style={needsPairing(status) ? { ...styles.error, color: theme.colors.statusDanger } : styles.error}>
              {status.lastError}
            </Text>
          ) : null}
          {needsPairing(status) ? (
            <PairForm theme={theme} repair={status.state === "unauthorized"} />
          ) : showRepair ? (
            <PairForm theme={theme} repair onDone={() => setShowRepair(false)} />
          ) : status.state !== "pairing" ? (
            <Pressable onPress={() => setShowRepair(true)} accessibilityRole="button">
              <Text style={{ ...styles.error, textDecorationLine: "underline" }}>Re-pair with a new code…</Text>
            </Pressable>
          ) : null}
        </View>
      </ScrollView>
    </View>
  );
}

export function RelaySidebarItem({ theme, openPopover }: PluginSidebarItemProps) {
  const { status } = useRelayStatus();
  const label =
    status && needsPairing(status)
      ? status.state === "unauthorized"
        ? "Relay · re-pair needed"
        : "Relay · pair this machine"
      : status?.machineId
        ? `Relay · ${status.machineId}${status.owner ? ` (${status.owner})` : ""}`
        : "MCP relay";
  return (
    <SidebarRow
      icon="RadioTower"
      label={label}
      trailing={<Dot color={stateColor(theme, status?.state)} />}
      onPress={() => openPopover(RelayPopover)}
    />
  );
}
