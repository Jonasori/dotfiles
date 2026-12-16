# Paseo Tuned

One Paseo plugin for the surfaces we actually use:

- **Usage matrix** — sidebar footer and a larger screen. Reads every connected host's usage reports through Paseo's client API and merges them into one row per provider/account across hosts, one column per window (5h / Wk / Mo), always as percentage remaining until the limit with a countdown under each percentage to the window's reset. On hosts where `paseo-tuned` is installed, the server forces Paseo's manual usage sources (Antigravity) to refresh every 5 minutes; automatic sources work on hosts without it. Cells and bars blend continuously from green through amber to red as remaining drops. Gray cells have no data. Refreshes every 60 seconds and keeps the last good reading per host when a refresh fails; hibernate hooks show as a 😴 line.
- **Workflowz** — OMP composer toggle that inserts the `workflowz` trigger at the start of the prompt. Paseo has no send-transform hook, so this is best-effort: the visible prompt must still be sent.
- **Workspace titles** — Paseo's sidebar shows `workspace.title`, which is disconnected from `/rename` (Claude/OMP handle `/rename` inside the session and never update `workspace.title`) and left empty on imports (`main`). The client bundle watches active single-chat workspaces across every connected host — including remote hosts without `paseo-tuned` installed — to propagate `/rename <name>` / `/name <name>` from the agent timeline onto `workspace.title` (replacing Paseo's auto-generated default title while preserving subsequent manual Paseo UI renames) and to fill untitled workspaces from the chat title. On hosts where `paseo-tuned` is also installed server-side, `agent.open.before`, `agent.turn.after`, and startup reconciliation read native transcript titles (`custom-title` / `ai-title` / OMP `title`) and apply or upgrade them the same way.
- **No duplicate active sessions** — `agent.open.before` wraps Claude and OMP launches with `bin/guard.mjs`. If an imported or resumed native session still has an active CLI owner (`~/.claude/sessions/*.json` for Claude, open transcript file via `lsof` for OMP), the wrapper refuses the launch instead of starting a second copy. Close the CLI first, then import/resume.

The plugin is host-side. Install it on a Paseo host, not on a client-only machine:

```bash
~/dotfiles/paseo/install-plugin.sh
```

`bootstrap.sh` calls the same script. Clients still need to allow **Paseo Tuned** once per host.

Source is kept here so a dotfiles pull installs it on other machines. `node_modules` is ignored; run `bun install && bun run typecheck` here only for local checks.
