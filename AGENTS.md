# AGENTS.md

## Commands
- `bun run build` — Bundle TypeScript to `dist/index.js` (single file, Bun target)
- `bun start` or `bun dist/index.js` — Run the ACP adapter
- `bun run lint` — Type-check with `tsc --noEmit`
- `bun test src/` — Run tests with Bun's built-in test runner
- `bun run test:e2e:live` — Full-stack opt-in verification (binary + fake-CLI e2e + real Amp CLI + orb execution); needs an authenticated Amp CLI, consumes real Amp usage

## Architecture
This is an ACP (Agent Client Protocol) adapter that bridges Amp Code to ACP-compatible clients like Zed.

- `src/index.ts` — Entry point, redirects console to stderr (stdout reserved for ACP stream)
- `src/run-acp.ts` — Sets up the stdin/stdout JSON streams and uses the SDK protocol router to negotiate ACP v1 or v2 from `initialize`
- `src/agent-app.ts` — Builds the SDK 2 agent app, registers the v1 agent methods, and falls through to the extension-method handler
- `src/acp-client.ts` — Minimal client interface used by `AmpAcpAgent` and its tests; sends `session/update` notifications, custom client-bound notifications, and optional `session/request_permission` prompts
- `src/acp-v2.ts` — Experimental ACP v2 bridge selected when the client requests v2 (`AMP_ACP_PROTOCOL=v1|v2` overrides negotiation); translates v2 requests and updates around the existing v1 `AmpAcpAgent`, tracks running turns for resume snapshots, close, and delete, and replays history on `session/resume` with `replayFrom`. v1 remains the default for v1 clients
- `src/live-follow.ts` — Opt-in (`AMP_ACP_LIVE_FOLLOW=1`, v2 only) polling of Amp threads; reports turns the client did not start as out-of-turn updates
- `src/server.ts` — `AmpAcpAgent` class: handles session creation, listing, deletion, and closure; merges existing Amp threads into `session/list` when enabled and loads them directly by thread ID; reports side-effect-free `session/status` and `session/options`; drops never-used new sessions on close and shutdown; serializes prompts per session with a bounded queue, next-turn steering, and cancel semantics; asks ACP clients for tool approval (`session/request_permission`) when an API-backed Orb turn waits for one, falling back to a notice; advertises Amp slash commands; archives, unarchives, and retitles sessions through the Amp CLI; manages MCP config; and calls `@ampcode/sdk` (formerly `@sourcegraph/amp-sdk`)
- `src/amp-transport.ts` — Executes Amp through the CLI or SDK and manages native thread archival and renaming; explicit model selections use `--model` and `--effort` via the CLI when the thread is created, including SDK fallback for local and Orb sessions, and continued turns omit both; image turns use CLI JSON input locally or uploaded `--attach` files for Orbs; execute-mode turns wait for plugin hooks with `--plugin-ready-timeout` by default (`AMP_ACP_PLUGIN_READY_TIMEOUT`), and enabled waits use the CLI fallback because the pinned SDK has no equivalent option; thread creation options (speed, labels, visibility, Space, Orb size/provider/profile, Runner) map to CLI flags, SDK options, and API fields only on new threads; in a compiled binary, turns the SDK would run with the working directory's `@ampcode/cli` use the CLI instead
- `src/amp-api.ts` — Amp public API client; when `AMP_ACP_API_TOKEN_FILE` is set, runs Orb turns, reads thread history, and lists user threads through it instead of the CLI or SDK; forwards create-thread fields, steers running threads (`steer: true`), interrupts turns on cancel, uploads image prompts through resumable attachments, and surfaces pending tool approvals for ACP permission requests
- `src/thread-mapping-store.ts` — Persists durable ACP-session-to-Amp-thread mappings, session settings, title, pending title, archive state, and last-updated timestamp; lists and deletes records for session lifecycle operations; also accepts mappings keyed directly by Amp thread ID for threads loaded from `session/list`
- `src/thread-history.ts` — Exports Amp thread messages, title, and timestamp for `session/load` replay and metadata recovery; lists Amp threads through `amp threads list --json` for `session/list` when enabled
- `src/to-acp.ts` — Converts Amp stream events to ACP `sessionUpdate` notifications, including tool call names, raw output, file diffs, message IDs, and Amp todo calls as `plan` updates
- `src/mcp-config.ts` — Converts ACP MCP server configs to Amp SDK format
- `src/plugin-modes.ts` — Discovers agent modes from Amp plugins (`// @amp-agent-mode` comments in project/system plugin files, plus `amp plugins list` for Personal/Workspace plugins, cached 60s per cwd). Unknown but non-empty mode values pass through to Amp unchanged
- `src/agent-models.ts` — Discovers Amp's thread models and the efforts each accepts from `amp plugins show-agent-options --json` (cached 60s per cwd)
- `src/turn-usage.ts` — Aggregates a turn's token usage from Amp stream messages (last report wins per response id) for `PromptResponse.usage`, and exposes the latest model call's context total for `usage_update`
- `src/turn-events.ts` — Parses Amp MCP and permission-denial status from the stream and maps Amp stop reasons to ACP stop reasons
- `src/utils.ts` — Node-to-Web stream converters and the shutdown hook both protocol runners use (connection end, `SIGINT`, `SIGTERM`)

## Code Style
- TypeScript with ES modules (`"type": "module"` in package.json), use `.js` extension in imports
- Strict mode enabled; avoid `any` and type assertions unless necessary
- Use `console.error` for logging (stdout is for ACP protocol only)
- Error handling: throw `RequestError` from `@agentclientprotocol/sdk` for protocol errors
- Naming: camelCase for variables/functions, PascalCase for classes/interfaces
- Tests: `bunfig.toml` preloads `test/preload.ts`, which points `AMP_ACP_STATE_DIR` at a temp dir for every `bun test` run. A test that overrides it must restore the old value, not delete it
- Tests: unit tests that build `AmpAcpAgent` inject `discoverModels` and `discoverPluginModes`, so they never spawn the real `amp` CLI

## Update Protocol

Canonical documentation:

- `README.md` — Installation, configuration, and user-facing capabilities
- `AGENTS.md` — Architecture, development commands, and repository conventions
- `docs/mcp-passthrough.md` — MCP configuration behavior and troubleshooting
- `docs/npm-oidc-trusted-publishing.md` — npm publishing and release authentication

| Change type | README | Architecture list | Specialized docs |
|---|---:|---:|---:|
| User-facing capability | Yes | Maybe | Maybe |
| Architecture or state change | Yes | Yes | Maybe |
| MCP behavior | Yes | Maybe | `docs/mcp-passthrough.md` |
| Release or publishing | Maybe | No | `docs/npm-oidc-trusted-publishing.md` |
| Rename or removal | Yes | Yes | Affected docs |
