# Paseo Tuned

One Paseo plugin for the surfaces we actually use:

- **Usage matrix** — sidebar footer and a larger screen. One row per provider/account, one column per window (5h / Wk / Mo), showing percentage remaining until the limit with a countdown under each percentage to the window's reset. Cells and bars are green when there is room, amber or red as it runs low. Gray cells have no data. Refreshes `paseo usage ls --json --refresh` every five minutes and keeps the last good snapshot when a refresh fails; hibernate hooks show as a 😴 line.
- **Workflowz** — OMP composer toggle that inserts the `workflowz` trigger at the start of the prompt. Paseo has no send-transform hook, so this is best-effort: the visible prompt must still be sent.
- **Workspace titles** — Paseo leaves imported and some newly created workspaces untitled (`title: null`), so the sidebar falls back to the branch (`main`). The client bundle watches untitled single-chat workspaces live across every connected host — including newly added hosts that do not have `paseo-tuned` installed — and fills `workspace.title` from the chat title. On hosts where `paseo-tuned` is also installed server-side, `agent.open.before`, `agent.turn.after`, and startup reconciliation read native transcript titles (Claude `custom-title` / `ai-title`, OMP `title` / `session_info`) and upgrade provisional agent titles when a richer transcript title exists. User-set titles are untouched, and a title cleared after an automatic fill stays cleared.
- **No duplicate active sessions** — `agent.open.before` wraps Claude and OMP launches with `bin/guard.mjs`. If an imported or resumed native session still has an active CLI owner (`~/.claude/sessions/*.json` for Claude, open transcript file via `lsof` for OMP), the wrapper refuses the launch instead of starting a second copy. Close the CLI first, then import/resume.

The plugin is host-side. Install it on a Paseo host, not on a client-only machine:

```bash
~/dotfiles/paseo/install-plugin.sh
```

`bootstrap.sh` calls the same script. Clients still need to allow **Paseo Tuned** once per host.

Source is kept here so a dotfiles pull installs it on other machines. `node_modules` is ignored; run `bun install && bun run typecheck` here only for local checks.
