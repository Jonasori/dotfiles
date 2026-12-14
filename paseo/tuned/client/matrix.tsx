import {
  useRpc,
  type PluginHostProps,
  type PluginScreenProps,
  type PluginSidebarItemProps,
} from "@getpaseo/plugin/client";
import { useEffect, useMemo, useSyncExternalStore } from "react";
import { Pressable, ScrollView, Text, View } from "react-native";
import { snapshotRpc } from "../shared/snapshot";

type WindowSlot = "5h" | "wk" | "mo";
type Tone = "ok" | "warning" | "danger" | "muted";

type UsageWindow = {
  id: string;
  label: string;
  shortLabel?: string;
  usedPct?: number | null;
  remainingPct?: number | null;
  resetsAt?: string | null;
};

type UsageReport = {
  status?: string;
  planLabel?: string;
  windows?: UsageWindow[];
};

type ReportEntry = {
  id: string;
  sourceId: string;
  sourceLabel: string;
  account?: { label?: string };
  report?: UsageReport;
  lastSuccessful?: { fetchedAt?: string; report?: UsageReport };
};

type HibernateStatusItem = {
  provider: string;
  wakeAt: number | null;
  pct: number | null;
  pid: number | null;
};

type Cell = {
  remaining: number | null;
  tone: Tone;
  resetsAt: string | null;
};

type Row = {
  key: string;
  sourceId: string;
  label: string;
  sublabel?: string;
  cells: Record<WindowSlot, Cell>;
};

const EMPTY_CELLS: Record<WindowSlot, Cell> = {
  "5h": { remaining: null, tone: "muted", resetsAt: null },
  wk: { remaining: null, tone: "muted", resetsAt: null },
  mo: { remaining: null, tone: "muted", resetsAt: null },
};

const PROVIDER_LABELS: Record<string, string> = {
  claude: "Claude",
  antigravity: "Antigravity",
  omp: "Oh My Pi",
};

function providerRank(sourceId: string): number {
  if (sourceId === "claude") return 0;
  if (sourceId === "antigravity") return 1;
  if (sourceId === "omp") return 2;
  return 3;
}

function slotOf(windowId: string): WindowSlot | null {
  const id = windowId.toLowerCase();
  if (id.includes("month")) return "mo";
  if (id.includes("week") || id.includes("7d")) return "wk";
  if (id.includes("5h") || id.includes("five_hour") || id.includes("rolling")) return "5h";
  return null;
}

function remainingPctOf(window: UsageWindow): number | null {
  if (typeof window.remainingPct === "number") return window.remainingPct;
  if (typeof window.usedPct === "number") return 100 - window.usedPct;
  return null;
}

function toneOf(remaining: number): Tone {
  if (remaining <= 10) return "danger";
  if (remaining <= 30) return "warning";
  return "ok";
}

function scopedSuffix(window: UsageWindow): string {
  if (window.id.startsWith("weekly_model_")) {
    return window.label.replace(/^weekly\s*·\s*/i, "").trim();
  }
  return window.label.replace(/^weekly\s*·\s*/i, "").trim();
}

function usableReport(entry: ReportEntry): UsageReport | null {
  if (entry.report?.status === "available") return entry.report;
  if (entry.lastSuccessful?.report?.status === "available") return entry.lastSuccessful.report;
  return null;
}

function rowIdentity(
  entry: ReportEntry,
  window: UsageWindow,
): { key: string; label: string; sublabel?: string } {
  const sourceId = entry.sourceId;
  const account = entry.account?.label?.trim();
  const plan = usableReport(entry)?.planLabel?.trim();
  const source = entry.sourceLabel || PROVIDER_LABELS[sourceId] || sourceId;

  if (sourceId === "antigravity") {
    const prefix = window.id.startsWith("gemini")
      ? "gemini"
      : window.id.startsWith("3p")
        ? "3p"
        : "other";
    return {
      key: `${sourceId}:${prefix}`,
      label: "Antigravity",
      sublabel: prefix === "gemini" ? "Gemini" : prefix === "3p" ? "Claude/GPT" : "other",
    };
  }

  if (window.id.startsWith("weekly_") && window.id !== "weekly") {
    return {
      key: `${sourceId}:${window.id}`,
      label: source,
      sublabel: scopedSuffix(window) || "scoped",
    };
  }

  const sublabel = sourceId === "claude" ? (plan ?? account) : account;
  return {
    key: `${sourceId}:${account ?? "default"}`,
    label: source,
    ...(sublabel && sublabel !== source ? { sublabel } : {}),
  };
}

