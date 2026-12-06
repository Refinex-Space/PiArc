# Changelog

All notable changes to PiArc are listed here, newest first. The format follows [Keep a Changelog 1.1](https://keepachangelog.com/en/1.1.0/) and versions follow [Semantic Versioning](https://semver.org/). The Simplified Chinese edition is [CHANGELOG.zh-CN.md](CHANGELOG.zh-CN.md); both list the same versions.

Each version's entries are also the release notes shown in the app. How to write them: [docs/engineering/release.md](docs/engineering/release.md).

## [Unreleased]

### Added

- Model settings explain what PiArc chose for a model: the model it recognized (also under a gateway's or cloud platform's spelling) and the rule behind the automatic Edit format, marked as measured, documented or borrowed from another agent. For models of a custom or local endpoint you can now declare reasoning and the largest response, so efforts become selectable and long answers are not cut at 16,384 tokens.
- Choose a vision model in Settings › Models to let models that cannot see images work with screenshots and image attachments: before each request, the vision model describes the images and the session's model reads the descriptions. Images go to that model only when you choose one; the conversation keeps the original images for models that can see them.
- Before switching models, the preview tells when the Edit format or tool profile will change, when earlier images will reach the new model as a note, and when the conversation will be compacted before the next request.

- The Edit tool adapts to the model. Claude, GPT-5, Gemini, Grok, GLM and Qwen 3.6/3.7 models now name lines by the anchors Read shows next to each line number (`12:kq`) instead of retyping the old text; Kimi, DeepSeek, MiniMax, Qwen 3.8 and unknown or local models keep exact replacement. An anchor that no longer matches its line, or a file changed by another program, leaves the file untouched and shows the current lines. Choose a model's format, including an experimental patch format, in Settings › Models › the model's settings › Edit format.
- Create and install Agent Skills from the composer with `/skill-creator` and `/skill-installer`. GitHub searches and downloads follow your proxy settings. Downloading skill files preserves your GitHub API quota. You can choose a destination for another agent.
- The agent reads your code the way an IDE does. In a trusted project it can jump to a definition, list every reference, read a symbol's type and documentation, outline a file, see the compiler's own errors and rename a symbol across files. PiArc runs the language server for Rust, TypeScript and JavaScript, Python, Go, C and C++, Java and Vue, starting it on the first query and stopping it after 15 idle minutes. A rename that touches several files opens one approval card listing all of them, and the files it writes join the checkpoint, so you can undo them together. Settings › Code intelligence shows each server's state, lets you turn one off, restart it and add your own; these settings are read from your user settings only.
- The agent can search and change code by its structure. AstGrep finds code by a pattern such as `request.get($URL, $$$OPTS)`, so comments, strings and formatting never cause or hide a match; AstEdit rewrites every match across the project, such as migrating an API or changing an annotation. A rewrite applies to all files or to none: it stops when a file with matches has syntax errors, when the result would not parse, or when files changed since the agent previewed it. One approval card lists every changed file, and the files join the checkpoint so you can undo the whole change. TypeScript, JavaScript, Python, Rust, Go, Java, Kotlin, C#, C, C++, PHP, Ruby, Swift, Bash and the scripts of Vue files are supported, with no language server needed.

### Changed

- Context usage and automatic compaction follow each model's own token counts as reported by the provider, so conversations in Chinese or with dense code compact before the next request instead of overflowing the window.
- GLM-5.3 Flash served by Mistral and Qwen 3.7/3.8 served by Fireworks now get the same Edit format as from their own vendors.

- Settings › Instructions now edits PiArc’s own global instructions, `AGENTS.md` in the PiArc data folder. PiArc no longer reads `~/.pi/agent/AGENTS.md` from a separate Pi install; copy anything you still need into the Instructions page. An existing `MEMORY.md` in the data folder is renamed to `AGENTS.md`.
- A running subagent's card now has a stop icon next to its status, and "Show its transcript" is a small link instead of a large one beside a button.
- When PiArc drives the built-in browser, its tabs form a colored group marked by a pointer instead of an "Agent ·" label, the page shows a rounded cursor that glides to each action with its label, and a soft glow runs around the page until the call ends.
- Links on plan and approval cards, such as "Open plan", are small secondary links again.

### Fixed

- Turning on image input for a model whose catalog entry lists none now sends the images instead of a placeholder.
- A response with a malformed tool call (an empty name, a command line as the name, or no call ID) no longer makes every later request fail.
- A browser call that reuses a task space which no longer exists, for example one opened by a subagent that has finished, now tells the agent why it is gone and how to start a new one, instead of failing with "task space not found".

## [1.3.0] - 2026-12-04

### Added

- Set a persistent session goal with acceptance criteria and a spending limit. Review the evidence, pause or resume work, and keep progress across restarts.
- Revise individual plan steps before approving a plan, and follow the agent’s live task checklist as it works.
- Get context-aware suggestions for your next message. Press Tab to put a suggestion into the composer as an editable draft.
- Export Markdown tables to CSV and open public media linked in replies as previews when available.
- Use a supported API connection for image generation, image editing or speech after authorizing the receiving provider. The confirmation shows the destination, model and billing source.
- Schedule recurring project work from a conversation or the Scheduled tasks page. Review upcoming runs in the task’s time zone and open each run’s results and conversation.
- Generate and edit images and short videos or synthesize preset-voice narration using a separately authorized Runway account. Media appears in the conversation, and PiArc can retrieve acknowledged tasks after a restart.
- Open files, Git, the browser, and the terminal as tabs beside a conversation. Use the layout picker to preview a split, tile groups, or open a tool in its own window.
- Hover a terminal command to add its output to the current draft. Click its chip to preview or copy the snapshot, or remove it inline.
- Sessions can check a project's Git setup and toolchains, request approval to initialize Git or install Node for that checkout, then run the project's original check.
- Open a command or browser check in the conversation to see its evidence. Results show when an input changed after the check ran.

### Changed

- Hover a context or usage row to highlight its matching chart segment, or hover the segment to find its row. Usage settings show token composition and estimated cost by model.
- Read completed tool activity in a compact view and expand individual details when needed.
- Project and session actions, the conversation view picker, and the sidebar account and theme menus now match the composer menus with a thin border, rounded corners, and no drop shadow.
- Settings dropdowns, action menus, and the custom accent palette use the same thin border and shadow-free surface.
- Tool panels use the conversation menu outline for dropdowns and actions, including Files and Git submenus, in both docked and detached windows.

### Fixed

- The session usage card refreshes as soon as you save or reset a model price.
- After compaction or an interruption, sessions use confirmed file changes and execution receipts to continue within the current model's context window and avoid repeating an uncertain write.
- Supported Node and npm commands and managed toolchain downloads follow the configured proxy.

## [1.2.2] - 2026-12-03

### Added

- Enable Computer Use in Settings to let the agent observe and operate supported desktop apps after your approval. Use `@` to select an app, and pause or take over from the tool card.
- Attach files to a conversation and work with Word, Excel, PowerPoint and PDF content using built-in skills. Supported Office and PDF files can also be opened in the project preview.
- Open the conversation outline to jump between your messages in long sessions.
- Choose a custom accent color from the palette or enter a hex value in Appearance.

### Changed

- Browser selection and annotation notes now use the conversation composer’s layout, with a compact add-to-conversation control inside the note.
- Browser verification tasks use separate temporary site storage. You can review a manual step, hand its page back, collect selections across pages and see the expected and observed results of a browser check.
- The browser start page lets you enter an address or open a local HTML file. The project preview is available before you send the first message.
- Reference a slash command while writing a message, and see where commands and skills come from. Skills settings offer direct access to the actions available for each skill.
- Expand an environment in Settings to see its resources, edit one by name, or open its action menu.
- Manage Oracle, Redis, Elasticsearch, HTTP, Nacos and metadata-only resources alongside MySQL. Review scoped writes, view read results locally, and approve selected data for analysis or transfer.
- Git Changes defaults to uncommitted changes when the session has no saved comparison. Choose All changes to review the entire branch.
- Git column dividers, the session rail and the browser console now show a thin line while keeping a wider drag target.
- Single-choice pickers use consistent styling across the app.

### Fixed

- Fixed a blank window when launching from source in hot-reload mode.

### Security

- Updated the build toolchain’s archive dependency to address high-severity advisories.

## [1.1.0] - 2026-12-01

### Added

- Manage project environments and their credentials in Settings. Select a session environment from the composer and reference its available resources with `@`.
- Configure terminal profiles and browser upstream proxies.
- Choose the default conversation view and expand completed work in session history.

### Changed

- The `+`, `@` and `/` panels now match the input width. Browse actions, environments and skills in one list. Long names wrap and descriptions use the remaining space.
- Replies start displaying as soon as their first text arrives, and streaming conversations keep their place more consistently while you scroll.
- **Downgrade compatibility:** Saving your first environment credential upgrades the local vault to v2. After that, PiArc 1.0.0 cannot read any credentials in that vault, including existing provider and MCP logins. Users who do not save environment credentials keep the v1 vault.

### Fixed

- The built-in browser can take full-page snapshots of large lists of links while preserving references for subsequent actions.
- The package market shows category counts and indexing progress from the same catalog update.

### Security

- Fixed Windows argument handling when starting MCP servers through batch-file launchers.

## [1.0.0] - 2026-11-28

### Added

- First public release of PiArc, a desktop coding agent for macOS (Apple silicon and Intel) and Windows 11 (x64 and arm64), built on Pi.
- **Agent harness**: reads, edits and writes with read-before-write, conflict detection and encoding preserved; Bash and PowerShell with process-tree cleanup, timeouts and background tasks; subagents on any model; plan mode, task lists, questions and suggested next steps; automatic compaction with a live context gauge.
- **Models**: Anthropic, OpenAI, Gemini, DeepSeek, Kimi, Qwen, GLM, MiniMax, OpenRouter, any OpenAI- or Anthropic-compatible endpoint, and local models; sign-in with a subscription where the provider offers one; per-model settings, aliases and usage with estimated cost.
- **Extensibility**: skills, slash commands, output styles, plugins and Pi packages with a package market; MCP servers shared per workspace, with OAuth and on-demand tool loading.
- **Control and safety**: structured approvals with diff previews, saved rules and an audit trail; Auto review, where a reviewer model you choose answers routine approvals; rewind from pre-write snapshots per file and per hunk; a command sandbox with a network allowlist on macOS; credentials in an encrypted vault; managed settings for teams.
- **Workbench**: parallel sessions, each optionally in its own git worktree; a terminal powered by libghostty that the agent can read when you share it; a Git tool with staged hunks, generated commit messages, history, merges, rebases and GitHub pull requests through your own `gh`; a built-in browser the agent can drive behind approvals; a file browser, global search and a side chat.
- **Voice input**: offline dictation for Chinese, English and mixed technical speech.
- **Claude Code compatibility**: reads `CLAUDE.md` / `AGENTS.md`, permission rules, hooks, `.claude/agents`, skills, commands and `.mcp.json` as they are, never writes to `.claude/`, and imports Claude Code's auto memory.
- **About and updates**: a Settings → About page with the app and component versions; PiArc checks for new versions, downloads them through your proxy, verifies the signed release manifest and installs on restart, on macOS and Windows.
- English and Simplified Chinese, light and dark themes, keyboard-first and screen-reader friendly.
- A first-run guide that connects a model in a minute.

[Unreleased]: https://github.com/Refinex-Space/PiArc/compare/v1.3.0...HEAD
[1.3.0]: https://github.com/Refinex-Space/PiArc/compare/v1.2.2...v1.3.0
[1.2.2]: https://github.com/Refinex-Space/PiArc/compare/v1.1.0...v1.2.2
[1.1.0]: https://github.com/Refinex-Space/PiArc/compare/v1.0.0...v1.1.0
[1.0.0]: https://github.com/Refinex-Space/PiArc/releases/tag/v1.0.0
