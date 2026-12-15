export type WindowSlot = "5h" | "wk" | "mo";
export type Tone = "ok" | "warning" | "danger" | "muted";

export type UsageWindow = {
  id: string;
  label: string;
  shortLabel?: string;
  usedPct?: number | null;
  remainingPct?: number | null;
  resetsAt?: string | null;
  durationSeconds?: number;
};

export type UsageReport = {
  status?: string;
  planLabel?: string | null;
  windows?: readonly UsageWindow[];
};

export type ReportEntry = {
  sourceId: string;
  sourceLabel: string;
  account?: { label?: string };
  report?: UsageReport;
};

type ProviderUsageWindow = UsageWindow & {
  tone?: string | null;
};

export type ProviderUsage = {
  providerId: string;
  displayName: string;
  status: string;
  planLabel?: string | null;
  sourceLabel?: string | null;
  windows?: readonly ProviderUsageWindow[];
};

export type HostProviders = {
  providers: readonly ProviderUsage[];
};

export type Cell = {
  remaining: number | null;
  tone: Tone;
  resetsAt: string | null;
};

export type Row = {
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

export const PROVIDER_LABELS: Record<string, string> = {
  claude: "Claude",
  antigravity: "Antigravity",
  omp: "Oh My Pi",
};

const HIDDEN_SOURCES: Record<string, true> = { codex: true };

function providerRank(sourceId: string): number {
  if (sourceId === "claude") return 0;
  if (sourceId === "antigravity") return 1;
  if (sourceId === "omp") return 2;
  return 3;
}

/** Maps a provider's window onto the matrix's three columns using duration first, then names. */
export function slotOf(window: UsageWindow): WindowSlot | null {
  const duration = window.durationSeconds;
  if (typeof duration === "number" && Number.isFinite(duration) && duration > 0) {
    if (duration <= 6 * 3600) return "5h";
    if (duration <= 8 * 86_400) return "wk";
    if (duration <= 45 * 86_400) return "mo";
  }
  const text = `${window.id} ${window.label} ${window.shortLabel ?? ""}`.toLowerCase();
  if (text.includes("month") || text.includes("30-day") || text.includes("30 day") || text.includes("30d")) {
    return "mo";
  }
  if (text.includes("week") || text.includes("7-day") || text.includes("7 day") || text.includes("7d")) {
    return "wk";
  }
  if (
    text.includes("5h") ||
    text.includes("5 hour") ||
    text.includes("five_hour") ||
    text.includes("rolling") ||
    text.includes("session")
  ) {
    return "5h";
  }
  return null;
}

/** Percentage left before the limit, regardless of which field the provider filled. */
export function remainingPctOf(window: UsageWindow): number | null {
  if (typeof window.remainingPct === "number" && Number.isFinite(window.remainingPct)) {
    return Math.max(0, Math.min(100, window.remainingPct));
  }
  if (typeof window.usedPct === "number" && Number.isFinite(window.usedPct)) {
    return Math.max(0, Math.min(100, 100 - window.usedPct));
  }
  return null;
}

function toneOf(remaining: number): Tone {
  if (remaining <= 10) return "danger";
  if (remaining <= 30) return "warning";
  return "ok";
}

function scopedSuffix(window: UsageWindow): string {
  return window.label.replace(/^weekly\s*·\s*/i, "").trim();
}

function usableReport(entry: ReportEntry): UsageReport | null {
  return entry.report?.status === "available" ? entry.report : null;
}

/**
 * Paseo's legacy provider-usage list joins the source label and account label into
 * `displayName` ("Claude (jonasori@gmail.com)"). Split them back apart so row identity
 * and sublabels match what the usage report entries carry.
 */
export function splitProviderDisplayName(
  displayName: string,
  sourceLabel?: string | null,
): { label: string; account?: string } {
  const name = displayName.trim();
  const source = sourceLabel?.trim();
  if (source) {
    const prefix = `${source} (`;
    if (name.startsWith(prefix) && name.endsWith(")")) {
      const account = name.slice(prefix.length, -1).trim();
      return { label: source, ...(account ? { account } : {}) };
    }
    return { label: source };
  }
  if (name.endsWith(")")) {
    const index = name.lastIndexOf(" (");
    if (index > 0) {
      const label = name.slice(0, index).trim();
      const account = name.slice(index + 2, -1).trim();
      if (label) return { label, ...(account ? { account } : {}) };
    }
  }
  return { label: name };
}

export function entriesFromProviderUsage(providers: readonly ProviderUsage[]): ReportEntry[] {
  return providers
    .filter((provider) => !HIDDEN_SOURCES[provider.providerId])
    .map((provider) => {
      const { label, account } = splitProviderDisplayName(
        provider.displayName,
        provider.sourceLabel,
      );
      return {
        sourceId: provider.providerId,
        sourceLabel: label,
        ...(account ? { account: { label: account } } : {}),
        report: {
          status: provider.status,
          planLabel: provider.planLabel ?? null,
          windows: provider.windows ?? [],
        },
      };
    });
}

export function providerUsageKey(provider: ProviderUsage): string {
  return `${provider.providerId}\u0000${provider.displayName}`;
}

/** Keep the last available reading for an account while a refresh reports an error. */
export function mergeProviderUsages(
  previous: readonly ProviderUsage[],
  incoming: readonly ProviderUsage[],
): ProviderUsage[] {
  if (incoming.length === 0) return [...previous];
  const priorAvailable = new Map<string, ProviderUsage>();
  for (const provider of previous) {
    if (provider.status === "available") {
      priorAvailable.set(providerUsageKey(provider), provider);
    }
  }
  return incoming.map((provider) => {
    if (provider.status === "available") return provider;
    return priorAvailable.get(providerUsageKey(provider)) ?? provider;
  });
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

/** One row per provider/account and one cell per time window, in % remaining. */
export function buildRows(reports: readonly ReportEntry[]): Row[] {
  const rows = new Map<string, Row>();

  for (const entry of reports) {
    const report = usableReport(entry);
    if (!report) continue;
    for (const window of report.windows ?? []) {
      const slot = slotOf(window);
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
      if (row.cells[slot].remaining === null) {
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

/**
 * Merge every host's providers into one matrix. Hosts are processed in sorted id order,
 * so rows and the winning value for duplicate accounts stay stable across surfaces.
 */
export function buildRowsFromHosts(
  hosts: Readonly<Record<string, HostProviders>>,
  hostIds?: readonly string[],
): Row[] {
  const ids = [...(hostIds ?? Object.keys(hosts))].sort();
  const entries = ids.flatMap((id) =>
    entriesFromProviderUsage(hosts[id]?.providers ?? []),
  );
  return buildRows(entries);
}
