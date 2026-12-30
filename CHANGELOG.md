# Changelog

## 0.15.0 - 2026-12-29

### Added

- List each discovered model's accepted reasoning efforts in `_meta.reasoningEfforts` on its **Model** option, so clients such as Paseo can offer effort choices before a session selects a model.
- Serve the standard ACP `session/status` and `session/options` methods and advertise their `sessionCapabilities` entries on ACP v1 and the v2 bridge. `session/status` reports `open` or `saved` without side effects, and `session/options` returns the config options a session would start with without creating, loading, or listing a session; unknown sessions return `-32002` with the session ID in `data`.
- Merge existing Amp threads into `session/list` when `AMP_ACP_LIST_AMP_THREADS=1` is set, or automatically when `AMP_ACP_API_TOKEN_FILE` is configured. Threads created in the Amp web app, CLI, or another ACP client appear in clients such as T3 Code's Native sessions picker, with title, `updatedAt`, archive state, and `cwd` filtering (CLI thread `tree` path or API repository/project). Local mapped sessions are listed once without duplicates. A listed Amp thread uses its thread ID as `sessionId`; `session/load` and ACP v2 `session/resume` accept it, replay history, persist a mapping, and continue the same thread.
- Complete the Amp API Orb transport: `_amp/session/steer` delivers into the running Orb turn with `steer: true`; `session/cancel` interrupts the Orb turn; image prompts upload through the resumable attachment endpoints and reference attachment URLs; pending tool approvals appear as ACP `session/request_permission` requests (or a warning notice when the client cannot ask) and are answered through the Amp approval endpoint; new threads forward `orbSandbox` (`AMP_ACP_ORB_SANDBOX`) and map ACP visibility values and Space URLs to the API's values. The API has no `pro` speed, so it fails with a clear error on API-backed Orbs. `AMP_ACP_API_BASE_URL` overrides the API base URL for workspaces with a custom domain.
- Expose thread creation options: a `speed` ACP config option (`standard`, `fast`, `plaid`, `pro`), plus environment variables for Orb size/provider/Chrome profile, Runner execution, labels, visibility, and Space. They map to Amp CLI flags, SDK options, and Amp API `POST /threads` fields, and are sent only when creating a new thread.
- ACP v2 bridge: `session/resume` with `replayFrom: { "type": "start" }` replays the full thread history, like v1 `session/load`.
- ACP v2 bridge: register `session/delete` and advertise `capabilities.session.delete`.
- Serve the ACP `session/archive`, `session/unarchive`, and `session/set_title` methods on ACP v1 and the v2 bridge, and advertise the `archive` and `title` session capabilities. Archive maps to `amp threads archive [--unarchive]`. Set title maps to `amp threads rename`, or to `--title` when Amp has not created the thread yet. On the v2 bridge, archiving a live session waits for the cancelled turn's final updates, like `session/close`.
- `session/list` takes the `archived` filter (`exclude` by default, `include`, `only`) and reports `archived` on every session.
- Negotiate ACP v2 automatically when a client requests protocol version 2 in `initialize`, without requiring `AMP_ACP_PROTOCOL=v2`; v1 clients keep using the v1 adapter.

### Fixed

