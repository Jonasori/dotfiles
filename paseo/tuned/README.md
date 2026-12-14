# Paseo Tuned

One Paseo plugin for the surfaces we actually use:

- **Usage matrix** — sidebar footer and a larger screen. One row per provider/account, one column per window (5h / Wk / Mo), colored cells and bars. Refreshes `paseo usage ls --json --refresh` every five minutes; hibernate hooks show as a 😴 line.
- **Workflowz** — OMP composer toggle that inserts the `workflowz` trigger at the start of the prompt. Paseo has no send-transform hook, so this is best-effort: the visible prompt must still be sent.
 - **Imported workspace titles** — Paseo's importer creates a new workspace with no title, so the sidebar falls back to the branch (`main`). On an import the plugin waits for the imported agent to register, reads the provider's chat title (Claude `custom-title` / `ai-title`, or OMP's `title` line), and sets the workspace title. Existing workspaces are not touched.
- **No duplicate active sessions** — `agent.open.before` wraps Claude and OMP launches with `bin/guard.mjs`. If an imported or resumed native session still has an active CLI owner (`~/.claude/sessions/*.json` for Claude, open transcript file via `lsof` for OMP), the wrapper refuses the launch instead of starting a second copy. Close the CLI first, then import/resume.

The plugin is host-side. Install it on a Paseo host, not on a client-only machine:

```bash
~/dotfiles/paseo/install-plugin.sh
```

`bootstrap.sh` calls the same script. Clients still need to allow **Paseo Tuned** once per host.

Source is kept here so a dotfiles pull installs it on other machines. `node_modules` is ignored; run `bun install && bun run typecheck` here only for local checks.
