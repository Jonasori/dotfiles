import {
  getPaseoClient,
  useHosts,
  useRpc,
  type PluginHostProps,
  type PluginScreenProps,
  type PluginSidebarItemProps,
} from "@getpaseo/plugin/client";
import { useEffect, useMemo, useState, useSyncExternalStore } from "react";
import { Pressable, ScrollView, Text, View } from "react-native";
import { snapshotRpc, type HibernateStatusItem } from "../shared/snapshot";
import {
  buildRowsFromHosts,
  mergeProviderUsages,
  PROVIDER_LABELS,
  type Cell,
  type ProviderUsage,
  type Row,
} from "./usage-rows";

type HostUsage = {
  providers: ProviderUsage[];
  updatedAt: number | null;
  error: string | null;
};

type UsageStore = {
  hosts: Record<string, HostUsage>;
  updatedAt: number | null;
  error: string | null;
};

type HostFetchResult = {
  serverId: string;
  providers?: ProviderUsage[];
  error?: string;
};

const INITIAL_USAGE_STORE: UsageStore = {
  hosts: {},
  updatedAt: null,
  error: null,
};

let usageStore: UsageStore = INITIAL_USAGE_STORE;
const usageListeners = new Set<() => void>();
const hostRequests = new Map<string, Promise<HostFetchResult>>();
let stopUsageTimer: (() => void) | null = null;
let usagePollUsers = 0;
let activeUsageHosts: string[] = [];

function getUsageStoreSnapshot(): UsageStore {
  return usageStore;
}

function updateUsageStore(next: UsageStore): void {
  usageStore = next;
  for (const listener of usageListeners) listener();
}

function subscribeUsage(listener: () => void): () => void {
  usageListeners.add(listener);
  return () => {
    usageListeners.delete(listener);
  };
}

function fetchHostUsage(serverId: string): Promise<HostFetchResult> {
  const pending = hostRequests.get(serverId);
  if (pending) return pending;
  const request = (async (): Promise<HostFetchResult> => {
    try {
      const result = await getPaseoClient(serverId).providers.listUsage();
      return { serverId, providers: result.providers as ProviderUsage[] };
    } catch (cause) {
      return {
        serverId,
        error: cause instanceof Error ? cause.message : String(cause),
      };
    } finally {
      hostRequests.delete(serverId);
    }
  })();
  hostRequests.set(serverId, request);
  return request;
}

async function refreshUsageHosts(serverIds: readonly string[]): Promise<void> {
  if (serverIds.length === 0) {
    updateUsageStore({ ...usageStore });
    return;
  }
  const results = await Promise.all([...serverIds].sort().map(fetchHostUsage));
  const now = Date.now();
  const hosts = { ...usageStore.hosts };
  let succeeded = 0;
  let lastError: string | null = null;
  for (const result of results) {
    const prior = usageStore.hosts[result.serverId];
    if (result.providers !== undefined) {
      succeeded += 1;
      hosts[result.serverId] = {
        providers: mergeProviderUsages(prior?.providers ?? [], result.providers),
        updatedAt: now,
        error: null,
      };
    } else {
      const message = result.error ?? "Usage unavailable";
      lastError = message;
      hosts[result.serverId] = {
        providers: prior?.providers ?? [],
        updatedAt: prior?.updatedAt ?? null,
        error: message,
      };
    }
  }
  updateUsageStore({
    hosts,
    updatedAt: succeeded > 0 ? now : usageStore.updatedAt,
    error: succeeded === 0 ? lastError : null,
  });
}

function startUsagePolling(serverIds: readonly string[]): () => void {
  usagePollUsers += 1;
  activeUsageHosts = [...serverIds].sort();
  void refreshUsageHosts(activeUsageHosts);
  if (usagePollUsers === 1) {
    const timer = setInterval(() => void refreshUsageHosts(activeUsageHosts), 60_000);
    stopUsageTimer = () => clearInterval(timer);
  }
  return () => {
    usagePollUsers -= 1;
    if (usagePollUsers === 0 && stopUsageTimer !== null) {
      stopUsageTimer();
      stopUsageTimer = null;
    }
  };
}