- Offer Amp's standard reasoning efforts for discovered models that report `reasoning: true` with an empty `efforts` list, such as custom URL provider models like `moelove/deepseek-v4-flash`, instead of limiting them to `auto`.
- Upload Amp API Orb image attachments in the thread's personal or workspace scope, using the thread's project for continued threads, and retry in the other scope when Amp rejects an attachment.
- Pass `--plugin-ready-timeout` on execute-mode CLI turns (10 seconds by default, configurable with `AMP_ACP_PLUGIN_READY_TIMEOUT`, `0` disables, max 300) so Amp waits for plugins and does not skip `agent.start` / `agent.end` hooks. SDK turns use the CLI while the wait is enabled because the pinned SDK has no equivalent option.
- Derive session titles from the user's text after stripping client instruction and context wrappers, and pass the cleaned title to Amp with `--title` when a new thread is created. Continued threads are unchanged.
- Ignore T3 Code instruction text that trails after its wrappers when deriving session titles.
- Restore the thread's pinned model from exported `agentMode` or `threadModel.model` when loading an externally listed Amp thread with no saved selection.
- Keep UTF-16 surrogate pairs intact when truncating tool call titles, so an emoji at the 120-character boundary is not split into a broken character before the ellipsis.
- Cancel running turns when the adapter exits, and wait up to 3 seconds for the Amp CLI processes to exit. On `SIGTERM`, amp-acp exited right after it signalled Amp, so a tool Amp was running, such as `sleep 120`, kept running without a parent.
- ACP v2 bridge: a failed turn ends with `stopReason: "error"` and an `error` object instead of `refusal`, without a separate error notice. The model-rejection hint is now in that error.
- ACP v2 bridge: `session/close` and `session/delete` send the cancelled turns' final updates before they respond.
- ACP v2 bridge: `session/resume` rejects unsupported `replayFrom` cursors with `-32602`, and always sends a `running` or `idle` `state_update` before responding.
- ACP v2 bridge: content chunks always carry a `messageId`; when Amp's stream or a legacy exported message omits one, the bridge generates a stable id per message so strict v2 clients such as Lody keep the chunks.
- Resuming a session with a running or queued turn keeps the live session, so cancel and close still reach the turn.

### Changed

- The `amp-acp/thread/set-archived` extension still works. It now also records the archive state, so archived sessions leave the default `session/list`.

### Verification

- `bun run lint`
- `bun test src/` — 359 pass, 0 fail
- `bun run test:binary` — 33 pass, 3 skipped, 0 fail
- T3 Code, Zed, Lody, and Paseo completed real turns against Amp CLI, including model selection and reasoning effort.

## 0.14.0 - 2026-12-25

*Merry Christmas! Thank you to everyone who contributed, tested, and reported issues — your help is what brought amp-acp to where it is today.*

### Added

- Report turns that Amp starts by itself (schedules, GitHub events, subagents, messages from another Amp client) through the experimental ACP v2 bridge. Opt in with `AMP_ACP_LIVE_FOLLOW=1`.
- Run Orb turns through Amp's public API with a personal access token (`AMP_ACP_API_TOKEN_FILE`), for machines where the Amp CLI cannot start Orbs, such as Amp Boxes.
- Start new sessions on an Orb with `AMP_ACP_DEFAULT_EXECUTOR=orb`.

### Fixed

- Apply the selected reasoning effort. amp-acp sent it as `--features effort:<value>`, which Amp ignores; it now passes `--effort <value>` with `--model` when Amp creates the thread.
- Stop sending `--model` on continued turns. Amp rejects it on `threads continue` with "The --model flag is not enabled for your account". With a model selected, this broke each Orb turn after the first, and local turns that start a new CLI process, such as after `session/load` or a permission change.
- Reject **Model** and **Reasoning Effort** changes while the first prompt is still creating the thread. Only changes after Amp reported the thread ID were rejected, so a change made during that window was accepted while the running turn kept the previous selection, leaving the session state and its saved mapping permanently out of step with the thread.
- Keep the persisted reasoning effort on `session/load` and `session/resume` when the current model discovery reports a shorter effort list for the model. amp-acp narrowed the saved value to `auto` and then persisted the narrowed value, losing the original choice.
- Name the selected model when Amp refuses to create a thread with it. The turn error now starts with `Amp rejected the model "<model id>". Choose another model.`, followed by the original Amp error. This applies only to an explicit model selection and a failed thread creation with status 400; other errors are unchanged. ACP v1 errors and v2 error notices both carry the hint.
- Prebuilt binary: Orb turns no longer run the `@ampcode/cli` in the opened project's `node_modules`, which may be old. They use the Amp CLI from `AMP_CLI_PATH` or `PATH`. The binary also no longer copies Amp's native binary into that project's `node_modules`.
- Convert option ids in `config_option_update` for ACP v2 clients. The v2 bridge forwarded the v1 `id` instead of `configId`, so changing a config option could break the client's session (T3 Code failed to start the turn).
- Drop a session created by `session/new` that never receives a prompt on `session/close` or when the adapter exits (stdin closed, `SIGINT`, or `SIGTERM`), on ACP v1 and the experimental v2 bridge. A client that fails before its first prompt no longer leaves an empty session in `session/list`. Loaded, resumed, and used sessions are kept; `session/set_config_option` alone does not count as use.
- Stop Amp CLI processes on `session/close` and on exit through the experimental v2 bridge, as v1 already does.
- Advertise the terminal auth method to ACP v2 clients that declare terminal support. The v2 bridge passed the v2 capability object straight to the v1 agent, which tests `auth.terminal === true`; v2 clients send `auth: { terminal: {} }`, so `authMethods` was always empty and a signed-out client got a failed turn instead of the `--setup` login method.

