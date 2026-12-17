<div align="center">

<img src="assets/logo.png" width="128" alt="inCLIne logo" />

# inCLIne

**Write, rewrite, and organize your Obsidian vault with your local AI coding CLIs — featuring Live Editable Track Changes, safe Obsidian-API vault plans, and a Sidebar Chat & Changes Hub.**

![Obsidian Desktop 1.7.2+](https://img.shields.io/badge/Obsidian-Desktop%201.7.2%2B-7c3aed)
![CLIs](https://img.shields.io/badge/CLIs-agy%20%C2%B7%20claude%20%C2%B7%20codex-2ea043)
![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)

</div>

---

**inCLIne** brings locally installed AI agent CLIs — **[Antigravity CLI (`agy`)](https://antigravity.google)**, **[Claude Code (`claude`)](https://docs.anthropic.com/en/docs/claude-code)**, and **[OpenAI Codex CLI (`codex`)](https://github.com/openai/codex)** — straight into your Obsidian editor without separate API keys or third-party cloud wrappers.

Instead of copying and pasting between terminal windows or letting external tools blindly overwrite Markdown files, inCLIne pairs fast inline editing with **CodeMirror 6 Live Editable Track Changes** and **Obsidian-native `FileManager` operations** that keep every `[[wikilink]]` intact.

---

## Table of Contents

- [Key Features](#key-features)
- [Supported Local CLIs](#supported-local-clis)
- [Installation & Deployment](#installation--deployment)
- [Workflows & Usage Guide](#workflows--usage-guide)
  - [1. Inline Writing & Live Editable Track Changes](#1-inline-writing--live-editable-track-changes)
  - [2. Quick Prompt & Context Menu](#2-quick-prompt--context-menu)
  - [3. Built-in & Custom Commands](#3-built-in--custom-commands)
  - [4. Hybrid Vault Organization (Safe Plan Mode vs. Full Agent Mode)](#4-hybrid-vault-organization-safe-plan-mode-vs-full-agent-mode)
  - [5. Sidebar Chat & Track Changes Hub](#5-sidebar-chat--track-changes-hub)
- [Settings Reference](#settings-reference)
- [Architecture & Development](#architecture--development)
- [Troubleshooting](#troubleshooting)
- [License](#license)

---

## Key Features

- **Live Editable Track Changes**: AI edits insert directly into Obsidian's Live Preview / Source editor with a subtle green highlight, while replaced text stays visible in red strikethrough right above or inline. Click straight into the green text to tweak words with full Markdown and `Cmd+Z` support, then click **`✓ Keep`**, **`↩ Revert`**, or **`↻ Retry…`** (with feedback).
- **Multi-CLI Support (`agy`, `claude`, `codex`)**: Switch between CLIs on the fly per command, in Quick Prompt, or in Sidebar Chat — using the CLI authentication you already have on your machine.
- **Fast Warm Worker & Model Picker for `agy`**: Pick from Gemini 4 Neon, Carbon, Hydrogen, Orchestrator, or Claude models on `agy` directly in Settings, and keep a lightweight isolated background worker warm for rapid inline edits.
- **Obsidian-Aware Vault Organization**: Propose multi-step plans (move notes, extract sections with automatic `[[wikilink]]` back-references, create notes, append under headings, update YAML frontmatter, edit notes), review every step in a checklist modal, and execute through Obsidian's `FileManager` API so links never break.
- **Optional Full Agent Mode with Vault Snapshots**: Run `agy`, `claude`, or `codex` with workspace access inside your vault while automatically snapshotting Markdown files before and after so every modified, created, deleted, or moved file appears in the **Changes** tab with one-click **Accept** or **Revert**.
- **Custom Prompt Commands & Hotkeys**: Add, edit, or delete custom commands (`selection`, `cursor`, `note`, or `vault-plan` scope) with `{{selection}}`, `{{note_title}}`, and `{{heading}}` placeholders — each automatically registered in Obsidian's Command Palette for hotkey assignment.

---

## Supported Local CLIs

| CLI | Inline Edits | Read-only Chat | Vault Plans (`--json-schema` / `--output-schema`) | Full Agent Mode | Notes |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **`agy`** (Antigravity CLI) | Warm isolated worker (`--input-format stream-json`, `--disable-slash-commands`) | `--mode plan` | `--mode plan --json-schema` | `--mode accept-edits` (when auto-approve enabled) | Includes live `agy models` dropdown + separate fast **Inline edit model** option |
| **`claude`** (Claude Code) | `-p --output-format stream-json --tools ""` | `--tools "Read,Glob,Grep"` | `--tools "Read,Glob,Grep" --json-schema` | Vault tools (`acceptEdits` when auto-approve enabled) | Streams partial token deltas via stdin; supports `--resume` |
| **`codex`** (Codex CLI) | `codex exec -s read-only` | `-s read-only` | `-s read-only --output-schema` | `-s workspace-write` (`--approve-for-me` when auto-approve enabled) | Uses `--skip-git-repo-check` and `exec ... resume <id>` |

> **Note:** On macOS/Linux/Windows desktop launches, GUI Electron apps often start with a minimal `PATH`. inCLIne automatically enriches `PATH` (`~/.local/bin`, `/opt/homebrew/bin`, `/usr/local/bin`, `~/.bun/bin`, nvm/fnm, cargo, etc.) and falls back to your login shell if needed.

---

## Installation & Deployment

### Prerequisites

1. **Obsidian Desktop `v1.7.2+`** (desktop-only plugin; spawns local CLI binaries via Node `child_process`).
2. At least one supported CLI installed and signed in on your machine (`agy`, `claude`, or `codex`).
3. **Node.js** (`v18+` recommended) to build the plugin.

### Build & Deploy to Your Vault

```bash
git clone https://github.com/CPrescher/inCLIne.git
cd inCLIne
npm install
npm run build
npm run deploy -- "/path/to/your/Obsidian Vault"
```

You can also set `OBSIDIAN_VAULT_PATH` instead of passing the path as an argument:

```bash
export OBSIDIAN_VAULT_PATH="/path/to/your/Obsidian Vault"
npm run build && npm run deploy
```

Then in Obsidian:
1. Reload Obsidian (`Cmd+R` / `Ctrl+R`) or restart the app.
2. Go to **Settings → Community Plugins** and enable **inCLIne**.
3. Open **Settings → inCLIne** and click **Detect Installed CLIs** to verify your local binaries.

---

## Workflows & Usage Guide

### 1. Inline Writing & Live Editable Track Changes

1. Open any note in **Live Preview** or **Source** mode (if triggered from Reading View, inCLIne automatically switches to Live Preview).
2. Highlight text (or place your cursor — if nothing is selected during a selection command, inCLIne targets the enclosing paragraph).
3. Run any inline command (for example **Rewrite selection** or **Write next section**).
4. While generating, an inline streaming indicator displays live progress and a **Cancel** button.
5. Once finished, the new text appears directly in your note highlighted in green, with any replaced text shown in red strikethrough and a compact left-aligned pill right beside/below the change:
   - **Edit directly**: Click into the green text and tweak words, add links, or format Markdown as usual.
   - **`✓ Keep`**: Keeps the green text (including any manual edits you made) and clears the Track Changes markers.
   - **`↩ Revert`**: Restores the original text cleanly.
   - **`↻ Retry…`**: Opens a quick feedback prompt (*"shorter", "more formal", "keep bullet points"*) and regenerates using your current live draft as context — keeping your existing draft safe if you cancel or the retry fails.
   - **Native `Cmd+Z` / `Ctrl+Z`**: Undoing the edit back to the original text automatically dismisses the Track Changes hunk.

> **Reading View:** CodeMirror inline decorations are inactive in Reading View. If a note has pending Track Changes while open in Reading View, inCLIne displays a top banner with **Switch to Live Preview** and **Open Changes** buttons.

### 2. Quick Prompt & Context Menu

- **Quick Prompt (`inCLIne: Quick Prompt…`)**: Assign a hotkey like `Cmd+K` / `Ctrl+K` in Obsidian → Settings → Hotkeys, or click `CLI: <provider>` in the status bar.
  - Switch **Provider** (`agy`, `claude`, `codex`), **Mode** (`Inline Edit`, `Organize Plan`, `Full Agent`), and **Target** (`Selection`, `At cursor`, `Entire note`) on the fly.
  - Click preset chips or type any instruction and press `Cmd/Ctrl + Enter` to run.
- **Right-click Editor Menu**: Right-click inside any Markdown editor → **inCLIne** for instant access to Quick Prompt, Write Next Section, Rewrite Selection, Summarize Note, and Organize Thoughts Plan.

### 3. Built-in & Custom Commands

inCLIne ships with 6 built-in commands (editable/customizable in **Settings → inCLIne**):

| Command | Scope | What it does |
| :--- | :--- | :--- |
| **Write next section** | `cursor` | Continues writing naturally from the cursor, matching tone and heading structure |
| **Rewrite selection** | `selection` | Improves clarity and flow while preserving facts, links, and formatting |
| **Make concise** | `selection` | Tightens selected prose without losing key ideas or `[[wikilinks]]` |
| **Expand bullet points into prose** | `selection` | Turns rough bullets or shorthand notes into structured Markdown |
| **Summarize note at cursor** | `cursor` | Inserts a concise 3–5 bullet TL;DR summary at the cursor |
| **Organize thoughts & split/move notes** | `vault-plan` | Analyzes the active note against your vault and proposes a structured organization plan |

Create your own commands in Settings with any of the 4 scopes (`selection`, `cursor`, `note`, `vault-plan`), an optional provider override, and template placeholders:
- `{{selection}}` — currently selected text (or paragraph fallback)
- `{{note_title}}` — active note's title
- `{{heading}}` — nearest Markdown heading above the cursor

Every command is registered under Obsidian's Command Palette so you can bind hotkeys to your favorites.

### 4. Hybrid Vault Organization (Safe Plan Mode vs. Full Agent Mode)

#### Safe Plan Mode (`Organize Plan`)
1. Run **Organize thoughts & split/move notes** (or click **Plan** in the Sidebar Chat).
2. The CLI inspects your active note, attachments, and vault directory tree in read-only mode and returns a structured `VaultActionPlan` supporting 6 operations:
   - `move_note` — moves/renames via `app.fileManager.renameFile` (**automatically updates all `[[wikilinks]]` across your vault**)
   - `create_note` — creates a new note (automatically creating parent folders)
   - `extract_section` — removes a section from a source note (optionally leaving a `[[wikilink]]`) and appends/creates it under a target note/heading
   - `append_to_note` — inserts content under an existing or newly created heading
   - `update_frontmatter` — sets or removes YAML frontmatter properties via `app.fileManager.processFrontMatter`
   - `edit_note` — updates note content and records Track Changes
3. Review every operation in the **Plan Review Modal** (uncheck any step you don't want, expand previews) and click **Apply Selected**. All modified/created/moved notes are recorded in the **Changes** tab so you can inspect or revert them afterward.

#### Full Agent Mode
- Enable **Full Agent** in Quick Prompt or the Sidebar Chat dropdown to let the CLI work directly in your vault root (honoring `AGENTS.md` / `CLAUDE.md` if present).
- With **Track Changes for Full Agent Mode** enabled (default), inCLIne flushes open editors, snapshots your vault's Markdown files before running, and diffs everything afterward so every modified, created, or deleted file appears in the **Changes** tab (and inline in Live Preview).

### 5. Sidebar Chat & Track Changes Hub

Click the sparkle ribbon icon (or run `inCLIne: Open Sidebar Chat` / `Open Track Changes Hub`) to open the right-sidebar panel:

- **Chat Tab**:
  - Multi-turn conversation with session continuity (`--resume` / `exec resume`) per provider & mode, plus **New Chat** to reset.
  - Attach context with the **Active note** / **Selection** toggles, **`+ Attach note`** fuzzy picker, or inline **`@[[Note Name]]`** / `@path/to/note.md` mentions.
  - Click **Plan** to turn any composer prompt directly into a reviewable `VaultActionPlan`.
  - Action buttons on responses: **Insert at Cursor**, **Copy**, **Create Note**, **Review & Apply Plan**, and **Review Changed Files →**.
- **Changes Tab (Track Changes Hub)**:
  - Lists every pending file summary (`Modified`, `Created`, `Moved`, `Deleted`) with `+added / -removed` line counts and hunk counts.
  - Click any file path to open it directly in **Live Preview**, or use per-file / vault-wide **Accept All** and **Revert / Revert All** buttons.

---

## Settings Reference

| Setting | Description | Default |
| :--- | :--- | :--- |
| **Default CLI provider** | Default CLI (`agy`, `claude`, `codex`) for commands and chat | `agy` |
| **Show inline Track Changes** | Display AI edits as Live Editable Track Changes with Keep / Revert / Retry controls | `true` |
| **Track Changes for Full Agent Mode** | Snapshot vault Markdown files before/after Full Agent runs for review & revert | `true` |
| **Include vault instructions file** | Automatically include `AGENTS.md` or `CLAUDE.md` from your vault root | `true` |
| **Max surrounding note context** | Context character budget for inline edits and safety cap for full-note commands | `12000` |
| **CLI timeout (seconds)** | Timeout per CLI invocation before aborting | `180` |
| **`agy` Model & Inline edit model** | Main model dropdown (with live **Refresh** from `agy models`) + optional faster inline model | CLI default / `gemini-4-hydrogen-low` |
| **`agy` Keep warm background worker** | Keeps a lightweight isolated `agy` worker warm to eliminate cold-start latency | `true` |
| **Binary path / Model / Extra args / Auto-approve Agent** | Per-provider binary override, model override, extra flags, and agent write auto-approval | Auto-detect / `false` |

---

## Architecture & Development

```mermaid
flowchart TB
    UI["Obsidian UI\n(Commands · Context Menu · Quick Prompt · Sidebar · Plan Modal)"]
    Runner["InlineActionRunner\n(Safety Checks · Streaming · Snapshots)"]
    Tracker["ChangeTracker & DiffEngine\n(Cross-file Summaries · LF/CRLF Normalization)"]
    CM6["CodeMirror 6 Extension\n(Live Editable Track Changes · Undo Sync)"]
    Vault["Vault Engine\n(ContextCollector · ActionPlanSchema · PlanExecutor)"]
    CLIs["CLI Adapters\n(AgyProvider + AgyInlineWorker · ClaudeProvider · CodexProvider)"]

    UI --> Runner
    Runner --> CLIs
    Runner --> Vault
    Runner --> Tracker
    Tracker --> CM6
    Tracker --> UI
```

### Project Layout

```text
src/
├── main.ts                         # Plugin entrypoint, commands, context menu, lifecycle & file sync
├── settings.ts                     # Settings tab, CLI detection, agy model picker, custom command modal
├── types.ts                        # Shared TypeScript interfaces & schemas
├── cli/
│   ├── agy-provider.ts             # Antigravity CLI adapter & `agy models` parser
│   ├── agy-worker.ts               # Isolated 1-turn warm background worker for fast inline edits
│   ├── claude-provider.ts          # Claude Code CLI adapter
│   ├── codex-provider.ts           # Codex CLI adapter
│   ├── ndjson-parser.ts            # Chunk-resilient NDJSON stream parser
│   ├── path-resolver.ts            # GUI PATH enrichment & binary/version detection
│   ├── prompt-builder.ts           # XML-delimited inline, plan, and chat prompt builders
│   └── provider.ts                 # Shared process spawner & ProviderRegistry
├── editor/
│   ├── change-tracker.ts           # Cross-file Track Changes store & vault snapshot differ
│   ├── diff-engine.ts              # Line + word diff engine with hunk coalescing
│   ├── inline-actions.ts           # Inline edit, vault plan & full agent coordinator
│   └── track-changes-extension.ts  # CodeMirror 6 decorations, widgets & undo integration
├── ui/
│   ├── plan-review-modal.ts        # Interactive VaultActionPlan checklist modal
│   ├── prompt-modal.ts             # Quick Prompt & Retry Feedback modals
│   ├── sidebar-view.ts             # Right-sidebar Chat & Track Changes Hub
│   └── status-bar.ts               # Active provider, running cancel & pending badge
└── vault/
    ├── action-plan-schema.ts       # JSON Schema & path-safe plan parser
    ├── context-collector.ts        # Active note, vault tree, AGENTS.md & @[[Note]] resolver
    └── plan-executor.ts            # Obsidian Vault/FileManager executor
```

### Development Commands

```bash
npm run dev     # Watch build (writes main.js with inline sourcemaps)
npm test        # Run all Vitest unit & CM6 tests
npm run build   # Strict TypeScript check + minified production bundle
```

---

## Troubleshooting

- **CLI shows "Not found" in Settings**:
  Click **Detect Installed CLIs** in **Settings → inCLIne** (or set the full path from `which agy` / `which claude` / `which codex` in **Binary path override**).
- **`agy` says `--effort is not supported for the current model`**:
  Most `agy` models encode reasoning effort directly in the model ID (e.g., `gemini-4-neon-high`, `gemini-4-hydrogen-low`). Leave **Reasoning effort** set to **CLI default** and choose the effort variant from the **Model** dropdown instead.
- **Don't see inline Track Changes in a note**:
  Make sure you're in **Live Preview** or **Source** mode (not Reading View) and **Show inline Track Changes** is enabled in Settings.
- **Whole-note command says note exceeds context limit**:
  Increase **Max surrounding note context** in Settings, or select a specific section to rewrite instead of the entire file.

---

## License

[MIT](LICENSE) © 2026 Clemens Prescher
