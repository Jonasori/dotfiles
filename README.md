# dotfiles

Cross-platform config for macOS and Linux (Arch/Omarchy). Symlinked via `bootstrap.sh`.

## Install

```bash
git clone --recurse-submodules https://github.com/Jonasori/dotfiles ~/dotfiles
cd ~/dotfiles && ./bootstrap.sh
```

Re-run `bootstrap.sh` any time new files are added — it's idempotent.

---

## Conventions — Read Before Changing Anything

### Paths in settings.json: `$HOME` in commands, but NOT in `env`

This file is shared across machines with different usernames, so never hardcode
`/Users/example/` or `/home/example/`.

`$HOME` works in **`command`** strings — Claude Code runs those through a shell,
which expands it:
```json
"command": "bun $HOME/dotfiles/claude/statusline/statusline.ts"   // ✅ expands
```

`$HOME` does **NOT** work in the **`env`** block. Those values are passed to
child processes verbatim — the shell never sees them, so `$HOME` stays literal.
A consumer that treats the value as a path then creates a relative directory
named `$HOME` in its working directory (this happened — stray `$HOME/` dirs
appeared in every project folder).

**Don't do this:**
```json
"env": { "SOME_DIR": "$HOME/.cache/thing" }   // ❌ literal "$HOME", spawns stray dirs
```
Either omit the path env var entirely and let the consumer fall back to a
`$HOME`-based default, or expand a leading `$HOME`/`${HOME}`/`~` inside the
consumer (see `expandHome` in `claude/statusline/refresh.ts`).

### Claude Code config is deliberately minimal

Keep configuration focused on the installed hooks and skills. Prefer a plugin or
a plain script when adding functionality.

### OMP hibernation

`omp/agent/extensions/hibernate.ts` applies the same 5-hour hibernation to OMP.
Before each tool call it reads the active subscription account's usage through
OMP's auth service; no status-line file, credential export, or `omp usage`
subprocess is involved. At `HIBERNATE_PCT` it holds the pending tool until the
window resets, shows a countdown in OMP's native footer, and then resumes. It
uses the same `HIBERNATE_OFF`, `HIBERNATE_PCT`, `HIBERNATE_BUFFER_SEC`,
`HIBERNATE_MAX_SLEEP_SEC`, and `HIBERNATE_STALE_SEC` variables and defaults as
Claude Code. Usage errors and credentials without a durable account id fail open;
the extension never guesses which account a report belongs to.

`bootstrap.sh` links the extension into `~/.omp/agent/extensions` and sets
`extensionHandlers.toolCallTimeoutMs` to 18000000ms, above the 17700s maximum
sleep. OMP ignores `~/.claude`, so `bootstrap.sh` also links `claude/skills`
into `~/.omp/agent/skills`; both agents then share one skill tree, with no
per-skill symlinks to maintain. Restart existing OMP sessions after
installation; already-running processes do not import new extensions. Run the
focused checks with `bun test omp/agent/extensions/tests/hibernate.test.ts`.

### OMP settings

`omp/agent/config.yml` is the shared settings file, symlinked to
`~/.omp/agent/config.yml`. OMP rewrites that file whenever a setting changes, so
`bootstrap.sh` marks it skip-worktree for the same reason as `claude/settings.json`:
tool-made edits stay out of the tree, and an intentional change needs
`git update-index --no-skip-worktree omp/agent/config.yml` first.

### OMP status line

OMP has a native, configurable status line; `omp/agent/config.yml` sets
`composer.shape: claude` so the right group rides the rule above the prompt and
the left group renders below it. The right group carries the OpenCode Go
subscription windows — 5-hour, weekly, and monthly — followed by context and
the clock; the left group carries the model, mode, working directory, git
branch, and PR. The `usage` segment reads the active model provider's limits
through OMP's auth service, so it needs no external command, credential export,
or `omp usage` subprocess. `statusLine.preset: custom` is required for the
explicit segment lists; OMP's stock presets do not combine this layout.

OMP refreshes the usage segment on its normal five-minute cache cycle. With
multiple OpenCode Go keys, the native segment can show the first key that
reports successfully rather than the key serving the current request;
`hibernate.ts` still reads the session's active credential.

### The status line is self-contained

`claude/statusline/` is a standalone Bun script that needs only `bun` and
`git`. It caches to `~/.cache/claude-statusline/` and is
configured entirely through environment variables — see its README. Run
`claude/statusline/test.sh` after changing it.

`hibernate.hook.ts` lives in that same directory rather than a `hooks/` dir
because it is not independent of the status line: it pauses the session near the
5-hour usage limit, and the only source for that percentage is the native
`rate_limits` block, which Claude Code hands to the status line and to nothing
else. `statusline.ts` republishes it to `/tmp` for the hook to read. Change one,
check the other. It needs `bun`.

Both are referenced by absolute path in `settings.json`, so unlike the other
Claude files they are **not** symlinked by `bootstrap.sh`.

