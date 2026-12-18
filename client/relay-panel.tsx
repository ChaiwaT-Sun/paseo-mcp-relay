import {
  type PluginSidebarItemProps,
  type PluginPopoverProps,
  useSubscription,
} from "@getpaseo/plugin/client";
import { ScrollView, SidebarRow } from "@getpaseo/plugin/client/ui";
import { useEffect, useMemo, useState } from "react";
import { Text, View } from "react-native";
import { type RelayStatus, relayStatusSubscription } from "../shared/status";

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

function RelayPopover({ theme }: PluginPopoverProps) {
  const { status, connection } = useRelayStatus();
  const now = useNow();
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
          {status.lastError ? <Text style={styles.error}>{status.lastError}</Text> : null}
        </View>
      </ScrollView>
    </View>
  );
}

export function RelaySidebarItem({ theme, openPopover }: PluginSidebarItemProps) {
  const { status } = useRelayStatus();
  const label = status?.machineId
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
