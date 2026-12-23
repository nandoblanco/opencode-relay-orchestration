# opencode-relay-orchestration

**Multi-model brainstorm, plan, build, verify, and review orchestration plugin for OpenCode**: coordinates dedicated `planner`, `builder`, `reviewer`, and read-only `explorer` models with brainstorm-first alignment, revision-bound human plan approvals, structural file-scope gates, automated command and Playwright verification, and redacted Markdown audit reports in both the TUI and OpenCode Desktop.

| OpenCode Desktop | OpenCode TUI |
| :---: | :---: |
| [![opencode-relay-orchestration Desktop preview](./assets/screenshot.png)](./assets/screenshot.png) | [![opencode-relay-orchestration TUI preview](./assets/screenshot-tui.png)](./assets/screenshot-tui.png) |
| [View full size](./assets/screenshot.png) | [View full size](./assets/screenshot-tui.png) |

*Note: Previews were rendered in headless Chromium via Playwright from the plugin's actual Desktop (`dist/gui-experimental.cjs`) and TUI (`src/tui.ts`) UI code using synthetic fixture data and a simulated host frame, rather than captured from a live OpenCode window or terminal.*

> **Compatibility notice:** The legacy Electron GUI bundle is verified with OpenCode Desktop 2.4.1 through 2.4.6. OpenCode Desktop 2.6.0 and later require the `plugin.toml` Psychoscript GUI contract and do not load this legacy `.cjs` GUI bundle. The server and TUI entrypoints remain available independently.

## OpenCode Desktop, TUI & Mobile Support

**Available in OpenCode Desktop, TUI, and Mobile chat.** Inspect active Relay records, tasks, verification checks, evidence, approvals, role validation, and redacted audit summaries in a persistent `Relay` side panel (`opencode-relay-orchestration:relay-status`), trigger zero-token TUI commands via `/relay-*` or `Ctrl+P`, or run all 24 `/relay*` slash commands directly from Desktop, CLI, or plain-text Mobile chat (`ctx.session.hook('prompt')`).