function useUsageRows(): {
  rows: Row[];
  updatedAt: number | null;
  error: string | null;
  ready: boolean;
} {
  const hosts = useHosts();
  const hostKey = useMemo(
    () =>
      hosts
        .map((host) => host.serverId)
        .sort()
        .join("\n"),
    [hosts],
  );
  const hostIds = useMemo(() => (hostKey ? hostKey.split("\n") : []), [hostKey]);
  const onlineKey = useMemo(
    () =>
      hosts
        .filter((host) => host.status === "online")
        .map((host) => host.serverId)
        .sort()
        .join("\n"),
    [hosts],
  );
  const onlineIds = useMemo(() => (onlineKey ? onlineKey.split("\n") : []), [onlineKey]);
  const store = useSyncExternalStore(
    subscribeUsage,
    getUsageStoreSnapshot,
    getUsageStoreSnapshot,
  );

  useEffect(() => startUsagePolling(onlineIds), [onlineKey]);

  const rows = useMemo(
    () => buildRowsFromHosts(store.hosts, hostIds),
    [store, hostKey],
  );

  return {
    rows,
    updatedAt: store.updatedAt,
    error: store.error,
    ready: store.updatedAt !== null,
  };
}

function useHibernate(): HibernateStatusItem[] {
  const call = useRpc(snapshotRpc);
  const [hibernate, setHibernate] = useState<HibernateStatusItem[]>([]);

  useEffect(() => {
    let alive = true;
    let inFlight = false;
    const load = async () => {
      if (inFlight) return;
      inFlight = true;
      try {
        const result = await call({});
        if (alive) setHibernate(result.hibernate);
      } catch {
        // Keep the last known hibernation state when the host is unreachable.
      } finally {
        inFlight = false;
      }
    };
    void load();
    const timer = setInterval(() => void load(), 60_000);
    return () => {
      alive = false;
      clearInterval(timer);
    };
  }, [call]);

  return hibernate;
}

function remaining(wakeAt: number | null): string {
  if (wakeAt === null) return "";
  const ms = Math.max(0, wakeAt * 1000 - Date.now());
  const hours = Math.floor(ms / 3_600_000);
  const minutes = Math.ceil((ms % 3_600_000) / 60_000);
  if (hours > 0) return `${hours}h ${minutes}m`;
  return `${minutes}m`;
}

