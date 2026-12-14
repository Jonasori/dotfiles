export const AUTO_TITLE_MARKER = "paseo-tuned.chatTitleApplied";
export const AUTO_TITLE_VALUE = "paseo-tuned.chatTitleValue";
export const RENAME_SEQ_MARKER = "paseo-tuned.renameSeq";
export const CUSTOM_TITLE_MARKER = "paseo-tuned.customTitleApplied";

const RENAME_COMMAND_PATTERN = /^\/(?:rename|name)(?:\s+(.+))?$/i;
const SESSION_RENAMED_PATTERN = /^Session renamed to:\s*(.+)$/i;

export interface TimelineRenameEntry {
  seqStart: number;
  item: {
    type: string;
    text?: string;
  };
}

export interface TimelineRename {
  title: string;
  seq: number;
}

export function nonEmpty(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

export function hasAppliedMarker(
  metadata: Readonly<Record<string, unknown>> | null | undefined,
): boolean {
  const marker = metadata?.[AUTO_TITLE_MARKER];
  return marker === true || marker === "agent" || marker === "transcript" || marker === "rename";
}

/**
 * True when the workspace still holds the provisional title applied from
 * `agent.title`, so a host-side transcript reader can upgrade it to a richer
 * native title without overwriting a user rename.
 */
export function canUpgradeAgentTitle(
  title: string | null | undefined,
  metadata: Readonly<Record<string, unknown>> | null | undefined,
): boolean {
  if (metadata?.[AUTO_TITLE_MARKER] !== "agent") return false;
  const current = nonEmpty(title);
  const applied = nonEmpty(metadata[AUTO_TITLE_VALUE]);
  return current !== null && applied !== null && current === applied;
}

function firstLine(text: string): string | null {
  const trimmed = text.trim();
  if (!trimmed || trimmed.includes("\n") || trimmed.includes("\r")) return null;
  return trimmed;
}

export function parseRenameCommand(text: string): string | null {
  const line = firstLine(text);
  if (!line) return null;
  const match = RENAME_COMMAND_PATTERN.exec(line);
  return match?.[1] ? nonEmpty(match[1]) : null;
}

export function parseRenameConfirmation(text: string): string | null {
  const line = firstLine(text);
  if (!line) return null;
  const match = SESSION_RENAMED_PATTERN.exec(line);
  return match?.[1] ? nonEmpty(match[1]) : null;
}

/**
 * Finds the most recent `/rename <title>` (or `/name <title>` / Claude's
 * `Session renamed to: <title>` confirmation) in a timeline page.
 * When a confirmation immediately repeats the same title as the preceding
 * `/rename` command, the command's `seqStart` is kept so the pair produces one
 * stable key.
 */
export function extractLatestTimelineRename(
  entries: readonly TimelineRenameEntry[],
): TimelineRename | null {
  const ordered = [...entries].sort((left, right) => left.seqStart - right.seqStart);
  let latest: TimelineRename | null = null;
  for (const entry of ordered) {
    if (entry.item.type === "user_message" && typeof entry.item.text === "string") {
      const title = parseRenameCommand(entry.item.text);
      if (title) latest = { title, seq: entry.seqStart };
      continue;
    }
    if (entry.item.type === "assistant_message" && typeof entry.item.text === "string") {
      const title = parseRenameConfirmation(entry.item.text);
      if (title && latest?.title !== title) {
        latest = { title, seq: entry.seqStart };
      }
    }
  }
  return latest;
}

export function renameKey(agentId: string, seq: number): string {
  return `${agentId}:${seq}`;
}