### Antigravity

`bootstrap.sh` links `claude/skills` into `~/.gemini/config/skills`,
`antigravity/hooks.json` into `~/.gemini/config/hooks.json`, and
`antigravity/cli/settings.json` into `~/.gemini/antigravity-cli/settings.json`
(marked `skip-worktree` since `agy` rewrites it on `/config` changes).
`bin/sync-agent-wrappers` links `AGENTS.md` into `~/.gemini/AGENTS.md`.
Antigravity caps individual rule files at 24,000 bytes, so keep `AGENTS.md`
under that limit.

`antigravity/hibernate.hook.ts` applies the same 5-hour hibernation via a
`PreInvocation` hook (`timeout: 18000s`) for both `gemini-5h` and `3p-5h`
buckets, using the same `HIBERNATE_*` env vars and defaults as Claude Code and
OMP, and `antigravity/hooks.json` also rings `claude/hooks/DockBadgeBell.hook.sh`
on `Stop`. In `agy`, `antigravity/statusline.ts` renders the same responsive
4-mode status bar as Claude Code (reusing `claude/statusline/git.ts` and
`refresh.ts` for git, location, weather, and quotes), includes a `CONFIRM`
badge, slash-command reminders (`/boost`, `/goal`, `/swarm`, `/teamwork`,
`/run-workflow`, `/plan`, `/grill-me`, `/effort`), republishes native `quota`
JSON to `/tmp/agy-statusline-usage-$USER.json`, and displays the `HIBERNATING`
countdown banner while sleeping. `antigravity/title.ts` sets the terminal tab
title from workspace, conversation title, agent state, and hibernation state.
In headless runs or the Antigravity App, the hibernate hook falls back to a
throttled `agy usage --json` call. Run the focused checks with
`bun test antigravity/tests/hibernate.test.ts`.

### Paseo tuning plugin

`paseo/tuned/` is the single Paseo plugin: sidebar usage matrix plus the OMP
Workflowz composer toggle. It is not symlinked into `~/.paseo`; `bootstrap.sh`
runs `paseo/install-plugin.sh`, which installs or reloads it from the dotfiles
path into the local Paseo daemon and enables plugins if needed.

The plugin is host-side. A client-only machine — including a work laptop after
Settings → host → **Remove localhost connection** — has no local Paseo daemon,
so `install-plugin.sh` skips it. Use the web app on such a machine and connect
to the Mac/khazad hosts; they serve the plugin. Clients allow **Paseo Tuned**
once per host.

If you change the plugin, run `bun install && bun run typecheck` in
`paseo/tuned/` and re-run `bootstrap.sh` (or `paseo/install-plugin.sh`).

### Bootstrap wires the symlinks

`settings.json`, `keybindings.json`, `commands/`, `hooks/`, and `skills/` are
symlinks into this repo. If you add a new file or directory that needs to be
available at `~/.claude/`, add a `link`/`linkdir` line to `bootstrap.sh` and
re-run it.

Agent instruction files are the exception. `~/.claude/CLAUDE.md`,
`~/.codex/AGENTS.md`, `~/.pi/agent/AGENTS.md`, `~/.pi/agent/APPEND_SYSTEM.md`,
`~/.omp/agent/AGENTS.md`, and `~/.gemini/AGENTS.md` belong to
`bin/sync-agent-wrappers`, which `bootstrap.sh` calls; adding `link` lines for
them here makes the two scripts fight.

### Model preference is hidden from git

`claude/settings.json` and `pi/agent/settings.json` are symlinks into this repo,
and both tools rewrite them when you switch model — Claude Code via `/model`, pi
via Ctrl+S in `/model` or `/thinking`. Neither tool has a machine-local settings
layer that could absorb the write: pi has only global and project scopes, and
Claude Code's gitignored `.claude/settings.local.json` is project-scoped, not
user-scoped. So `bootstrap.sh` sets `skip-worktree` on both to keep the tree
clean.

The trade is that your own intentional edits to those two files are invisible to
`git status` too. Make a file visible before editing it, then commit:

```bash
git update-index --no-skip-worktree claude/settings.json
```

`skip-worktree` is per-clone state, so a new machine needs `bootstrap.sh` to
re-apply it. Check what is currently hidden with `git ls-files -v | grep '^S'`.
A pull that needs to update one of these files is refused until you un-hide it.

### Shell config is layered, not symlinked

`~/.bash_profile` stays **machine-specific and untracked** (conda, brew, starship,
and other per-machine tooling with hardcoded paths differ across machines). The
repo tracks only portable extras in `shell/bash_profile.shared`, and `bootstrap.sh`
appends one guarded `source` line to `~/.bash_profile` (via `ensure_sourced`, idempotent)
so the extras load at the tail — after machine setup. Put only cross-machine,
path-free shell config in `bash_profile.shared`.
