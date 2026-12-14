export const AUTO_TITLE_MARKER = "paseo-tuned.chatTitleApplied";
export const AUTO_TITLE_VALUE = "paseo-tuned.chatTitleValue";

export function nonEmpty(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

export function hasAppliedMarker(
  metadata: Readonly<Record<string, unknown>> | null | undefined,
): boolean {
  const marker = metadata?.[AUTO_TITLE_MARKER];
  return marker === true || marker === "agent" || marker === "transcript";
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
