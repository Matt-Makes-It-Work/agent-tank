# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.0.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Fixed

- macOS: background usage polling no longer exhausts the system PTY pool. node-pty 1.1.0 leaked a `/dev/ptmx` descriptor on every spawn (two when a launch failed), so after enough refreshes other apps could not open a terminal and launches failed with `posix_spawnp failed.`. node-pty is now pinned to `1.2.0-beta.19`, which closes them ([#107](https://github.com/integry/agent-tank/issues/107)). If you hit this, restart Agent Tank once after upgrading to release the descriptors it already holds

## [0.10.0] - 2026-10-17

Breaking: usage responses use a new canonical shape and history moved to SQLite. See [Upgrading from 0.9.x](README.md#upgrading-from-09x).

### Verified

Verified with the following agent versions (versions checked on 2026-10-17):

- Claude Code `2.1.302`
- Antigravity CLI (`agy`) `1.4.0`
- Codex CLI `0.162.1`

### Added

- Antigravity: support the separate **Gemini 4 Argon** quota pool reported by `agy` 1.3.x. Its `GEMINI 4 ARGON` section is recognised as a group even without a `MODELS` suffix, so `Gemini 4 Argon Weekly Limit` is reported with `group: "Gemini 4 Argon"` and `cycle: "weekly"` (a `weekly` window with `model: "Gemini 4 Argon"` in `GET /status`), and a bare `Weekly Limit` in that section is qualified as `Gemini 4 Argon · Weekly Limit` instead of being attributed to the previous group
- `context_window` and `credits` on every canonical provider object (`GET /status`, `GET /status/:id`, `--once --json`), `null` when unknown. `context_window` is `{ total_tokens, used_tokens, used_percent, remaining_percent, model, source }`, where `source` is `cli` (reported by the CLI), `override` (config file) or `known-model` (built-in table in `src/context-window.js`). Claude and Antigravity get a size looked up from the model their CLI reports; Codex reports its own. `credits` is the Codex credit balance, `{ remaining, unit: "credits" }`; Claude's extra-usage dollar budget stays under `raw.usage.extraUsage`
- Codex: parse `Context window: N% left (X used / Y)` and `Credits: N credits` from `/status` into `usage.contextWindow` / `usage.credits`, and read the same values from the JSON-RPC app-server response when it reports them
- `contextWindows` config key to add or correct known model context windows, e.g. `{ "gpt-6-astra": 300000 }`
- Dashboard cards show a context-window row and a credits row when known, and both update after an auto-refresh poll or a card refresh without a page reload
- Codex history snapshots record `contextUsedPercent` (percent unit) and `credits` (`credits` unit, in `value`)
- Usage-history sparkline on each dashboard agent card: one hand-built inline-SVG line per tracked metric on a fixed 0–100% scale, with a legend of latest values and hover read-out. It is redrawn after every auto-refresh poll and card refresh without a page reload, and shows "Not enough history yet" until a metric has two points
- `--history-chart` / `--no-history-chart`, `AGENT_TANK_HISTORY_CHART` and the `history.chart` config key (default on). `GET /config` reports the effective value as `history.chart`, which is `false` whenever history recording is off (`store: "none"`)
- `GET /history/:id?view=chart` returns only plottable series (percent units, at least two points) with `{ t, percent }` points
- `src/history-series.js` exports `toChartSeries(series, options)`

### Changed

- Antigravity: descriptive prose lines (ending in `.`, `!` or `?`, or longer than eight words) on the `/usage` screen are skipped explicitly and can never become a model label. Quota parsing moved from `src/agents/agy.js` to `src/agents/agy-usage-parser.js`
- Usage history moved from `~/.agent-tank/history.json` to a SQLite database at `~/.agent-tank/history.db` (Node's built-in `node:sqlite`, no new dependency). Each refresh stores one row per metric in a normalised `usage_metrics` table, so a series is a single indexed query. The JSON file is no longer read or written, and existing JSON history is not migrated
- `GET /history/:id` now returns `{ agent, store, retention_days, series }` (`series` is `[]` for an account with no recorded metrics), where each series is `{ key, label, model, cycle, unit, points: [{ t, percent, value }] }`; it accepts `since`, `until` and `metric` query parameters. `GET /history` stats are now per-account row counts plus `store` and `path`
- `GET /config` reports the history backend as `history: { enabled, store, path, retentionDays, chart }`
- `src/snapshot-metrics.js` now exports `extractUsageMetrics(provider, usage)`, which returns a flat array of metric rows; `extractSnapshotMetrics` was removed
- History needs Node.js 22.5+. On older runtimes history is disabled with one startup warning and reported as `store: "none"`; refreshes are unaffected
- Add `--history` / `--no-history`, `--history-db <path>`, `AGENT_TANK_HISTORY`, `AGENT_TANK_HISTORY_DB`, and the `history.enabled` / `history.dbPath` config keys
- Usage that was not re-captured since it was last recorded (a failed refresh that keeps cached usage, or a refresh skipped by the cooldown) is no longer recorded again
- `AgentTank#stop()` closes the history database

- Usage responses now use a canonical provider shape shared by every provider: `id`, `provider`, `plan`, `status`, `last_updated`, `error`, and a `windows` list (`type`, `label`, `model`, `used_percent`, `remaining_percent`, ISO 8601 `resets_at`, `resets_in_seconds`, `pace` or `null`). The original per-provider payload is preserved under each provider's `raw` field. Response envelopes per endpoint:
  - `GET /status` and `--once --json` return `{ "providers": [...] }`
  - `GET /status/:id` returns a single canonical provider object
  - `POST /refresh` returns `{ "success": true, "providers": [...] }` (previously `status`)
  - `POST /refresh/:id` returns `{ "success": true, "provider": {...} }` (previously `status`)
- Add `getNormalizedStatus()` and `getNormalizedAgentStatus(id)` to the programmatic `AgentTank` API; `getStatus()` and `getAgentStatus(id)` still return the raw per-provider payloads
- Raw agent status gains `usageUpdatedAt`, the time usage was last captured. Refreshes that fail but keep cached usage still bump `lastUpdated` but not `usageUpdatedAt`; canonical `last_updated` and reset times are based on `usageUpdatedAt`, so they no longer drift forward after such failures
- Claude `/status` metadata now includes `loginMethod`, which is used to report the canonical `plan`

### Fixed

- Claude: metadata from `/status` was always `null` because the slash-command autocomplete menu was mistaken for the finished Status panel, so the canonical `plan` and `context_window` were `null`. Completion now requires the panel's `Version:` field followed by `Login method:`, `Model:` or `Session ID:`
- Antigravity: metadata was parsed before the CLI had started, so `model` was never set and `context_window` (including `contextWindows` overrides) could not apply. Agent Tank now waits for the startup banner and reads `version`, `email`, `model` (from the banner, never from a "no longer available" notice) and `plan`
- Antigravity: the plan shown next to the account in the banner (e.g. `Google AI Pro`) is reported as the canonical `plan` (`"google ai pro"`)
- Antigravity: a signed-out CLI showing the login menu next to a `Signing in...` spinner is reported as `Authentication required` instead of waiting out the spawn timeout
- Codex e2e tests accept the epoch-second `resetsAt` that the JSON-RPC app-server returns, and check the canonical `resets_at` is ISO 8601

### Documentation

- README: new "Upgrading from 0.9.x" section with before/after response shapes and history notes, and a troubleshooting entry for `null` `context_window` / `plan`

## [0.9.11] - 2026-09-29

### Verified

Verified with the following agent versions (versions checked on 2026-09-29):

- Claude Code `2.1.284`
- Antigravity CLI (`agy`) `1.2.12`
- Codex CLI `0.158.0`

### Added

- Monitor multiple accounts from the same provider using the repeatable `--agent provider[:alias][=config-path]` flag or the config file's `agents` array, with separate config directories, dashboard labels, history, and refresh endpoints
- Parse Codex model-specific rate-limit buckets alongside the main five-hour and weekly limits
- Include absolute `resetsAt` timestamps and limit `cycle` identifiers in Antigravity usage entries

### Changed

- Replace Claude's `weeklySonnet` usage field with `weeklyFable` in PTY and OAuth API parsing, dashboard display, history, and pace calculations; API consumers using `weeklySonnet` must update to the new field

### Fixed

- Recover swallowed Claude `/usage` commands without interrupting partially rendered usage or an active refresh, and parse metadata correctly from compact `/status` output
- Submit Codex slash commands through the newer command picker and accept weekly-only usage output without waiting for a missing five-hour limit
- Initialize the Codex app-server JSON-RPC connection and parse its current rate-limit response, including used percentages, window durations, and Unix reset timestamps
- Preserve Claude Fable allowances at zero usage and wait for delayed allowance rows before dismissing the usage dialog, while allowing accounts without Fable to complete
- Parse Antigravity's `Refreshes in` reset countdowns, including lines with leftover terminal box borders, and use the correct weekly or five-hour window for pace calculations

## [0.9.10] - 2026-06-15

### Fixed

- Recover Claude session usage from the `/usage` dialog even when its "Current session" row is captured mid-render in a corrupted state, instead of returning only weekly and Sonnet data (and timing out)
- Stop treating a partial Claude rate limit (e.g. the per-model/Sonnet breakdown) as an error: keep the fresh session and weekly data, omit only the rate-limited section, and surface a rate-limit error only when no usable data is returned

## [0.9.9] - 2026-06-15

### Fixed

- Parse the newer Antigravity "Models & Quota" usage screen, keeping each model group's weekly and five-hour limits as distinct, readable entries instead of collapsing them into two generic limits
- Dismiss the Antigravity usage modal before re-running `/usage`, fixing refreshes that alternated between success and a 35s timeout on the reused session
- Force-kill agent PTY processes that ignore `SIGTERM`/`SIGHUP` (e.g. `agy`, `codex`) so they no longer survive as orphaned processes after respawns or shutdown
- Clean up agent processes on `SIGINT` and `SIGHUP` in addition to `SIGTERM`, so detached/background runs shut down cleanly

## [0.9.8] - 2026-06-14

### Added

- Add `--background` (and `AGENT_TANK_BACKGROUND`) to start Agent Tank as a detached process that prints its PID and log path, then exits the parent command
- Add `AGENT_TANK_BACKGROUND_LOG` to set the background child's stdout/stderr log path, and `AGENT_TANK_BACKGROUND_GRACE_MS` to configure the parent's startup grace period before reporting success
- Warn at startup when other Agent Tank processes are already running, listing each PID with credential flags redacted, and including `kill` / `kill -9` instructions to stop them; the warning header is shown in bold red on an interactive terminal
- Document running Agent Tank from source in the README (clone, install, run, flags, prerequisites)

### Fixed

- Harden the debug output dump on the status page so malformed agent output can't crash the process

## [0.9.7] - 2026-06-05

### Changed

- Use chokidar polling for activity monitoring to reduce native watcher pressure on large CLI log trees
- Replace Gemini CLI support with Antigravity CLI (`agy`) using the interactive `/usage` command

### Fixed

- Fix Claude Code PTY one-shot stats checks against Claude Code 2.1 compact usage output
- Prevent Claude metadata fetch from crashing when the CLI exits before delayed PTY writes run
- Dismiss Claude `/status` metadata dialogs before sending `/usage` so one-shot usage checks can complete
- Parse compact Claude reset timestamps such as `Jun10,6pm(Europe/Berlin)`
- Wait for Claude's separate weekly Sonnet usage section before completing `/usage` parsing

## [0.9.5] - 2026-04-13

### Added

- Add a per-agent refresh cooldown with a default of 30 seconds, applied to manual refreshes, startup refreshes, and auto-refresh activity
- Add `--refresh-cooldown` and `AGENT_TANK_REFRESH_COOLDOWN` to reconfigure or disable the refresh cooldown

### Changed

- Prefer Docker bridge gateway discovery via `docker network inspect`, falling back to local interface detection only when Docker is unavailable

### Fixed

- Stop interval-mode auto-refresh from bypassing the central refresh guard
- Tighten Gemini CLI readiness detection so auth and agent-thinking screens are less likely to be misread as ready prompts

## [0.9.4] - 2026-04-12

### Added

- Bind to the local Docker bridge by default when `--host` is omitted, so containers on the same host can reach Agent Tank without exposing it publicly
- Add `--no-docker` and `AGENT_TANK_DOCKER` to disable Docker bridge binding explicitly

### Fixed

- Keep zero-usage reset times visible in the UI for Claude, Gemini, and Codex when reset information exists
- Remove trailing slashes from startup banner status page URLs

## [0.9.3] - 2026-04-11

### Added

- Add `--version` to the `agent-tank` CLI for quick version checks
- Log PTY and JSON-RPC subprocess PIDs when agent processes start

### Fixed

- Make `Ctrl+C` exits immediate again by avoiding reliance on a JS `SIGINT` handler
- Prevent shutdown races from respawning agent processes after teardown begins
- Guard PTY refresh, metadata fetch, and keepalive paths against restart during shutdown

## [0.9.2] - 2026-04-09

### Fixed

- Prevent Gemini agent crashes when the CLI process exits during authentication flows
- Avoid sending `Escape` while Gemini OAuth authentication is in progress, which could cancel login
- Improve Gemini trust prompt handling during command execution and slow startup scenarios
- Detect Gemini CLI unauthenticated/setup screens and report them clearly instead of surfacing a generic timeout

### Added

- Regression tests covering Gemini shell null-safety during delayed callbacks
- Gemini authentication-required status in the API response and a concise login instruction in the UI

## [0.9.0] - 2024-01-20

### Added

- Initial release
- Support for Claude Code CLI (`/usage` command)
  - Session usage percentage
  - Weekly usage (all models)
  - Weekly usage (Sonnet only)
  - Reset times
- Support for Gemini CLI (`/stats` command)
  - Per-model usage percentages
  - Reset times for each model
- Support for OpenAI Codex CLI (`/status` command)
  - 5-hour limit percentage
  - Weekly limit percentage
  - Model and account info
- Auto-discovery of installed LLM CLI tools
- HTTP API with JSON responses
- Built-in HTML status page dashboard
- Refresh endpoints for on-demand updates
- CORS support for cross-origin requests
- Cursor position query response for Codex compatibility