function resetCountdown(resetsAt: string | null, now: number): string | null {
  if (!resetsAt) return null;
  const resetMs = Date.parse(resetsAt);
  if (!Number.isFinite(resetMs)) return null;
  const ms = resetMs - now;
  if (ms <= 0) return null;
  const minutes = Math.floor(ms / 60_000);
  if (minutes < 1) return "<1m";
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h`;
  return `${Math.floor(hours / 24)}d`;
}

function UsageCell({
  cell,
  theme,
  large,
  now,
}: {
  cell: Cell;
  theme: PluginHostProps["theme"];
  large: boolean;
  now: number;
}) {
  const remaining = cell.remaining;
  const countdown = resetCountdown(cell.resetsAt, now);
  const color =
    cell.tone === "danger"
      ? theme.colors.statusDanger
      : cell.tone === "warning"
        ? theme.colors.statusWarning
        : cell.tone === "ok"
          ? theme.colors.statusSuccess
          : theme.colors.foregroundMuted;
  return (
    <View
      style={{
        flex: 1,
        height: large ? 35 : 28,
        marginHorizontal: 2,
        borderRadius: 4,
        backgroundColor: theme.colors.surface2,
        borderWidth: 1,
        borderColor: remaining === null ? theme.colors.border : color,
        overflow: "hidden",
        justifyContent: "center",
        alignItems: "center",
        paddingBottom: 3,
      }}
    >
      {remaining !== null ? (
        <View
          style={{
            position: "absolute",
            left: 0,
            bottom: 0,
            top: 0,
            width: `${Math.max(0, Math.min(100, remaining))}%`,
            backgroundColor: `${color}22`,
          }}
        />
      ) : null}
      {remaining !== null ? (
        <>
          <Text
            style={{
              color,
              fontSize: large ? 13 : 11,
              lineHeight: large ? 16 : 13,
              fontWeight: "600",
              fontVariant: ["tabular-nums"] as const,
            }}
          >
            {`${Math.round(remaining)}%`}
          </Text>
          <Text
            style={{
              color: theme.colors.foregroundMuted,
              fontSize: large ? 10 : 9,
              lineHeight: large ? 12 : 10,
              fontWeight: "500",
              fontVariant: ["tabular-nums"] as const,
            }}
          >
            {countdown ?? "\u00A0"}
          </Text>
        </>
      ) : null}
      {remaining !== null ? (
        <View
          style={{
            position: "absolute",
            left: 0,
            bottom: 0,
            height: 2,
            width: `${Math.max(0, Math.min(100, remaining))}%`,
            backgroundColor: color,
          }}
        />
      ) : null}
    </View>
  );
}

export function UsageMatrix({
  theme,
  large = false,
  onOpen,
}: {
  theme: PluginHostProps["theme"];
  large?: boolean;
  onOpen?: () => void;
}) {
  const { rows, updatedAt, error, ready } = useUsageRows();
  const hibernate = useHibernate();
  const now = Date.now();
  const sleeping = hibernate
    .map((item) => {
      const label = PROVIDER_LABELS[item.provider] ?? item.provider;
      const leftPct =
        item.pct === null ? null : Math.max(0, Math.min(100, 100 - item.pct));
      return `${label}${leftPct === null ? "" : ` ${Math.round(leftPct)}%`} · ${remaining(item.wakeAt)}`;
    })
    .filter(Boolean);

  const headerFont = large ? 11 : 9;
  const bodyFont = large ? 12 : 10;
  const labelWidth = large ? 150 : 92;

  const body = (
    <View
      style={{
        backgroundColor: theme.colors.surface1,
        borderColor: theme.colors.border,
        borderWidth: 1,
        borderRadius: 8,
        padding: large ? 14 : 8,
        gap: large ? 7 : 4,
      }}
    >
      <View style={{ flexDirection: "row", alignItems: "baseline", justifyContent: "space-between" }}>
        <Text
          style={{
            color: theme.colors.foregroundMuted,
            fontSize: headerFont,
            fontWeight: "700",
            letterSpacing: 0.6,
          }}
        >
          USAGE · % LEFT
        </Text>
        <Text style={{ color: theme.colors.foregroundMuted, fontSize: headerFont }}>
          {error ? "offline" : updatedAt ? "live" : "loading"}
        </Text>
      </View>

      <View style={{ flexDirection: "row", alignItems: "center", paddingHorizontal: 2 }}>
        <View style={{ width: labelWidth }} />
        {(["5h", "Wk", "Mo"] as const).map((label) => (
          <Text
            key={label}
            style={{
              flex: 1,
              color: theme.colors.foregroundMuted,
              fontSize: headerFont,
              textAlign: "center",
              fontWeight: "600",
            }}
          >
            {label}
          </Text>
        ))}
      </View>

      {rows.length === 0 ? (
        <Text style={{ color: theme.colors.foregroundMuted, fontSize: bodyFont }}>
          {error ? "Usage unavailable" : ready ? "No usage data" : "Loading usage…"}
        </Text>
      ) : (
        rows.map((row) => (
          <View key={row.key} style={{ flexDirection: "row", alignItems: "center" }}>
            <View style={{ width: labelWidth, paddingRight: 4 }}>
              <Text
                numberOfLines={1}
                style={{ color: theme.colors.foreground, fontSize: bodyFont, fontWeight: "600" }}
              >
                {row.label}
              </Text>
              {row.sublabel ? (
                <Text
                  numberOfLines={1}
                  style={{ color: theme.colors.foregroundMuted, fontSize: Math.max(8, bodyFont - 2) }}
                >
                  {row.sublabel}
                </Text>
              ) : null}
            </View>
            {(["5h", "wk", "mo"] as const).map((slot) => (
              <UsageCell
                key={slot}
                cell={row.cells[slot]}
                theme={theme}
                large={large}
                now={now}
              />
            ))}
          </View>
        ))
      )}

      {sleeping.length > 0 ? (
        <Text
          numberOfLines={2}
          style={{
            color: theme.colors.statusWarning,
            fontSize: Math.max(8, bodyFont - 1),
            marginTop: large ? 4 : 1,
          }}
        >
          😴 {sleeping.join("  ·  ")}
        </Text>
      ) : null}
    </View>
  );

  if (!onOpen) return body;
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={`Usage matrix${sleeping.length ? `, hibernating: ${sleeping.join(", ")}` : ""}`}
      onPress={onOpen}
      style={({ pressed }) => ({ opacity: pressed ? 0.75 : 1 })}
    >
      {body}
    </Pressable>
  );
}

export function UsageMatrixItem({ theme, openScreen }: PluginSidebarItemProps) {
  return (
    <UsageMatrix
      theme={theme}
      onOpen={() => openScreen({ screenId: "usage-matrix" })}
    />
  );
}

export function UsageMatrixScreen({ theme, layout }: PluginScreenProps) {
  return (
    <ScrollView
      style={{ flex: 1, backgroundColor: theme.colors.surface0 }}
      contentContainerStyle={{ padding: layout.compact ? 16 : 24, gap: 12 }}
    >
      <Text style={{ color: theme.colors.foreground, fontSize: layout.compact ? 20 : 24, fontWeight: "700" }}>
        Subscription usage
      </Text>
      <UsageMatrix theme={theme} large />
      <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>
        One row per provider and account across connected hosts, one column per window. Each
        percentage is what is left before the limit, green when there is room and red when little
        remains; the time under it is how long until that window resets. Gray cells have no data
        for that window; 😴 marks a hibernate hook currently sleeping. Data refreshes every 60
        seconds.
      </Text>
    </ScrollView>
  );
}