One global OpenCode V2 plugin entry loads the server hooks, agent tools, TUI panel, and Desktop side panel together. Installing the plugin does not start tasks, prompt models, or create records until you invoke `/relay`, `/relay-configure`, or create a record explicitly; see [Installation](#installation) for setup.

## Background

Multi-model coding workflows often start as custom slash prompts or `AGENTS.md` checklists asking one chat session to plan, spawn subagents, run tests, and review its own work. In daily use, that prompt-only approach hits three recurring limitations:

1. **Weak separation of duties**: Prompt rules alone cannot stop a builder from editing out-of-scope files, self-approving a plan, or skipping Playwright screenshots when context grows long.
2. **Unverified claims and lost state**: Verification output, fix-cycle counters, screenshot hashes, and token totals live only as transient chat text that disappears or drifts across compactions.
3. **Manual model juggling**: Switching between a planning model, a fast builder, a read-only explorer, and a vision-capable reviewer requires repetitive manual configuration and offers no structured audit trail.

`opencode-relay-orchestration` moves that workflow into OpenCode's plugin runtime:

1. **Revision-bound human gates (`relay.approve`, `relay.signoff`, `relay.verify`, `relay.configure`)**: Plans, manual verifications, configuration saves, and final sign-offs are enforced through OpenCode's native permission hooks pinned to exact record revisions.
2. **Isolated role workers & structural enforcement**: Builders run in isolated child sessions with optional `allowedPaths` file-scope guards in `ctx.permission.hook('evaluate')`, automated checks run in the plugin runtime (`command` and `playwright` adapters), and read-only reviewers inspect every attached screenshot by exact filename.
3. **Zero-token TUI & Desktop inspection**: Status, checks, approvals, role validation, audit summaries, and redacted Markdown report exports run over typed `RelayRpc` calls without an LLM turn.

## Features

| Feature | Details |
| :--- | :--- |
| Role-based multi-model routing | Assign distinct models and optional variants to `planner`, `builder`, `reviewer` (image-input required), and optional read-only `explorer` |
| Interactive setup (`/relay-configure`) | Queries enabled OpenCode models and image capabilities, asks all 12 setup questions in one batched `question` prompt (4 roles + 8 settings, including `reviewMode` and inactivity timeout), and saves to plugin storage (`relay/config`) behind a `relay.configure` permission gate |
| Brainstorm-first planning (`/relay <task>`) | Enabled by default (`brainstormFirst: true`): runs Phase 1 read-only exploration, 2-3 approaches with tradeoffs/risks/non-goals, and `question` alignment before any `relay_plan_add` or `relay_plan_submit` calls (if you supply a concrete plan or ask to skip brainstorming, flags concrete risks/gaps and asks one `Draft as-is` vs `Adjust plan` confirmation instead of inventing competing approaches) |
| Revision-bound plan approvals | Plans (`tasks`, `allowedPaths`, `checks`) are approved at a specific `planRevision` through OpenCode's native `relay.approve` permission prompt and can be withdrawn cleanly while pending |
| Automated build, verify, review, fix cycles | Isolated builder sessions execute tasks, plugin-run verification checks execute `command` or `playwright` suites, and read-only reviewer sessions report `approve` or `changes` up to `maxFixCycles` with a plugin-verified changed-file manifest, fix-cycle re-review ratchet, configurable `reviewMode` (`pragmatic` auto-approves minor-only findings; `strict` blocks), one-shot recovery nudges, and a resettable inactivity watchdog |
| Per-task, preflight & final-gate checks | Checks default to `scope: "task"` (run after each task build), support opt-in `preflight: true` on task checks to verify read-only preconditions before build 1, or set `scope: "final"` to defer until the final task review; optional repo-relative `cwd` runs checks in a subdirectory; sign-off enforces freshness against every task's latest build |
| Deadlock recovery & mid-flight edits | `/relay-retry [task# | all] [hint]` (and GUI **Retry hint** + **Retry blocked** / **Retry task** buttons) unblocks tasks, resets `fixCycles`, and injects a one-time human steering hint; `/relay-resume` auto-retries blocked tasks when no pending work remains; `addCheck`, `updateCheck` (`/relay-edit-check`), `removeCheck`, and `/relay-set-task-scope` work on `interrupted` records while preserving completed tasks |
| Actionable parent-chat alerts | Automatically steers the parent session (`ctx.session.synthetic`) on every stop, escalation, server restart, ready-for-sign-off state, sign-off completion, and background approval/sign-off/manual outcome with sanitized root-cause details and tailored recovery `Options:` commands |
| Structural builder file-scope gate (`allowedPaths`) | Up to 20 repo-relative paths or globs per task structurally deny `edit`, `write`, `patch`, `apply_patch`, and `multiedit` calls outside scope via `ctx.permission.hook('evaluate')` |
| Screenshot hashing & attachment caps | Playwright checks collect fresh PNGs under `screenshotDir` (default `.screenshots`), SHA-256 hash them, fail loudly above 40 files or 50 MiB per check, and escalate reviews above 40 files or 50 MiB combined |
| Redacted Audit & Markdown export | Inspect related records, planner/explorer/worker session IDs with `opencode://session/<id>` links, worker token totals, planner session token delta, evidence, and reviews in TUI (`/relay-audit`, `/relay-export`) or Desktop (`Export Markdown` / `Copy Markdown`), with local path redaction |
| Full Desktop, TUI & Mobile parity | Native OpenTUI panel (`src/tui.ts`, 23 commands), Desktop side panel (`src/gui.tsx`, bundled to `dist/gui-experimental.cjs`), and 24 chat slash commands registered in both `ctx.command.transform` and `ctx.session.hook('prompt')` |

## Installation

### Option 1: OpenCode Plugin CLI (Recommended)

Install with OpenCode's native plugin CLI. OpenCode downloads the package from npm (or GitHub) into its own cache automatically and adds one entry to `~/.config/opencode/opencode.jsonc` that loads the server hooks, planner/worker tools, TUI panel, and Desktop side panel together:

```sh
opencode plugin add @nandoblanco/opencode-relay-orchestration
# Auto-update on startup and every 24 hours:
opencode plugin add @nandoblanco/opencode-relay-orchestration@latest
# Or install directly from GitHub:
opencode plugin add github:nandoblanco/opencode-relay-orchestration
```

### Option 2: Manual Configuration

Add `@nandoblanco/opencode-relay-orchestration` to `"plugins"` in the global `~/.config/opencode/opencode.jsonc` (or project `./opencode.jsonc` / `./.opencode/opencode.jsonc`). Static `options` act as defaults and can be overridden at any time by `/relay-configure` in plugin storage (`relay/config`):

```jsonc
{
	"plugins": [
		{
			"package": "@nandoblanco/opencode-relay-orchestration",
			"options": {
				"limits": {
					"maxRunningTasks": 1,
					"maxFixCycles": 2,
					"workerTimeoutMs": 1800000
				},
				"widths": [1280, 390],
				"autoStart": true,
				"explorer": true,
				"brainstormFirst": true,
				"reviewMode": "pragmatic",
				"enableProbe": false
			}
		}
	]
}
```

### Option 3: From a Local Directory

Use Node.js `^22.15.0 || >=23.5.0`. Clone this repository, install dependencies, and run `npm run build` to build `dist/gui-experimental.cjs` for OpenCode Desktop, then reference the directory in `opencode.jsonc`:

```sh
npm ci
npm run build
```

```json
{
	"plugins": ["file:///path/to/opencode-relay-orchestration"]
}
```

## Usage

### Interactive Setup (`/relay-configure`)

Relay ships with no hardcoded default models. Configure at least `builder` and `reviewer` before running `/relay` (either with `/relay-configure` or static `options.roles` in `opencode.jsonc`). Leaving `planner` unset runs planning on your current session model; leaving `explorer` unset omits `relay_explore`.

Run `/relay-configure` inside an OpenCode session. Relay queries your currently enabled models and presents one batched `question` prompt containing 12 questions (4 role assignments + 8 settings):

1. **Roles**: `planner`, `builder`, `reviewer` (image-capable models only), and `explorer`, each offering top 3 recommended candidates plus write-in support and optional variants.
2. **Settings**: fix cycle limit (`0` to `5`), Playwright screenshot widths (`1280, 390 (Recommended)` default, presets, or write-in `1` to `4` integers from `320` to `3840`), `autoStart` (`true`/`false`), parallel tasks (`1` to `4`), `explorer` (`true`/`false`), `brainstormFirst` (`true`/`false`), `reviewMode` (`pragmatic` default / `strict`), and worker inactivity timeout (`1` to `60` minutes, default `30`, saved as `limits.workerTimeoutMs`).

Confirmed settings are validated by `validateSettings()` and persisted to plugin storage (`relay/config`) behind the `relay.configure` permission prompt.

### Orchestration Workflow (`/relay <task>`)

1. **Brainstorm first (`/relay <task>`)**: Relay first verifies that `builder` and `reviewer` models are configured; if either is missing, `/relay` fails fast before creating a draft record, switching models, or starting a model turn and directs you to `/relay-configure`. Otherwise it creates a `draft` record bound to the current session, temporarily switches the session model to `roles.planner` when configured (keeping the current session model if `planner` is unset, and restoring the previous model on submission, cancellation, or closure), and enters **Phase 1: Brainstorm first** (when `brainstormFirst` is `true`, the default). The planner explores read-only (including via `relay_explore`), surfaces assumptions, presents 2-3 approaches with tradeoffs, risks, and non-goals, and aligns with you via `question` before calling any plan tools (with a fast-track option to draft immediately, or `relay_plan_cancel` if you decide not to build). If you already paste a concrete plan or explicitly ask to skip brainstorming, Phase 1 does not invent competing approaches or rewrite your plan; it only flags concrete risks or gaps and asks one confirmation question (`Draft as-is` vs `Adjust plan`).
2. **Draft plan**: Once you confirm direction (or immediately when `brainstormFirst` is `false` and requirements are clear), the planner adds tasks (strings or `{ title, allowedPaths }`) and verification checks with `relay_plan_add`.
3. **Approve plan**: Calling `relay_plan_submit` opens OpenCode's native `relay.approve` permission prompt pinned to the exact `planRevision`. Unneeded drafts can be closed with `relay_plan_cancel`, and pending requests can be withdrawn via `/relay-withdraw` or the GUI.
4. **Build, verify, review**:
   - Optional `preflight: true` task checks run before build 1 to fail fast on dirty preconditions without wasting a build+review cycle.
   - Builders run in isolated child sessions with `subagent`, `question`, `relay.*`, and `*opencode*` shell commands denied, monitored by a resettable inactivity watchdog (`limits.workerTimeoutMs`, default 30m). Tasks with `allowedPaths` also block out-of-scope edits structurally.
   - Applicable checks run after each build (`scope: "task"` per task, `scope: "final"` on the final task review), preserving head + tail failure output (`clipOutput`) plus `reason` and `exitCode` for builder retries. Playwright checks collect fresh PNGs under `screenshotDir` (default `.screenshots`), SHA-256 hash them, and attach them to the reviewer prompt.
   - Reviewers run read-only (`edit`, `write`, `patch`, `apply_patch`, `multiedit`, `shell`, `subagent`, `question`, `relay.*` denied), receive a plugin-verified changed-file manifest (`relay/manifests/...`) highlighting out-of-scope edits, inspect every attached screenshot by exact filename, and verify required widths (`[1280, 390]` by default) without demanding saved PNG counts above Relay's 40-PNG cap.
   - On fix cycle 1+, a re-review ratchet rule restricts reviewers to prior findings, regressions in the changed-file manifest, and out-of-scope edits. In `pragmatic` mode (default), minor-only `changes` verdicts auto-approve while preserving minor notes in the audit log; `changes` with major findings (or any `changes` in `strict` mode) increment `fixCycles` and re-queue the builder up to `maxFixCycles`.
   - Whenever Relay stops, escalates, restarts, finishes a background approval/sign-off/manual prompt, or becomes ready for sign-off, it steers the parent chat session (`ctx.session.synthetic`) with sanitized root-cause details and tailored recovery `Options:` commands (`/relay-retry`, `/relay-resume`, `/relay-set-task-scope`, `/relay-manual-verify`, `/relay-signoff`, `/relay-configure`).
5. **Sign off**: Once all tasks are `completed` and every applicable check has fresh `passed` or authorized `manually verified` evidence included in an approving review, sign off via the Desktop **Sign off** button or TUI `/relay-signoff` (`relay.signoff` permission prompt).

### Planner Outage Recovery (`/relay --session-model`)

The configured planner remains the default for both brainstorming and planning. To bypass it for one new task, select your preferred model and run `/relay --session-model <task>`. Relay keeps that session model, including its variant, without changing saved role settings, builder, or reviewer routing.

If the planner fails after a draft was created, select a working chat model and run `/relay --session-model` without a task to continue the same draft. Relay uses your current selection when it differs from the failed planner; otherwise it tries the exact model captured when `/relay` originally started, including its variant. Existing tasks, checks, and conversation remain intact. Recovery requires a draft with no pending approval; use `/relay-withdraw` first if necessary. Stop a still-running or stalled model turn before sending the recovery command. Older drafts without a captured starting model can recover through a different current selection.

Failures from any model can trigger one automatic fallback for the planner, builder, reviewer, and explorer. Relay prefers the parent's currently selected chat model and otherwise tries the captured starting model when it differs from the failed model. Model selection includes the variant. Child execution outcomes are checked before sending a missing-report nudge. The same session, permissions, file scope, existing work, and approval gates are preserved. A reviewer fallback must support tools and any attached images. Worker run records show the actual model used after fallback. Saved role settings remain unchanged, so unrelated future runs still start with the configured model.

Fallback stops rather than loops if no different model is available, the replacement fails, or required capabilities are unavailable. For a failed builder or reviewer, select another chat model and run `/relay-resume` (or `/relay-retry` for a blocked task). Relay resumes the failed stage in its existing child session, including a failed review without rebuilding the successful build; completed tasks and approvals remain intact. If both attempts fail, select another model and resume again. For a failed explorer, select a working chat model and retry `relay_explore`. User interruptions, permission denials, parallel-sibling cancellations, content-policy refusals (`provider.content-filter`), and worker inactivity timeouts are not model-outage failures and do not trigger automatic model replacement or continuation prompts. On content-policy refusal, Relay stops and asks you to review and rephrase the request instead of routing the unchanged request to another model. Planner fallback uses OpenCode's retry hook and waits for the failed execution to settle before continuing; `/relay --session-model` remains available for manual recovery.

Model recovery also steers the main chat with an explicit notice naming the role, previous model, replacement model, and variants. Successful switches continue the existing session without requiring user action. If recovery cannot continue, the notice identifies the stopped role/model and its recovery command, explains what progress was preserved, and confirms saved role settings are unchanged. Planner and explorer failures receive these notices as well as worker interruptions; raw transport errors are not included. Notices use the host's `ctx.session.synthetic` delivery and are best-effort if the parent session is unavailable.
User interruptions are not reported as model failures. Duplicate notices are suppressed within a recovery attempt; a later manual attempt that returns to the same model can report its own new failure.

### Zero-Token TUI & Desktop GUI Commands

1. **Interactive `/relay-status` panel**: Run `/relay-status` to open the Relay panel in the TUI (`opencode-relay-orchestration:status`) or focus the persistent `Relay` side panel in OpenCode Desktop (`opencode-relay-orchestration:relay-status`).
2. **Audit & report export**: Run `/relay-audit` to view summaries and planner/explorer/worker session references for related records, or `/relay-export` to write `<project>/.relay/reports/relay-<id8>.md`. In Desktop, expand the **Audit** section to inspect summaries, view or copy `opencode://session/<id>` links alongside raw session IDs, or click **Export Markdown** / **Copy**. OpenCode Desktop resolves `opencode://session/<id>` across connected servers in list order, opens child sessions in their root tab, and does not unarchive archived sessions.
3. **Command palette**: Press `Ctrl+P` (`Cmd+K` / `Ctrl+K` in Desktop) and search `Relay` to access status, validation, plan actions, approvals, and export commands without starting a model turn.

## Commands Reference

All 24 chat slash commands are registered in both `ctx.command.transform` (Desktop and CLI `/` picker) and `ctx.session.hook('prompt')` (plain-text Mobile chat and multi-line `/relay` prompts).

### Server Slash Commands (LLM-Guided)

| Command | Description |
| :--- | :--- |
| `/relay [--session-model] <task>` | Verify `builder` and `reviewer` models are configured (failing fast to `/relay-configure` if missing), create a `draft` Relay record, switch to `roles.planner` when set (or keep the session model with `--session-model`), brainstorm first (when `brainstormFirst` is enabled), and draft/submit a plan for human approval. `/relay --session-model` without a task recovers an existing draft on a different current selection or its captured starting model |
| `/relay-configure` | Discover enabled OpenCode models and image capabilities, run the 12-question batched setup prompt, and save validated settings via `relay_config_set` |

### TUI, Desktop & Chat Parity Commands

| Command | UI Availability | Description |
| :--- | :--- | :--- |
| `/relay-status` | TUI, Desktop & Chat | Open the Relay status panel (or return status in chat) showing active record, tasks, checks, evidence, approvals, and role validation |
| `/relay-audit` | TUI, Desktop & Chat | Show related records, run counts, token totals, and latest review verdicts |
| `/relay-export` | TUI, Desktop & Chat | Write a redacted Markdown audit report to `<project>/.relay/reports/relay-<id8>.md` |
| `/relay-validate-config` | TUI, Desktop & Chat | Validate configured role models, variants, tools, and image capabilities without prompting a model |
| `/relay-probe-image` | TUI, Desktop & Chat | Explicitly run a one-pixel vision probe against the configured `reviewer` model (only when `enableProbe: true`) |
| `/relay-new` | TUI, Desktop & Chat | Create a new `draft` Relay record without starting work |
| `/relay-add-task` | TUI, Desktop & Chat | Add a task (with optional comma-separated `allowedPaths`) to the active draft |
| `/relay-set-task-scope` | TUI, Desktop & Chat | Update or clear `allowedPaths` on a task in `draft` or `interrupted` records (GUI inline **Set scope** / **Edit scope**) |
| `/relay-set-task-status` | Chat *(GUI Task status select)* | Set a task status (`pending`, `running`, `completed`, `blocked`); moving `blocked -> pending` resets `fixCycles` and clears stale owner |
| `/relay-assign-task` | TUI, Desktop & Chat | Assign an owner role (`planner`, `builder`, `reviewer`) and optional session ID to a non-running task |
| `/relay-add-check` / `/relay-remove-check` | TUI, Desktop & Chat | Add or remove a `command` or `playwright` verification check (`automated-required`, `manual-allowed`, or `not-applicable`; scope `task` or `final`; optional repo-relative `cwd` and `preflight: true` on task checks) in `draft` or `interrupted` |
| `/relay-edit-check` | TUI, Desktop & Chat | Edit an existing check in `draft` or `interrupted`: `/relay-edit-check <check# or name> \| <field=value> [\| ...]`. Supports `name`, `command`, `cwd`, `adapter`, `policy`, `scope`, `preflight`, and `reason`; blank `cwd` or `reason` clears it. Desktop provides an inline **Edit** form |
| `/relay-approve` / `/relay-withdraw` | TUI, Desktop & Chat | Request revision-bound `relay.approve` plan approval or withdraw a pending approval request |
| `/relay-start` / `/relay-interrupt` / `/relay-resume` | TUI, Desktop & Chat | Explicitly start an approved record (auto-unblocking blocked tasks), interrupt a running record with a reason, or resume an interrupted record (auto-retrying blocked tasks when no pending work remains) |
| `/relay-retry` | TUI, Desktop & Chat | `/relay-retry [task# \| all] [hint]` unblocks blocked task(s), resets `fixCycles`, attaches an optional one-time steering hint, and resumes immediately (works from `interrupted`, `approved`, or deadlocked `running`) |
| `/relay-manual-verify` | TUI, Desktop & Chat | Request `relay.verify` permission to record a manual verification note for an `unverified` `manual-allowed` check |
| `/relay-signoff` / `/relay-complete` | TUI, Desktop & Chat | Request `relay.signoff` permission to complete the record after all tasks and checks satisfy sign-off freshness (`/relay-complete` is TUI alias) |
| `/relay-cancel` / `/relay-close` | TUI, Desktop & Chat | Cancel the active Relay record or close the TUI panel and return focus to the composer (`/relay-close` is TUI only) |

## Keyboard Shortcuts

| Key | Scope | Action |
| :--- | :--- | :--- |
| `Ctrl+P` | OpenCode TUI | Open command palette and run any `Relay` command |
| `Esc` | Focused TUI Relay panel | Close `opencode-relay-orchestration:status` panel and return to the composer (`relay-panel-escape`) |
| `Cmd+K` / `Ctrl+K` | OpenCode Desktop | Open command palette and run `Relay status` |

## How It Works (Architecture & Internals)

### 1. Configuration Resolution & Role Validation (`parseConfig`, `effectiveConfig`, `validateSettings`)

`src/config.ts` resolves effective settings by merging static plugin options from `opencode.jsonc` (`parseConfig`) with persisted settings stored in OpenCode plugin storage under `relay/config` (`effectiveConfig`):

1. Static options (`roles`, `limits`, `widths`, `autoStart`, `explorer`, `brainstormFirst`, `reviewMode`, `enableProbe`) supply defaults (`maxRunningTasks: 1`, `maxFixCycles: 2`, `workerTimeoutMs: 1800000`, `widths: [1280, 390]`, `autoStart: true`, `explorer: true`, `brainstormFirst: true`, `reviewMode: "pragmatic"`, `enableProbe: false`).
2. Saved `relay/config` values override static options. Setting `explorer: false` strips `models.explorer` from the effective configuration.
3. `candidates()` filters enabled OpenCode models that support `tools`, are not `deprecated`, and (for `reviewer`) declare `image` input. `validateSettings()` validates every role model, variant, limit (`maxFixCycles` `0..5`, `maxRunningTasks` `1..4`, `workerTimeoutMs` `60000..3600000`), width (`1..4` integers in `320..3840`), `reviewMode` (`pragmatic` or `strict`), and boolean toggle before `relay.configure` approval.
4. Optional reviewer vision probes (`probeImage`) cache results in plugin storage under `relay/image-probes/<encodedModel>` (`probeKey()`).

### 2. Two-Phase Planner Flow, Chat Parity & Session Model Switching (`registerPlanner`)

`src/planner.ts` registers all 24 Relay slash commands in both `ctx.command.transform` and `ctx.session.hook('prompt')` (enabling plain-text Mobile chat and multi-line `/relay` prompts), plus the six planner tools (`relay_plan_add`, `relay_plan_submit`, `relay_plan_cancel`, `relay_status`, `relay_explore`, `relay_config_set`):

- When `/relay <task>` runs, Relay first checks effective configuration for `models.builder` and `models.reviewer` and fails fast with a `/relay-configure` message if either is missing (before creating a draft record, switching models, or prompting). When configured, it creates a `draft` record bound to `input.sessionID`, records the session's starting token totals (`tokensAtStart`), switches the session model to `roles.planner` if configured (otherwise keeping the current session model), and restores `previousModel` (recording `tokensAtEnd`) when the plan is submitted, cancelled, or closed.
- When `brainstormFirst !== false`, the prompt enforces **Phase 1: Brainstorm first** (prohibiting `relay_plan_add` and `relay_plan_submit` until read-only exploration and `question` alignment complete; open-ended tasks present 2-3 approaches with tradeoffs/risks/non-goals, while pasted concrete plans or explicit skip requests flag only concrete risks/gaps and ask one `Draft as-is` vs `Adjust plan` confirmation) followed by **Phase 2: Draft and submit plan** (targeting focused 1-concern / 1-2 file tasks of ~5-10 minutes, explicit non-goals on parser/checker tasks, and cap-safe Playwright specs). When `brainstormFirst === false`, the planner clarifies only when requirements are ambiguous, conflicting, or high-risk.
- `relay_explore` launches a read-only child session using `roles.explorer` with `edit`, `write`, `patch`, `apply_patch`, `multiedit`, `shell`, `subagent`, `question`, `relay.*`, and all planner/worker tools denied.

### 3. Revision-Bound Storage, Concurrency & Permission Gates (`createStore`, `evaluateApproval`, `lockdown`)

`src/store.ts` and `src/server.ts` persist records, runs, and evidence in OpenCode plugin storage using a single serialized write queue (`serialize()`) and optimistic revision checks (`expectedRevision`):

- Storage keys are namespaced per project: `relay/records/<projectID>/<recordID>`, `relay/runs/<projectID>/<recordID>/<runID>`, and `relay/evidence/<projectID>/<recordID>/<evidenceID>`. `migrate()` upgrades older schema versions automatically to `schemaVersion: 3`.
- `ctx.permission.hook('evaluate')` intercepts `relay.approve`, `relay.signoff`, `relay.verify`, and `relay.configure`, forces `effect = 'ask'` (unless already denied), and builds concise human-readable approval prompts (`evaluateApproval()`).
- While a session has an active Relay record or `/relay-configure` in progress, `lockdown()` adds a temporary `{ action: 'shell', resource: '*opencode*', effect: 'deny' }` rule (tracked under `relay/lockdown/<sessionID>`) so models cannot invoke the OpenCode CLI to self-approve prompts, and removes only plugin-owned rules when done.

### 4. Isolated Worker Orchestration & Structural File Scope (`createOrchestrator`, `validateAllowedPaths`, `checkScopeViolation`)

`src/orchestrator.ts` schedules up to `maxRunningTasks` concurrent tasks and alternates `builder` and `reviewer` child sessions:

- **Builder isolation & inactivity watchdog**: Denies `subagent`, `question`, `relay.*`, all planner tools, and `*opencode*` shell commands. When a task defines `allowedPaths`, `validateAllowedPaths()` (`src/scope.ts`) normalizes up to 20 repo-relative paths or globs (rejecting absolute paths, drive prefixes, UNC paths, `..` traversal, and control characters). During the builder run, `ctx.permission.hook('evaluate')` calls `checkScopeViolation()` to structurally deny `edit`, `write`, `patch`, `apply_patch`, and `multiedit` calls outside `allowedPaths`. Before and after each build, Relay captures a workspace snapshot (`git status --porcelain` in git repos or parallel fs fingerprint ignoring `.git`, `node_modules`, `.backups`, `.screenshots`, `.relay`) and stores the changed-file manifest under `relay/manifests/<projectID>/<recordID>/<buildRunID>`. Tool and model activity hooks reset the `limits.workerTimeoutMs` inactivity watchdog (default 30m) so long active builds complete while stalled workers escalate cleanly.
- **Reviewer isolation, ratchet & pragmatic consistency**: Denies `edit`, `write`, `patch`, `apply_patch`, `multiedit`, `shell`, `subagent`, `question`, `relay.*`, and all planner tools. Reviews receive verified plugin-run evidence, the changed-file manifest (with any out-of-scope edits called out), self-reported builder notes labeled as unverified data, and every collected screenshot attachment. On fix cycle 1+, a re-review ratchet forbids brand-new speculative edge-case findings not caused by the fix; in `pragmatic` mode (default), minor-only `changes` verdicts auto-approve while retaining minor notes. If a worker exits without calling `relay_report` or omits required attachment filenames from `inspected`, Relay sends a one-shot in-session recovery nudge before escalating.
- **Fix loop, deadlock guards & parent-chat alerts**: A reviewer `changes` verdict (with major findings in `pragmatic` mode, or any findings in `strict` mode) increments `task.fixCycles` and re-queues the builder while `fixCycles <= maxFixCycles`. Exceeding `maxFixCycles`, a builder `blocked` outcome, model pre-flight errors, timeouts, or deadlocked running states interrupt the record and steer the parent session (`ctx.session.synthetic`) with sanitized root-cause details and tailored recovery `Options:` commands. Mid-flight `addCheck`, `updateCheck` (`/relay-edit-check`), `removeCheck`, and `updateTaskScope` (`/relay-set-task-scope`) edits are supported on `interrupted` records while preserving completed tasks and sign-off validity; the edited plan requires fresh approval before restarting.

### 5. Verification Checks, Check Scopes & Screenshot Caps (`preflight`, `runCheck`)

`src/verify.ts` executes verification checks with plugin privileges after each task build, using the record directory unless the check specifies a relative `cwd`:

- **Check working directory**: Set `cwd: "packages/web"` with `command: "npm test"` to run in that subdirectory. Paths must be non-empty, repo-relative, and contain no `..` segments, absolute/drive prefixes, or control characters. Missing directories fail with `check cwd not found: <cwd>`. Relative Playwright `screenshotDir` paths resolve from the check working directory (default `packages/web/.screenshots` in this example). Use `cwd` rather than unsupported subdirectory CLI combinations such as `npm --prefix packages/web pack`; check validation rejects that combination. For packaging, use `command: "npm pack --dry-run"` with `cwd: "packages/web"`, or `npm pack --dry-run ./packages/web` from the record directory.
- **Edit an existing check**: `/relay-edit-check 1 | command=npm test | cwd=packages/web` changes the first check in one mutation. Use `cwd=` to return to the record directory. GUI **Edit** and TUI `relay-edit-check` expose the same revision-bound `updateCheck` operation on draft or interrupted plans.
- **Check scopes & preflight**: `scope: "task"` (default) runs after every task build (and supports opt-in `preflight: true` on read-only invariant checks to run before build 1 and interrupt early on dirty preconditions); `scope: "final"` defers on intermediate tasks and runs once on the final task review. Sign-off verifies that the approving final review started on or after every task's latest build so a subsequent rebuild cannot bypass final-gate checks.
- **Check policies**: `automated-required` must pass automatically; `manual-allowed` interrupts the record when `unverified` so a user can authorize a manual note via `relay.verify`; `not-applicable` requires a non-empty `reason` and is skipped.
- **Playwright detection & screenshot caps**: `preflight()` verifies `child_process` and resolves `playwright` / `@playwright/test` across local `node_modules`, Windows junctions/symlinks, parent `node_modules`, `NODE_PATH`, external verification scripts referenced in `check.command` (or npm scripts), and shared tool paths loaded via `createRequire(...)`. `runCheck()` spawns the check with a default 300s timeout (`timeoutMs` max `1800000` ms), captures the head and tail (up to 4,000 characters via `clipOutput`) of output, collects fresh PNGs written under `screenshotDir` (default `.screenshots`), hashes them with SHA-256, and enforces `MAX_SCREENSHOT_COUNT = 40` / `MAX_SCREENSHOT_BYTES = 50 MiB` per check and `MAX_REVIEW_SCREENSHOTS = 40` / `MAX_REVIEW_SCREENSHOT_BYTES = 50 MiB` per review.

### 6. Interactive OpenTUI & OpenCode Desktop Panel Architecture (`src/tui.ts`, `src/gui.tsx`, `src/rpc.ts`)

- **Typed RPC Bridge (`src/rpc.ts`)**: `RelayRpc` (`id: 'opencode-relay-orchestration'`) exposes `listRecords`, `getSnapshot`, `createRecord`, `mutate`, `requestApproval`, `withdrawApproval`, `listRuns`, `listEvidence`, `recordManual`, `signOff`, `validateConfig`, `probeImage`, and `exportReport`, plus the `changed` live-update event stream.
- **OpenTUI Panel (`src/tui.ts`)**: Renders structured OpenTUI `box`/`scrollbox` cards using live `ctx.theme` tokens for the active record hero, task list, verification evidence, pending approvals, and bottom role validation rows, with `Esc` focus handling and 23 slash/palette commands (including `relay-retry`, `relay-set-task-scope`, and `relay-edit-check`).
- **OpenCode Desktop Side Panel (`src/gui.tsx`, `src/gui.css`)**: Bundled to `dist/gui-experimental.cjs` via Vite (`npm run build`). Registers the `Relay` side panel (`relay-status`) and `/relay-status` command, supports draft and mid-flight task/scope/check forms, **Retry hint (optional)** + **Retry blocked** / **Retry task** controls, revision-bound approvals, manual verification notes, role validation/probing, expandable Audit summaries, and `Export Markdown` / `Copy Markdown` actions.
- **Redacted Markdown Export (`src/report.ts`)**: `auditMarkdown()` escapes Markdown/HTML metacharacters, redacts local absolute, home (`~/`), UNC, and `file://` paths as `[path]` while preserving `http(s)://` URLs and closing HTML tags, and shortens repeated task titles in Evidence and Reviews.

### 7. Agent Tools Registered by the Server Plugin

| Tool Name | Required Inputs | Optional Inputs | Behavior |
| :--- | :--- | :--- | :--- |
| `relay_explore` | `question` | *(none)* | Runs a read-only exploration child session with `roles.explorer` (when enabled) and returns its findings without altering the draft |
| `relay_plan_add` | *(at least one of `tasks` or `checks`)* | `tasks` (strings or `{ title, allowedPaths }`), `checks` (`name`, `command`, `cwd`, `adapter`, `policy`, `scope`, `preflight`, `reason`, `screenshotDir`) | Adds validated tasks (max 200) and verification checks (max 20) to the active session's `draft` record |
| `relay_plan_submit` | *(none)* | *(none)* | Submits the active `draft` plan for revision-bound `relay.approve` human approval and restores the session's previous model |
| `relay_plan_cancel` | `reason` (max 500 chars) | *(none)* | Cancels the active `draft` plan when exploration shows no work is needed or the user declines to proceed |
| `relay_status` | *(none)* | *(none)* | Returns effective Relay config summary, configured role models, record phase/tasks/checks/evidence, and approval state |
| `relay_config_set` | *(none)* | `roles`, `limits`, `widths`, `autoStart`, `explorer`, `brainstormFirst`, `reviewMode` | Validates settings against enabled OpenCode models (`validateSettings`) and requests `relay.configure` permission before saving to `relay/config` |
| `relay_report` | Builder: `outcome`, `summary`, `checks`; Reviewer: `verdict`, `summary`, `findings` | Reviewer: `inspected` (exact attached screenshot filenames) | Worker-only reporting tool called once by active builder or reviewer child sessions; never approves plans or signs off records |

### 8. Token Usage Breakdown

Inspection, approval, verification, and audit actions run outside the LLM; model tokens are spent only during interactive planning and worker execution:

| Operation | Token Cost | Why |
| :--- | :--- | :--- |
| Idle installation (before `/relay` or `/relay-configure`) | **Schema tokens only (0 turns)** | Registers the 7 `relay_*` tool schemas; never prompts models, runs checks, or creates records automatically |
| `/relay-status`, `/relay-audit`, `/relay-export`, `/relay-validate-config`, TUI/GUI panel actions | **0 tokens** | Runs over `RelayRpc` against plugin storage and local files without invoking a model |
| Automated verification checks (`command` and `playwright` adapters) | **0 tokens** | Spawned directly by `src/verify.ts` in Node.js; only concise evidence summaries and fresh PNGs pass to the reviewer |
| `/relay-probe-image` (when `enableProbe: true`) | **Minimal 1-turn vision probe (cached)** | Sends a 1-pixel image check to `roles.reviewer` and caches the result under `relay/image-probes/` |
| `/relay` brainstorming/planning, `relay_explore`, `builder`, and `reviewer` runs | **Model turn tokens (tracked per run)** | Runs configured role models; Relay records per-run input/output/reasoning/cache tokens plus planner session token deltas in the panel and Audit export |

## Directory & Storage Structure

Relay keeps orchestration state in OpenCode's plugin storage and writes only exported audit reports and Playwright screenshots to the project directory:

```text
<opencode plugin storage>/
├── relay/config                                  # Saved roles, limits, widths, autoStart, explorer, brainstormFirst, reviewMode
├── relay/records/<projectID>/<recordID>          # Schema v3 record (phase, revision, planRevision, tasks, checks, approvals)
├── relay/runs/<projectID>/<recordID>/<runID>     # Builder/reviewer run records, reports, durations, token counts
├── relay/manifests/<projectID>/<recordID>/<id>   # Plugin-verified changed-file manifests captured per build run
├── relay/evidence/<projectID>/<recordID>/<id>    # Adapter/manual check results, head+tail output, screenshot SHA-256 hashes
├── relay/lockdown/<sessionID>                    # Tracks plugin-owned *opencode* shell deny rules while active
└── relay/image-probes/<encodedModel>             # Cached optional reviewer vision probe results

<project-root>/
├── .screenshots/                                 # Default Playwright screenshotDir collected by verify.ts
└── .relay/
    └── reports/
        └── relay-<id8>.md                        # Redacted Markdown audit report written by /relay-export
```

## Configuration Options

Configure defaults under `"options"` in `~/.config/opencode/opencode.jsonc`, or manage them interactively via `/relay-configure` (which writes overrides to plugin storage under `relay/config`):

```jsonc
{
	"roles": {
		"planner": { "providerID": "anthropic", "id": "claude-sonnet-4-5" },
		"builder": { "providerID": "openai", "id": "gpt-5-codex" },
		"reviewer": { "providerID": "anthropic", "id": "claude-sonnet-4-5" },
		"explorer": { "providerID": "google", "id": "gemini-2.5-flash" }
	},
	"limits": {
		"maxRunningTasks": 1,
		"maxFixCycles": 2,
		"workerTimeoutMs": 1800000
	},
	"widths": [1280, 390],
	"autoStart": true,
	"explorer": true,
	"brainstormFirst": true,
	"reviewMode": "pragmatic",
	"enableProbe": false
}
```

| Option | Env Variable | Default | Description |
| :--- | :--- | :--- | :--- |
| `roles.<role>` | *(none)* | *(unset)* | `{ providerID, id, variant? }` assignment. No default models are shipped: `builder` and `reviewer` (must support `image` input) are required before `/relay` starts; `planner` is optional (uses the current session model if unset) and `explorer` is optional (omits `relay_explore` if unset) |
| `limits.maxRunningTasks` | *(none)* | `1` | Maximum concurrent tasks (`1` to `4` via `/relay-configure`) |
| `limits.maxFixCycles` | *(none)* | `2` | Maximum builder fix retries per task after reviewer `changes` verdicts (`0` to `5` via `/relay-configure`) |
| `limits.workerTimeoutMs` | *(none)* | `1800000` | Worker inactivity watchdog timeout in milliseconds (`60000` to `3600000` / 1 to 60 minutes; default 30m). Resets on tool and model activity |
| `widths` | *(none)* | `[1280, 390]` | `1` to `4` integer viewport widths (`320` to `3840`) required for Playwright UI checks and reviewer visual checks |
| `autoStart` | *(none)* | `true` | Automatically start task execution immediately after `relay.approve` plan approval (`false` requires `/relay-start` or GUI Start) |
| `explorer` | *(none)* | `true` | Enable the read-only `relay_explore` child session tool (`false` disables `relay_explore` and omits `models.explorer`) |
| `brainstormFirst` | *(none)* | `true` | Require Phase 1 alignment before drafting tasks in `/relay` (2-3 approaches for open-ended tasks; single `Draft as-is` vs `Adjust plan` confirmation when a concrete plan is supplied or skip is requested; `false` clarifies only when ambiguous) |
| `reviewMode` | *(none)* | `"pragmatic"` | Review strictness: `"pragmatic"` auto-approves minor-only `changes` verdicts while preserving minor notes; `"strict"` requires fixes for any reviewer `changes` verdict |
| `enableProbe` | *(none)* | `false` | Enable the explicit `/relay-probe-image` command and Desktop **Probe image** button for testing reviewer vision input |

## Development Checks

Requires Node.js `^22.15.0 || >=23.5.0` and `@opencode/plugin` `2.4.5`. Run the verification suite from the repository root:

```sh
npm test
npm run test:integration
npm run typecheck
npm run build
npm run test:gui
```

- `npm test` runs unit tests (`test/*.test.ts`) using Node's native test runner with `--experimental-strip-types`.
- `npm run test:integration` runs Relay-local scripted OpenCode SDK session tests (`test/integration/*.test.ts`) in memory using `@opencode/sdk` `2.4.5` with synthetic HTTP interception and zero outbound network calls.
- `npm run typecheck` runs `tsc --noEmit`.
- `npm run build` bundles `src/gui.tsx` and `src/gui.css` into `dist/gui-experimental.cjs`.
- `npm run test:gui` runs Playwright smoke and layout checks across mocked OpenCode Desktop widths via `test/gui-smoke.mjs`.

## License

MIT