### Changed

- The **Reasoning Effort** option lists only the efforts the selected model supports, read from `capabilities.efforts` in `amp plugins show-agent-options --json`. *Default* and agent modes offer only `auto`. Unsupported values return an invalid-params error.
- Changing the model, the reasoning effort, or the agent mode once the thread exists returns an invalid-params error naming all three. Amp pins the model and effort at creation and keeps the thread's model even when `threads continue` receives another `--mode`.
- Log a warning when `AMP_ACP_CONTINUE_LATEST` makes the first turn continue an existing thread, so a selected model or effort that Amp then ignores is not silently dropped.
- Update `@ampcode/sdk` to `0.1.0-20261221041518-g6a9e35f`.
- Update `typescript` to 7.1.2 and `@types/bun` to 1.5.0.

### Tests

- Point `AMP_ACP_STATE_DIR` at a temporary directory for every `bun test` run (`test/preload.ts`, loaded by `bunfig.toml`). Unit and binary tests no longer leave session files in `~/.local/state/amp-acp`.
- Stub model and plugin-mode discovery in unit tests that built an agent without it. `bun test src/` no longer runs the real `amp plugins show-agent-options` and `amp plugins list`, which could push "restarts the CLI process after a config change" past Bun's 5-second timeout.

## 0.13.0 - 2026-11-15

### Changed

- Replace the hardcoded `low`/`medium`/`high`/`ultra` Amp dial modes with Amp's model selector. The `amp-mode` config option becomes `amp-model` (**Model**), listing every model the installed Amp CLI reports via `amp plugins show-agent-options --json`, with a *Default* entry that lets Amp pick. Selecting a model uses `--model <provider/model>` for local and Orb turns, with CLI fallback when using the pinned Amp SDK. Agent modes registered by Amp plugins remain in the selector and keep using `--mode`. Saved model selections survive discovery failures; sessions persisted with old dial values load as *Default*. Set `AMP_ACP_DISABLE_SHOW_AGENT_OPTIONS=1` to skip the model discovery (tests use this).
- Update `@agentclientprotocol/sdk` from 1.9.0 to 2.4.0 and migrate to its app APIs: the v1 adapter now registers typed handlers on `agent()`, sends `session/update` as notifications, initializes the connection explicitly, and keeps custom extension methods on a raw request fallback. ACP v1 remains the default for Zed, Lody, and T3 Code; the experimental v2 bridge keeps its existing behavior.
- Update `@ampcode/sdk` to `0.1.0-20261028101623-g93a0da1`.

### Compatibility

- Model selection requires an Amp CLI with `--model` support. Older CLI versions may still list models through `show-agent-options` but reject the turn, so they are not supported for model selection; run `amp update` before selecting a model. Verified with Amp CLI `0.0.1794672034-g01d6fa`.

### Fixed

- Return the underlying Amp CLI or transport error to ACP clients instead of only `Internal error`, so failures such as an unsupported `--model` flag identify the cause.

- Reject embedded binary `resource` prompt blocks with an invalid-params error on ACP v1 and the experimental v2 bridge before starting a turn or invoking Amp.
- Restore `session/list` through the experimental ACP v2 bridge, including working-directory filtering and cursor pagination, so clients can discover and import persisted sessions.
- Keep current and saved session settings unchanged when a config option change is rejected during an active CLI prompt.
- Reject terminal Amp execution failures instead of returning a successful turn, without treating provider error text containing "aborted" as user cancellation.
- Stop advertising unregistered v1 lifecycle and steering extensions through the experimental ACP v2 bridge.
- Preserve native message IDs during session history replay instead of losing message boundaries.
- Replay completed native exported tool results with their tool IDs and output instead of emitting invalid ACP updates.

### Verification

