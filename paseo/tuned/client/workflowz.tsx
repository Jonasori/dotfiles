import { useComposer } from "@getpaseo/plugin/client";
import { Toggle } from "@getpaseo/plugin/client/ui";
import { useCallback, useEffect } from "react";

const META_KEY = "paseo-workflowz.enabled";
const TRIGGER = /^\s*workflowz\b[:\s-]*/i;
const ANYWHERE = /\bworkflowz\b/i;

function hasTrigger(prompt: string): boolean {
  return ANYWHERE.test(prompt);
}

function withoutTrigger(prompt: string): string {
  return prompt.replace(TRIGGER, "");
}

/**
 * A composer control like Ultracode, but for OMP's message keyword. While the
 * toggle is on, the composer keeps `workflowz` at the front of the prompt, so
 * every following message still triggers the deterministic workpool path.
 */
export function WorkflowzToggle() {
  const composer = useComposer();
  const supported = composer.agent.provider === "omp";
  const enabled = supported && (composer.agent.metadata[META_KEY] === true || hasTrigger(composer.prompt));

  useEffect(() => {
    if (!enabled) return;
    if (hasTrigger(composer.prompt)) return;
    // A slash command is not a task prompt; let it run untouched.
    if (composer.prompt.trimStart().startsWith("/")) return;
    try {
      composer.setPrompt(`workflowz\n${composer.prompt}`);
    } catch {
      // The New-workspace composer is locked while its agent is being created.
    }
  }, [composer, composer.prompt, enabled]);

  const change = useCallback(
    async ({ value }: { value: boolean }) => {
      await composer.setMetadata({ [META_KEY]: value ? true : null });
      if (!supported) return;
      if (value) {
        if (!hasTrigger(composer.prompt) && !composer.prompt.trimStart().startsWith("/")) {
          const next = `workflowz\n${composer.prompt}`;
          composer.setPrompt(next);
          await composer.focus({ selection: { start: next.length, end: next.length } });
        }
        return;
      }
      const next = withoutTrigger(composer.prompt);
      if (next !== composer.prompt) composer.setPrompt(next);
    },
    [composer, supported],
  );

  return (
    <Toggle
      title={supported ? "Workflowz" : "Workflowz (OMP only)"}
      icon="Workflow"
      value={enabled}
      disabled={!supported}
      onValueChange={change}
    />
  );
}
