import {
  useRpc,
  type PluginHostProps,
  type PluginScreenProps,
  type PluginSidebarItemProps,
} from "@getpaseo/plugin/client";
import { useEffect, useMemo, useState } from "react";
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
  tone?: string;
};

type ReportEntry = {
  id: string;
  sourceId: string;
  sourceLabel: string;
  account?: { label?: string };
  report?: {
    status?: string;
    planLabel?: string;
    windows?: UsageWindow[];
  };
};

type HibernateStatusItem = {
  provider: string;
  wakeAt: number | null;
  pct: number | null;
  pid: number | null;
};

type Cell = {
  pct: number | null;
  tone: Tone;
};

type Row = {
  key: string;
  sourceId: string;
  label: string;
  sublabel?: string;
  cells: Record<WindowSlot, Cell>;
};

const EMPTY_CELLS: Record<WindowSlot, Cell> = {
  "5h": { pct: null, tone: "muted" },
  wk: { pct: null, tone: "muted" },
  mo: { pct: null, tone: "muted" },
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

function usedPctOf(window: UsageWindow): number | null {
  if (typeof window.usedPct === "number") return window.usedPct;
  if (typeof window.remainingPct === "number") return 100 - window.remainingPct;
  return null;
}

function toneOf(window: UsageWindow, pct: number): Tone {
  if (window.tone === "ok" || window.tone === "warning" || window.tone === "danger") {
    return window.tone;
  }
  if (pct >= 90) return "danger";
  if (pct >= 70) return "warning";
  return "ok";
}

function scopedSuffix(window: UsageWindow): string {
  if (window.id.startsWith("weekly_model_")) {
    return window.label.replace(/^weekly\s*·\s*/i, "").trim();
  }
  return window.label.replace(/^weekly\s*·\s*/i, "").trim();
}

function rowIdentity(
  entry: ReportEntry,
  window: UsageWindow,
): { key: string; label: string; sublabel?: string } {
  const sourceId = entry.sourceId;
  const account = entry.account?.label?.trim();
  const plan = entry.report?.planLabel?.trim();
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
    if (entry.report?.status !== "available") continue;
    for (const window of entry.report.windows ?? []) {
      const slot = slotOf(window.id);
      if (!slot) continue;
      const pct = usedPctOf(window);
      if (pct === null) continue;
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
      if (current.pct === null || window.id !== "weekly") {
        row.cells[slot] = { pct, tone: toneOf(window, pct) };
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

function useSnapshot(): {
  rows: Row[];
  hibernate: HibernateStatusItem[];
  updatedAt: number | null;
  error: string | null;
} {
  const call = useRpc(snapshotRpc);
  const [reports, setReports] = useState<ReportEntry[]>([]);
  const [hibernate, setHibernate] = useState<HibernateStatusItem[]>([]);
  const [updatedAt, setUpdatedAt] = useState<number | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let alive = true;
    const load = async () => {
      try {
        const result = await call({});
        if (!alive) return;
        setReports(result.reports as unknown as ReportEntry[]);
        setHibernate(result.hibernate);
        setUpdatedAt(Date.now());
        setError(result.error);
      } catch (cause) {
        if (!alive) return;
        setError(cause instanceof Error ? cause.message : String(cause));
      }
    };
    void load();
    const timer = setInterval(() => void load(), 60_000);
    return () => {
      alive = false;
      clearInterval(timer);
    };
  }, [call]);

  return { rows: useMemo(() => buildRows(reports), [reports]), hibernate, updatedAt, error };
}

function remaining(wakeAt: number | null): string {
  if (wakeAt === null) return "";
  const ms = Math.max(0, wakeAt * 1000 - Date.now());
  const hours = Math.floor(ms / 3_600_000);
  const minutes = Math.ceil((ms % 3_600_000) / 60_000);
  if (hours > 0) return `${hours}h ${minutes}m`;
  return `${minutes}m`;
}

function UsageCell({
  cell,
  theme,
  large,
}: {
  cell: Cell;
  theme: PluginHostProps["theme"];
  large: boolean;
}) {
  const pct = cell.pct;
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
        height: large ? 28 : 20,
        marginHorizontal: 2,
        borderRadius: 4,
        backgroundColor: theme.colors.surface2,
        borderWidth: 1,
        borderColor: pct === null ? theme.colors.border : color,
        overflow: "hidden",
        justifyContent: "center",
        alignItems: "center",
      }}
    >
      {pct !== null ? (
        <View
          style={{
            position: "absolute",
            left: 0,
            bottom: 0,
            top: 0,
            width: `${Math.max(0, Math.min(100, pct))}%`,
            backgroundColor: `${color}22`,
          }}
        />
      ) : null}
      <Text
        style={{
          color: pct === null ? theme.colors.foregroundMuted : color,
          fontSize: large ? 12 : 10,
          fontWeight: "600",
          fontVariant: ["tabular-nums"] as const,
        }}
      >
        {pct === null ? "—" : `${Math.round(pct)}%`}
      </Text>
      {pct !== null ? (
        <View
          style={{
            position: "absolute",
            left: 0,
            bottom: 0,
            height: 2,
            width: `${Math.max(0, Math.min(100, pct))}%`,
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
  const sleeping = hibernate
    .map((item) => {
      const label = PROVIDER_LABELS[item.provider] ?? item.provider;
      return `${label} ${Math.round(item.pct ?? 0)}% · ${remaining(item.wakeAt)}`;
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
        gap: large ? 6 : 3,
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
              <UsageCell key={slot} cell={row.cells[slot]} theme={theme} large={large} />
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
        One row per provider and account, one column per window. The bar and color track used
        percentage; 😴 marks a hibernate hook currently sleeping. Data refreshes every 60 seconds.
      </Text>
    </ScrollView>
  );
}