- `bun run lint`
- `bun run build`
- `bun test src/` — 237 pass, 0 fail
- `bun run test:binary` — 17 pass, 3 skipped, 0 fail in clean CI
- T3 Code, Lody, and Zed each completed a real `moelove-deepseek` turn against this release.

## 0.12.0 - 2026-11-01

### Added

- Add an opt-in experimental ACP v2 adapter (`AMP_ACP_PROTOCOL=v2`) that returns `messageId` from `session/prompt`, streams `state_update` transitions, exposes v2 config options, and translates v1 plan and tool-call updates. ACP v1 remains the default.

### Changed

- Update `@agentclientprotocol/sdk` from 1.7.0 to 1.9.0, the final 1.x release. ACP v1 remains the default; the experimental v2 bridge includes the SDK's latest schema and negotiation fixes.

### Compatibility

- ACP v1 remains the default for Zed, Lody, T3 Code, and existing clients. No client configuration changes are required.
- ACP v2 is opt-in and experimental. The bridge returns `messageId` immediately, reports turns through `state_update`, and translates v1 plan and tool-call updates; it is not a native v2 implementation.
- `session/list` returns an empty list through the v2 bridge, and v2 permission prompts are not translated yet.
- SDK 2.x is not part of this release. The adapter stays on the final 1.x SDK to avoid the SDK 2 legacy connection API removal.

### Verification

- `bun run lint`
- `bun run build`
- `bun test src/` — 213 pass, 0 fail
- `bun run test:binary` — 16 pass, 3 skipped, 0 fail
- The compiled-binary ACP v2 e2e test covers initialize, `session/new`, immediate `messageId`, user message echo, and idle `state_update`.

## 0.11.0 - 2026-11-01

### Added

- Add a `reasoning-effort` ACP config option for local CLI sessions with `auto`, `none`, `minimal`, `low`, `medium`, `high`, `xhigh`, and `max`. amp-acp passes the selection to Amp as the `--features effort:<value>` thread feature and persists it across `session/load` and `session/resume`.
- Stream Amp thinking blocks as ACP `agent_thought_chunk` updates by default. Set `AMP_ACP_DISABLE_THINKING=1` to request plain `--stream-json` output instead.
- Serialize concurrent `session/prompt` requests per session, queue up to 32 follow-up prompts, and cancel both the active turn and queued prompts on `session/cancel`.
- Stream ACP `usage_update` events for the latest model call's context usage. Set `AMP_ACP_CONTEXT_WINDOW_SIZE` to match the model's context window; the default is `200000`.
- Map Amp `max_tokens` and `error_max_turns` to the corresponding ACP stop reasons instead of always returning `end_turn`.
- Report failed, denied, or registry-blocked MCP servers and Amp permission denials as ACP `notice` updates when the client advertises `session.notices`, with an agent-message fallback otherwise.
- Publish a `session_info_update` with a title derived from the first prompt (60 characters, whitespace collapsed) and an `updatedAt` timestamp after every turn. Persist both with the session mapping and restore them on `session/load` and `session/resume`; a title exported by Amp takes precedence during load.
- Advertise and implement `session/list`, `session/delete`, and `session/close`. Listing includes new sessions before their first prompt, filters by `cwd`, sorts by `updatedAt`, and paginates with an opaque cursor. Close cancels active and queued work but keeps the mapping; delete also removes the local mapping and is idempotent. Neither operation deletes the underlying Amp thread.
- Send richer tool updates: tool names, `in_progress` status, raw output, file diffs for edit and write tools, and Amp message IDs on content chunks.
- Convert Amp todo tool calls into ACP `plan` updates with the complete todo list, status and priority mapping, duplicate suppression, and no stray todo tool result.
- Add the `_amp/session/steer` extension for steering a running local session as the next queued turn, with `_amp/session/steer_applied` and `_amp/session/steer_failed` notifications and explicit `failed` outcomes for Orb sessions.
- Add native cancel-then-prompt steering for local CLI sessions. With `AMP_ACP_CANCEL_MODE=steer`, the adapter keeps the Amp input stream alive and writes the first prompt after cancellation with Amp's `steer` marker instead of treating it as ordinary queued input.
- Advertise Amp's built-in `/review`, `/ship`, `/update-base`, and `/refactor-commits` slash prompts alongside `/init`, and pass them through to the agent unchanged.
- Preserve ACP image prompts in local and Orb sessions. Local image turns use ordered text/image blocks over `--stream-json-input`; Orb turns upload private temporary files with `--attach` and remove them after success, failure, or cancellation. Images are no longer accepted and then silently dropped.
- Advertise a standard ACP terminal authentication method to clients that declare `clientCapabilities.auth.terminal`, while retaining the legacy terminal-auth metadata for other clients.