/** One row per provider/account and one cell per unscoped time window. */
export function buildRows(reports: readonly ReportEntry[]): Row[] {
  const rows = new Map<string, Row>();

  for (const entry of reports) {
    const report = usableReport(entry);
    if (!report) continue;
    for (const window of report.windows ?? []) {
      const slot = slotOf(window.id);
      if (!slot) continue;
      const remaining = remainingPctOf(window);
      if (remaining === null) continue;
      const identity = rowIdentity(entry, window);
      const row =
        rows.get(identity.key) ??
        ({
          key: identity.key,
          sourceId: entry.sourceId,
          label: identity.label,
          ...(identity.sublabel ? { sublabel: identity.sublabel } : {}),
          cells: { ...EMPTY_CELLS },
        } satisfies Row);
      const current = row.cells[slot];
      // Prefer the unscoped window when both shapes describe the same cell.
      if (current.remaining === null || window.id !== "weekly") {
        row.cells[slot] = {
          remaining,
          tone: toneOf(remaining),
          resetsAt: window.resetsAt ?? null,
        };
      }
      rows.set(identity.key, row);
    }
  }

  return [...rows.values()].sort((left, right) => {
    const rank = providerRank(left.sourceId) - providerRank(right.sourceId);
    if (rank !== 0) return rank;
    return `${left.label} ${left.sublabel ?? ""}`.localeCompare(
      `${right.label} ${right.sublabel ?? ""}`,
    );
  });
}

type SnapshotState = {
  reports: ReportEntry[];
  hibernate: HibernateStatusItem[];
  updatedAt: number | null;
  error: string | null;
};

type SnapshotCall = (input: {}) => Promise<{
  reports: unknown;
  hibernate: HibernateStatusItem[];
  error: string | null;
}>;

const INITIAL_SNAPSHOT: SnapshotState = {
  reports: [],
  hibernate: [],
  updatedAt: null,
  error: null,
};

let snapshotState: SnapshotState = INITIAL_SNAPSHOT;
const snapshotListeners = new Set<() => void>();
let stopTimer: (() => void) | null = null;
let pollUsers = 0;
let pollInFlight: Promise<void> | null = null;

function updateSnapshot(next: SnapshotState): void {
  snapshotState = next;
  for (const listener of snapshotListeners) listener();
}

function subscribeSnapshot(listener: () => void): () => void {
  snapshotListeners.add(listener);
  return () => {
    snapshotListeners.delete(listener);
  };
}

function loadSnapshot(call: SnapshotCall): Promise<void> {
  if (pollInFlight) return pollInFlight;
  pollInFlight = (async () => {
    try {
      const result = await call({});
      const incoming = result.reports as ReportEntry[];
      const reports = incoming.length > 0 ? incoming : snapshotState.reports;
      updateSnapshot({
        reports,
        hibernate: result.hibernate,
        updatedAt: result.error ? snapshotState.updatedAt : Date.now(),
        error: result.error,
      });
    } catch (cause) {
      updateSnapshot({
        ...snapshotState,
        error: cause instanceof Error ? cause.message : String(cause),
      });
    } finally {
      pollInFlight = null;
    }
  })();
  return pollInFlight;
}

function startPolling(call: SnapshotCall): () => void {
  pollUsers += 1;
  if (pollUsers === 1) {
    void loadSnapshot(call);
    const timer = setInterval(() => void loadSnapshot(call), 60_000);
    stopTimer = () => clearInterval(timer);
  }
  return () => {
    pollUsers -= 1;
    if (pollUsers === 0 && stopTimer !== null) {
      stopTimer();
      stopTimer = null;
    }
  };
}

function useSnapshot(): {
  rows: Row[];
  hibernate: HibernateStatusItem[];
  updatedAt: number | null;
  error: string | null;
} {
  const call = useRpc(snapshotRpc);
  const state = useSyncExternalStore(
    subscribeSnapshot,
    () => snapshotState,
    () => snapshotState,
  );

  useEffect(() => startPolling(call), [call]);

  return {
    rows: useMemo(() => buildRows(state.reports), [state.reports]),
    hibernate: state.hibernate,
    updatedAt: state.updatedAt,
    error: state.error,
  };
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
  const { rows, hibernate, updatedAt, error } = useSnapshot();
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
          USAGE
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
          {error ? "Usage unavailable" : "Loading usage…"}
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
        One row per provider and account, one column per window. Each percentage is what is left
        before the limit, green when there is room and red when little remains; the time under it
        is how long until that window resets. Gray cells have no data for that window; 😴 marks a
        hibernate hook currently sleeping. Data refreshes every 60 seconds.
      </Text>
    </ScrollView>
  );
}