### Changed

- Local CLI sessions now keep one Amp process per ACP session and reset that process after an idle configuration change, so the next turn uses the new settings. Orb sessions continue to use the `@ampcode/sdk` transport.
- Session mappings now retain reasoning effort, title, and `updatedAt` alongside the existing permission mode, Amp mode, execution environment, and thread ID. `session/load` and `session/resume` restore them.
- Configuration changes made while a turn is active are rejected instead of silently applying to the wrong process.

### Compatibility

- ACP v1 remains the default and only protocol enabled by this release. The experimental ACP v2 bridge is not part of 0.11.0.
- Existing ACP clients continue to work without configuration changes; all new behavior is either additive or opt-in through an environment variable.
- Orb sessions continue to use the SDK transport and follow the mode's routing instead of the local reasoning-effort option.
- `AMP_ACP_CANCEL_MODE=steer` is opt-in. Without it, cancellation keeps the standard ACP behavior of terminating the local Amp process.

### Verification

- `bun run lint`
- `bun run build`
- `bun test src/` — 210 pass, 0 fail
- `bun run test:binary` — 15 pass, 3 skipped, 0 fail
- Manual ACP smoke tests with T3 Code (Beta), Zed, and Lody against a real Amp CLI. Native steering was verified by sending a long-running prompt, cancelling it, and observing the replacement prompt reach Amp with `steer: true`.

## 0.10.0 - 2026-10-09

### Added

- Run Amp threads in a remote Amp Orb by selecting **Orb** under **Execution Environment** in the ACP session configuration. Orb sessions always use the `@ampcode/sdk` transport; set `AMP_ACP_ORB_PROJECT` to override the project inferred from the session directory's git remote.
- Discover agent modes registered by Amp plugins (project, system, personal, and workspace — such as `grok45`) and list them in the Amp Mode selector alongside the built-in `low`, `medium`, `high`, and `ultra` modes. The `amp plugins list` discovery cache expires after 60 seconds per working directory, so a mode plugin installed while the adapter is running shows up in new sessions without a restart.
- Accept any non-empty Amp mode value and pass it through to Amp unchanged (`--mode <key>` or the SDK mode option); Amp is the authority on mode resolution and rejects unknown modes when the prompt runs. A session restored via `session/load` or `session/resume` keeps its persisted mode even when the mode's plugin is temporarily unloaded.
- Resume earlier sessions across amp-acp restarts with `session/load`: the persisted mapping restores the session's permission mode, Amp mode, and execution environment, replays prior messages from `amp threads export` (best-effort), and continues the same Amp thread.
- Persist the exact ACP `S-...` session to Amp `T-...` thread mapping so `session/resume` continues the same thread after an amp-acp restart.
- Advertise lifecycle protocol v1 in ACP capability metadata and expose custom native-metadata and archive/unarchive methods.
- Store mappings atomically in owner-only state storage without prompts, responses, credentials, or Amp settings.
- Answer each `session/prompt` with the turn's token usage (`PromptResponse.usage`), counted from the `usage` Amp reports on each model response. A response streamed as several messages that share an id is counted once. ACP marks the field experimental, and clients that do not read it are unaffected.

### Compatibility and migration

- Existing ACP clients can ignore the extension and continue using standard session and prompt methods.
- Sessions created before 0.10.0 do not have a durable mapping and therefore cannot use restart resume or lifecycle archival. A new session records its mapping on the first successful Amp thread initialization.
- Missing or mismatched mappings fail safely. amp-acp never infers lifecycle ownership from the latest thread, working directory, title, timestamp, or thread listing because those signals can select another CLI, editor, or concurrent session's thread.

### Verification

- Add protocol, persistence, restart-resume, archive/unarchive validation, CLI argument, security, and legacy-session coverage.
- Keep compiled-binary ACP client coverage aligned with real durable Amp thread ID syntax.
