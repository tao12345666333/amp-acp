# ACP adapter for Amp

[![CI](https://github.com/tao12345666333/amp-acp/actions/workflows/ci.yml/badge.svg)](https://github.com/tao12345666333/amp-acp/actions/workflows/ci.yml)
[![npm](https://img.shields.io/npm/v/amp-acp)](https://www.npmjs.com/package/amp-acp)

![Screenshot](img/screenshot.png)

Use [Amp](https://ampcode.com) from any [ACP](https://agentclientprotocol.com/)-compatible client. amp-acp negotiates ACP v1 or the experimental ACP v2 draft from the client's `initialize` request and has been verified with [T3 Code](https://github.com/pingdotgg/t3code), [Zed](https://zed.dev), [Lody](https://github.com/LodyAI/Lody), and [Paseo](https://github.com/getpaseo/paseo).

## Prerequisites

amp-acp uses the Amp CLI as its default execution runtime. Install the [latest Amp CLI](https://ampcode.com/manual#get-started), sign in, and verify it is available before installing the adapter:

```bash
amp login
amp --version
```

If your editor does not inherit your shell `PATH`, set `AMP_CLI_PATH` to the absolute path printed by `command -v amp` (macOS/Linux) or `where amp` (Windows).

## Verified clients

These clients can connect through the same stdio entry point, with no client-specific adapter build. amp-acp negotiates ACP v1 or the experimental v2 bridge from the client's `initialize` request:

| Client | How it connects | Verified ACP workflows |
|---|---|---|
| [T3 Code](https://github.com/pingdotgg/t3code) (Beta) | Local ACP provider | Sessions, prompt queue, cancellation, native cancel-then-prompt steering, plan updates, rich tool output, Native sessions listing and existing Amp thread import via `session/resume` |
| [Zed](https://zed.dev) | External agent and ACP Registry | Sessions, MCP passthrough, image prompts, reasoning effort, slash commands, session load/resume |
| [Lody](https://github.com/LodyAI/Lody) | Custom ACP agent | Sessions, tool calls, reasoning effort, cancellation, native cancel-then-prompt steering |
| [Paseo](https://github.com/getpaseo/paseo) | Custom ACP provider (`extends: "acp"`) | Sessions, provider/model discovery, existing Amp thread import via `session/load`, and follow-up continuation |

The adapters share the same session lifecycle implementation. Zed, Lody, and Paseo currently negotiate ACP v1; T3 Code 0.1.18 and newer request ACP v2. Set `AMP_ACP_PROTOCOL=v1` or `v2` to override negotiation for debugging and testing.

## Installation

### Option 1: Zed ACP Registry (Recommended)

Install Amp directly from Zed's ACP Registry:

1. In Zed, open the **Agent Panel**
2. Click **+**, then select **+ Add More Agents**
3. Search for **Amp** and install it

Zed will automatically download the correct binary for your platform.

### Option 2: Pre-built Binary

Download the adapter binary from the [GitHub Releases](https://github.com/tao12345666333/amp-acp/releases) page. The adapter itself has no JavaScript runtime dependency, but the Amp CLI described above is required for agent execution.

| Platform | Architecture | Binary |
|----------|-------------|--------|
| Linux | x64 | `amp-acp-linux-x64` |
| Linux | arm64 | `amp-acp-linux-arm64` |
| macOS | x64 (Intel) | `amp-acp-darwin-x64` |
| macOS | arm64 (Apple Silicon) | `amp-acp-darwin-arm64` |
| Windows | x64 | `amp-acp-windows-x64.exe` |

Download the binary for your platform, make it executable (`chmod +x` on Linux/macOS), and add to your Zed `settings.json` (open with `cmd+,` or `ctrl+,`):

```json
{
  "agent_servers": {
    "Amp": {
      "type": "custom",
      "command": "/path/to/amp-acp-darwin-arm64",
      "env": {
        "AMP_CLI_PATH": "/absolute/path/to/amp"
      }
    }
  }
}
```

### Option 3: npx

```json
{
  "agent_servers": {
    "Amp": {
      "type": "custom",
      "command": "npx",
      "args": ["-y", "amp-acp"],
      "env": {
        "AMP_CLI_PATH": "/absolute/path/to/amp"
      }
    }
  }
}
```

Requires Node.js 18+.

### Other ACP clients

T3 Code, Lody, Paseo, and other ACP clients can register the same executable as a custom stdio agent. Use the downloaded binary or `npx -y amp-acp` as the command, and pass `AMP_CLI_PATH` in the agent environment when the client does not inherit your shell `PATH`. The adapter does not require a client-specific build.

## Authentication

Run `amp login` before starting amp-acp. The adapter and CLI share the same Amp credentials. For headless environments, `AMP_API_KEY` is also supported. `amp-acp --setup` remains available as an interactive API-key setup fallback.

Clients that advertise `clientCapabilities.auth.terminal: true` receive a standard ACP terminal authentication method, which appends `--setup` to their configured agent invocation. Under ACP v2, the same applies to clients that advertise `capabilities.auth.terminal`. Other clients continue to receive the legacy `_meta['terminal-auth']` setup method for compatibility with Zed and other legacy clients.

![Auth Process](img/auth-process.png)

## Features

- **Streaming responses** — Amp messages, tool calls, and thinking are streamed in real-time via ACP
- **Rich tool updates** — tool calls include the tool name, start as `in_progress`, report raw output, and turn `Write`/`Edit`/`MultiEdit` inputs into ACP diffs; assistant chunks carry Amp's message ID
- **Image support** — Sends attached PNG, JPEG, GIF, and WebP images to Amp in local and Orb sessions, and handles image content blocks from Amp (base64 and URL)
- **MCP passthrough** — MCP servers configured in Zed are automatically passed through to Amp
- **Session configuration** — Choose local or Orb execution, configure permissions (*Default* or *Bypass*), select the model Amp runs, set reasoning effort, and choose serving speed (*Standard*, *Fast*, *Plaid*, or *Pro*) via ACP config options. The Model selector lists every model the installed Amp CLI offers (discovered via `amp plugins show-agent-options --json`) plus any agent modes registered by Amp plugins (project, system, personal, or workspace — such as `grok45` from the Workspace `official-modes` plugin). Leaving it on *Default* lets Amp pick. Model selection requires an Amp CLI with `--model` support; run `amp update` if selecting a model reports that the flag is unavailable. Amp fixes the model, the reasoning effort, the agent mode, and speed when it creates the thread, so amp-acp rejects **Model** (including agent modes), **Reasoning Effort**, or **Speed** changes once the first prompt starts, including while that turn is still running; start a new session to switch. Configuration changes rejected during an active CLI prompt leave both current and saved session settings unchanged.
- **Reasoning stream** — Amp thinking blocks are streamed as ACP `agent_thought_chunk` updates. Set `AMP_ACP_DISABLE_THINKING=1` to request plain `--stream-json` output instead
- **Reasoning effort** — pick one of the efforts the selected model supports through the ACP config options; amp-acp passes it as `--effort <value>` when Amp creates the thread
- **Prompt queue** — concurrent prompts for one session are serialized, and `session/cancel` cancels both the active turn and queued prompts
- **Experimental ACP v2** — automatically selected when `initialize` requests protocol version 2, with no environment variable required. The bridge returns `messageId` immediately, streams `state_update` transitions, and translates v1 plan and tool-call updates to v2 shapes
- **Live threads (ACP v2)** — set `AMP_ACP_LIVE_FOLLOW=1` to see turns that Amp starts itself, such as schedules, GitHub events, or messages from another Amp client, as they happen. See [Live threads](#live-threads)
- **Orbs through the Amp API** — set `AMP_ACP_API_TOKEN_FILE` to run Orb turns through Amp's public API instead of the Amp CLI. See [Orbs through the Amp API](#orbs-through-the-amp-api)
- **Steering extension** — clients that support `_amp/session/steer` can add a message to a running session; it is delivered as the next turn, or into the active turn on API-backed Orbs
- **Slash commands** — `/init` generates an `AGENTS.md`; Amp's built-in `/review`, `/ship`, `/update-base`, and `/refactor-commits` prompts are advertised and passed through unchanged
- **Conversation continuity** — Thread context is preserved across multiple prompts within a session
- **Session resume** — `session/load` reattaches to the underlying Amp thread after amp-acp restarts, so ACP clients can reopen earlier sessions
- **Session metadata** — each session publishes a title derived from the first prompt (client instruction and metadata wrappers are ignored, whitespace is collapsed, and the text is truncated to 60 characters) and an `updatedAt` timestamp after every turn via `session_info_update`; both are persisted with the session mapping and restored on load or resume, and a new Amp thread receives the cleaned title through `--title`
- **Session discovery and lifecycle** — `session/list` returns persisted sessions (including new sessions that have not started an Amp thread yet; a new session that never gets a prompt is dropped on close or process exit), and can also merge existing Amp threads; while `session/delete` and `session/close` cancel active and queued work. Delete removes only amp-acp's local mapping; the Amp thread itself is retained. `session/status` reports `open` or `saved` without side effects, and `session/options` returns the config options a session would start with without creating or loading one
- **Native thread lifecycle** — `session/archive`, `session/unarchive`, and `session/set_title` archive, unarchive, and rename the session's Amp thread. The older `amp-acp/thread-lifecycle` extension still works
- **Native steering** — local CLI sessions keep the Amp process alive across cancellation and send the replacement prompt with Amp's `steer` marker instead of queuing it as ordinary input
- **Token usage** — each `session/prompt` answers with the turn's token usage (`PromptResponse.usage`: input, output, cache reads and writes), counted from the usage Amp reports for each model response
- **Context usage and notices** — stream `usage_update` from the latest model call and map Amp stop reasons (`max_tokens`, `max_turn_requests`); report failed MCP servers and permission denials as ACP notices when the client supports them
- **Live plan updates** — Amp todo tool calls become ACP `plan` updates with the complete todo list, so clients can render progress instead of a raw tool call. Identical consecutive plans are suppressed

### Context usage and session notices

While a turn runs, amp-acp sends an ACP `usage_update` whenever the latest model call reports different context usage. `used` is that response's input, cache-read, cache-write, and output tokens; `size` comes from `AMP_ACP_CONTEXT_WINDOW_SIZE` and defaults to a conservative `200000`. Set the variable to the context window of the model you use if your client should display a more precise percentage. The final token totals remain available on `PromptResponse.usage`.

Amp stop reasons are mapped to ACP: `max_tokens` becomes `max_tokens`, `error_max_turns` becomes `max_turn_requests`, and cancellation remains `cancelled`. An `error_during_execution` result rejects the v1 prompt and emits its error message instead of returning a successful `end_turn`. Other execution errors keep their error message instead of being reported as a refusal.

When the client advertises `clientCapabilities.session.notices`, failed, denied, or registry-blocked MCP servers and Amp permission denials are sent as live `notice` updates. Clients without that capability receive the same information as an ordinary agent message so it stays visible in the transcript.

### Tool call updates

Tool calls are sent as ACP `tool_call` updates with the programmatic tool name, `in_progress` status, locations, raw input, and a ready-to-render summary. When the tool finishes, the matching `tool_call_update` carries the raw output unchanged, so clients can derive exit codes, command output, or file changes.

`Write`, `create_file`, `Edit`, `edit_file`, and `MultiEdit` calls also include ACP `diff` content with the file path and old/new text. A new file omits `oldText`. Amp reports absolute paths for these tools, so the diff path is usable directly.

Assistant, user, and thinking chunks include Amp's message ID when the stream provides one. Clients can use it to merge chunks that belong to the same message.

### Image prompts

ACP image blocks must contain base64 `data` and a supported `mimeType` (`image/png`, `image/jpeg`, `image/gif`, or `image/webp`). Unsupported types, empty data, and malformed base64 return an invalid-params error rather than running an incomplete prompt.

Embedded `resource` blocks support text only. Binary (`blob`) resources return an invalid-params error before starting an ACP v1 or v2 turn and before Amp execution, rather than being silently omitted. For images, use an ACP `image` block; resource links are forwarded as URI text, not uploaded as attachments.

Local image turns use Amp CLI's `--stream-json-input` with ordered text/image content blocks. Orb image turns use `--orb-execute --attach`: images are written to private temporary files, uploaded by Amp, and appended to the text prompt as Amp attachment URLs in image order. Temporary files are removed after execution, including failure and cancellation. Images are uploaded to Amp, not left as local paths the orb cannot read.

Image turns use these CLI routes even with `AMP_ACP_TRANSPORT=sdk`: the pinned SDK's streaming input schema accepts text only, and its Orb executor rejects streaming input. Text-only turns retain their existing transport. Use an Amp CLI supporting `--stream-json-input` and, for Orb images, `--attach` (verified with CLI `0.0.1793433646-gfaad62`). If the installed CLI lacks those flags or an upload fails, the prompt fails visibly; images are never silently omitted. See [Amp CLI](https://ampcode.com/docs/cli) and [SDK input types and remote executor restrictions](https://ampcode.com/docs/sdk/typescript).

### Native Amp thread lifecycle extension

Amp's streamed `session_id` is a durable `T-...` thread ID, distinct from amp-acp's `S-...` ACP session ID. amp-acp persists that exact mapping under `$XDG_STATE_HOME/amp-acp/sessions` (or `$AMP_ACP_STATE_DIR/sessions`) so `session/resume`, `session/load`, and native archival remain safe after adapter restarts. It never reconstructs the relationship from a working directory, title, timestamp, or thread listing.

Mappings are small JSON records written atomically to an owner-only state directory (`0700`) with owner-only files (`0600`). They contain the ACP session ID, Amp thread ID, and the session's permission mode, Amp mode, reasoning effort, and working directory — never prompts, responses, or credentials.

Compatible ACP clients can detect protocol revision 1 at `agentCapabilities._meta["amp-acp/thread-lifecycle"]` and use these custom methods:

- `amp-acp/session/native-metadata` with `{ "sessionId": "S-..." }` returns `{ "version": 1, "sessionId": "S-...", "ampThreadId": "T-..." | null }`.
- `amp-acp/thread/set-archived` with `{ "sessionId": "S-...", "threadId": "T-...", "archived": true | false }` validates both IDs against the persisted mapping, then invokes `amp threads archive <thread-id>` or `amp threads archive --unarchive <thread-id>` directly without a shell.

The extension does not close a live session. It records the archive state like `session/archive` does, so `session/list` reports it. Missing or mismatched mappings fail safely instead of selecting another Amp thread.

New clients should use the ACP methods under [Archive and title](#archive-and-title) instead.

Existing ACP clients remain compatible and can ignore the extension metadata. Sessions created before 0.10.0 have no durable mapping, so they cannot be resumed or archived through this extension; starting a new session and completing its first prompt creates the mapping. Inferring a mapping from Amp's latest thread is deliberately forbidden because another CLI, editor, or concurrent session may have created a newer thread. The separate `AMP_ACP_CONTINUE_LATEST=1` option below remains an explicit request to continue the latest thread for a new session, not a lifecycle recovery mechanism.

### Orb execution

Select **Orb** under **Execution Environment** in the ACP session configuration to run the Amp thread in a remote Amp Orb. Text-only Orb sessions use the `@ampcode/sdk` transport, even when local execution uses the default CLI transport. Orb image turns use the CLI `--orb-execute --attach` route described under [Image prompts](#image-prompts).

The prebuilt binary also uses the CLI for Orb turns when the directory it starts in, or a parent, has `node_modules/@ampcode/cli`. Otherwise the SDK would run that project's copy, which may be old. The binary never writes to a project's `node_modules`.

By default, Amp infers the project from the Git remotes of the directory supplied by the ACP client. Set `AMP_ACP_ORB_PROJECT` to an Amp project reference (`namespace/name`, `owner/repo`, or a repository URL) to override that inference.

Permissions, MCP servers, skills, and enabled tools supplied by the local client do not apply inside an Orb. Configure them on the Amp project instead. Authentication must have access to Amp Orbs and to the selected project.

A gated live end-to-end test exercises this path against a real Amp account: `AMP_ACP_ORB_LIVE_E2E=1 bun run test:e2e:orb`. It creates a session in this repository, switches the execution environment to Orb, and runs one turn with Amp's default model. It consumes Amp credits and requires orb access to the project inferred from the git remote.

Set `AMP_ACP_DEFAULT_EXECUTOR=orb` to start new sessions on an Orb without selecting it each time.

#### Orbs through the Amp API

By default an Orb turn needs an Amp CLI that may start Orbs. On some machines it may not: on an [Amp Box](https://ampcode.com/docs/boxes), the CLI uses the Box's built-in credential, which can only start threads on the Box itself. Point `AMP_ACP_API_TOKEN_FILE` at a file holding a personal access token to use [Amp's public API](https://ampcode.com/api/external) instead:

```sh
AMP_ACP_API_TOKEN_FILE=~/.config/amp-acp/token AMP_ACP_DEFAULT_EXECUTOR=orb amp-acp
```

The token needs the scopes `amp.api:threads:write`, `amp.api:threads.meta:read`, and `amp.api:threads.contents:read`, plus `amp.api:projects:read` to find the project for a repository. It is read from the file for each request, so it can be replaced without a restart, and it stays out of the process environment. Local sessions still use the Amp CLI. Set `AMP_ACP_API_BASE_URL` to the workspace's custom domain API base, such as `https://amp.example.com/api/v2`, when it differs from `https://ampcode.com/api/v2`.

Differences from the CLI route:

- Replies arrive per complete message, checked every 2 seconds, not per token.
- Cancelling interrupts the Orb turn through `POST /threads/{threadID}/interrupt`, so the Orb stops working. Closing the ACP session does the same.
- Image prompts upload through the resumable attachment endpoints (`POST /api/v2/attachments/resumable` prepare/PUT/complete) and reference the completed attachment URLs on the message. Personal projects use Amp's personal attachment scope, workspace projects use the workspace scope, and a rejected attachment retries in the other scope. An image-only prompt sends `Attached image.` as its text.
- When the running Orb thread waits for a tool approval, amp-acp reads the thread's pending approvals and asks the ACP client with `session/request_permission` (approve/deny), then answers the Amp approval endpoint. A client without permission requests gets a warning notice and can approve or deny in Amp. A cancelled or denied permission rejects the tool call.
- A new thread forwards `speed`, `title`, `labels`, `visibility`, `orbSize`, `orbProvider`, `orbSandbox`, and `spaceID` from the session and the [thread creation options](#thread-creation-options). ACP visibility values map to the API's sharing values (`workspace` to `workspace_shared`, `group` to `group_shared`, `public`/`unlisted` to `public_unlisted`). The API has no `pro` speed, so selecting it fails with a clear error before starting an Orb.
- `_amp/session/steer` delivers a message into the running Orb turn through `POST /threads/{threadID}/messages` with `steer: true`.
- The project is the Amp project whose repository matches the `origin` remote; without a match the Orb starts without a project. `AMP_ACP_ORB_PROJECT` overrides this.
- `session/load` history is also read through the API.

### Continuing the latest thread on session start

When the environment variable `AMP_ACP_CONTINUE_LATEST=1` is set, the first prompt in a fresh ACP session will continue the most recent Amp thread on this installation (equivalent to `amp threads continue`) instead of starting a new one. Useful when the ACP session follows on from prior `amp` CLI activity (for example, a one-shot `amp -x` invocation) and you want the chat to inherit that context. Off by default.

### Resuming sessions

amp-acp advertises the ACP `loadSession` capability. Once a prompt has started an Amp thread, the ACP session ID is mapped to that thread in the durable session store described above (`$XDG_STATE_HOME/amp-acp/sessions`, one file per session; respects `%LOCALAPPDATA%\amp-acp` on Windows and can be overridden with `AMP_ACP_STATE_DIR`). The store also records the session's permission mode, Amp mode, and execution environment, so when a client calls `session/load`, amp-acp restores those settings and continues the same thread (equivalent to `amp threads continue <id>`), even across amp-acp process restarts.

During `session/load`, prior messages are replayed to the client as `session/update` notifications (user/agent messages, thinking, and tool calls) using `amp threads export`, so the client can rebuild the transcript. Replay is best-effort: if the export fails, the session still loads and the thread still continues with full server-side context.

Replayed content preserves the export's `protocolMessageID`, falling back to its legacy `messageId` (numeric IDs become strings), in the standard ACP `messageId` field. Missing IDs stay absent; the adapter does not infer message identity from text or timestamps.

Native exported tool results with `run.status: "done"`, a nonempty tool ID, and a result replay as completed ACP tool updates. String results remain text, and JSON results are serialized as text. Other native result states are skipped, leaving their replayed tool calls in progress. Native error-state variants and binary tool results are not mapped.

### Session title and timestamp

amp-acp sends the standard `session_info_update` notification with a human-readable `title` and an ISO 8601 `updatedAt` timestamp. The title comes from the first user prompt: client instruction and context wrappers (such as T3 Code's `<t3_code_instructions>` block, `<user_request>` notice, `<runtime_info>`, and `<pull_request_linking>`) are ignored, whitespace is collapsed, the text is truncated to 60 characters, and a first turn with no remaining text falls back to `Amp session`. amp-acp never calls a model to summarize the session.

A new Amp thread receives the derived title through `--title` (or the SDK `title` option) when it is created; continued threads keep Amp's stored title. Both values are stored alongside the ACP-to-Amp mapping and restored by `session/load` and `session/resume`. During `session/load`, a title or timestamp exported by `amp threads export` takes precedence, so a title renamed in Amp remains authoritative. A title set with `session/set_title` replaces the derived one; see below.

### Session discovery and lifecycle

amp-acp advertises `sessionCapabilities.list`, `delete`, `close`, `resume`, `archive`, `title`, `status`, and `options`.

- `session/list` returns persisted sessions filtered by `cwd` when supplied, newest `updatedAt` first. A session appears as soon as it is created, before its first prompt starts an Amp thread. Results are paginated with an opaque `nextCursor`.
- Set `AMP_ACP_LIST_AMP_THREADS=1` (or rely on `AMP_ACP_API_TOKEN_FILE`, which enables it automatically) to merge existing Amp threads into `session/list`. Amp threads created in the web app, CLI, or another ACP client then appear in clients such as T3 Code's Native sessions picker, with their title and `updatedAt`. Amp threads already mapped to an ACP session are listed once, under the ACP session. A supplied `cwd` filters CLI-listed threads by their `tree` path and API-listed threads by matching repository or project. Archived Amp threads are marked and follow the `archived` filter.
- An Amp thread that has no local mapping is listed with its Amp thread ID as `sessionId`. `session/load` (and ACP v2 `session/resume`) accepts that thread ID, replays the thread history, and continues the same Amp thread; the mapping is persisted when the session is loaded. `session/delete` removes only the local mapping and never deletes the Amp thread.
- A session created by `session/new` that never receives a prompt is dropped on `session/close` or when the adapter exits (stdin closed, `SIGINT`, or `SIGTERM`). A client that fails before its first prompt leaves no empty session behind. `session/set_config_option` alone does not count as use. Sessions loaded or resumed from an earlier process are never dropped, and neither is a session another adapter process has used since. A killed process (`SIGKILL`) cannot clean up.
- When the adapter exits (stdin closed, `SIGINT`, or `SIGTERM`), it cancels running turns and waits up to 3 seconds for the Amp CLI processes to exit, so Amp can stop the tools it started.
- `session/close` cancels the active turn and any queued prompts, then releases the in-memory session. The persisted mapping stays, so `session/load` can reopen it later, unless the session never received a prompt.
- `session/delete` does the same cancellation and removes the local mapping. It does **not** delete or archive the underlying Amp thread; the thread remains available through the Amp CLI. Delete and close are idempotent, including for unknown session IDs.
- `session/status` reports `open` for a live in-memory session and `saved` for a persisted session without loading, changing, or attaching it. An unknown session returns `-32002` with the requested `sessionId` in `data`.
- `session/options` returns the config options a session would start with for `cwd` without creating or listing a session, sending notifications, or connecting MCP servers. With `sessionId`, it returns the options for that live or saved session without loading it; an unknown session returns `-32002`.

Deleting a session also makes later `session/load` and `session/resume` calls fail with an unknown-session error until a new mapping is created.

Resuming a session while a turn is running or prompts are queued keeps that live session, so `session/cancel` and `session/close` still reach the turn.

### Archive and title

These methods work on any stored session, loaded or not. An unknown session returns `-32002`.

- `session/archive` closes the session if it is loaded, then runs `amp threads archive <thread-id>`. `session/unarchive` runs `amp threads archive --unarchive <thread-id>` and does not load the session. Both return `-32602` until the first prompt has created an Amp thread. Archiving an archived session succeeds.
- `session/list` hides archived sessions by default. Pass `archived: "include"` or `"only"` to see them; other values return `-32602`. Every listed session carries `archived: true | false`.
- `session/set_title` collapses whitespace and truncates to 60 characters, then returns the stored title. An empty title returns `-32602`. If the thread exists, amp-acp runs `amp threads rename <thread-id> -- <title>`. If not, it stores the title and passes it as `--title` when Amp creates the thread. A loaded session also gets a `session_info_update`.

The archive state and a pending title are stored with the session mapping. The ACP v2 bridge serves the same methods and advertises `capabilities.session.archive`, `title`, `status`, and `options`.

### Thread creation options

Speed is an ACP config option (`speed`) for new sessions: `standard` (default) omits the flag, and `fast`, `plaid`, and `pro` map to `--features <value>` on the CLI. The Amp API accepts `fast` and `plaid`; `pro` is CLI-only and fails with a clear error on API-backed Orb sessions. Amp fixes speed when it creates the thread; changing it afterward returns `-32602`.

These environment variables configure additional thread creation options. They apply only when amp-acp creates a new Amp thread and are omitted on continued turns:

| Environment variable | CLI flag / API field | Notes |
|---|---|---|
| `AMP_ACP_THREAD_LABELS` | `--label` (repeated) / `labels` | Comma-separated labels |
| `AMP_ACP_THREAD_VISIBILITY` | `--visibility` / `visibility` | `private`, `unlisted`, `public`, `workspace`, or `group`; invalid values are ignored |
| `AMP_ACP_THREAD_SPACE` | `--space` / `spaceID` | Space URL or ID |
| `AMP_ACP_ORB_SIZE` | `--orb-size` / `orbSize` | Orb sessions only |
| `AMP_ACP_ORB_PROVIDER` | `--orb-provider` / `orbProvider` | Orb sessions only |
| `AMP_ACP_ORB_SANDBOX` | API `orbSandbox` | Orb sessions only; requires the Amp API transport (`AMP_ACP_API_TOKEN_FILE`), ignored otherwise |
| `AMP_ACP_ORB_PROFILE` | `--profile` | Orb sessions only; Desktop Chrome profile |
| `AMP_ACP_RUNNER_ID` | `--executor runner:<id>` / SDK `runnerId` | Local sessions only; starts the new thread on a runner |
| `AMP_ACP_RUNNER_DIR` | `--runner-dir` / SDK `runnerDir` | Used with `AMP_ACP_RUNNER_ID` |

### Amp execution transport

By default, amp-acp executes the installed Amp CLI directly through its streaming JSON interface. Set `AMP_ACP_TRANSPORT=sdk` to use `@ampcode/sdk` as a compatibility fallback. Both transports accept plugin agent modes (see below). Explicit model selections and image turns use the CLI even with the SDK transport, including Orb sessions, because the pinned SDK has no `--model` option and cannot stream image input. The prebuilt binary also uses the CLI when the SDK would pick a project's `@ampcode/cli` (see [Orb execution](#orb-execution)).

Execute-mode CLI turns pass `--plugin-ready-timeout 10` by default so Amp waits for plugins before starting a turn and does not skip `agent.start` / `agent.end` hooks. Set `AMP_ACP_PLUGIN_READY_TIMEOUT` to another number of seconds (maximum 300); `0` disables the wait. Invalid values fall back to 10, and values above 300 clamp to 300. Because the pinned SDK has no equivalent option, enabled SDK turns also use the CLI route; set `AMP_ACP_PLUGIN_READY_TIMEOUT=0` to keep SDK turns on `@ampcode/sdk`.

### Plan updates

When Amp calls its todo tool (`TodoWrite` or `todo_write`), amp-acp converts the todo list into an ACP `plan` update instead of a raw tool call. Each update contains the complete list, as ACP requires, with `pending`, `in_progress`, or `completed` statuses and `high`, `medium`, or `low` priorities (`medium` is used when Amp does not provide one). Empty entries are skipped; an empty todo list clears the plan. Consecutive identical plans are not sent twice.

The matching successful todo tool result is suppressed so clients do not show a stray tool result for a call they never received. A failed todo write is surfaced as a failed `tool_call_update`.

### Model selection

Amp replaced the built-in `low`, `medium`, `high`, and `ultra` dial modes with a model selector, and amp-acp follows: the **Model** config option lists every model the installed Amp CLI reports via `amp plugins show-agent-options`, with *Default* first — selecting it (or leaving the selection alone) lets Amp pick the model for the thread.

Selecting a model passes it to the Amp CLI as `--model <provider/model>` for both local and Orb sessions when the thread is created. Later turns continue the thread without `--model`: Amp pins the model per thread and rejects the flag on `threads continue`. Once the thread exists, amp-acp rejects a new Model selection with an invalid-params error. SDK sessions with an explicit model use the CLI fallback rather than ignoring the selection. The selection is persisted with the session mapping and restored by `session/load` and `session/resume`, even when model discovery is unavailable — sessions persisted with the old dial values load as *Default*.

The selector can list models that Amp's server refuses when it creates the thread. The turn then fails with a 400 that does not name the model. amp-acp puts `Amp rejected the model "<model id>". Choose another model.` on the line before the original error. It does this only for an explicit model selection and a failed thread creation with status 400. Other errors are unchanged.

Set `AMP_ACP_DISABLE_SHOW_AGENT_OPTIONS=1` to skip the CLI discovery (tests use this). The adapter caches a successful result in memory for 60 seconds per working directory and CLI path. If a refresh fails or returns malformed output, new sessions can use the last successful list for up to five minutes from the original lookup. The adapter waits 30 seconds between refresh attempts while that list is usable. A successful empty list clears the old models. Without a usable list, new sessions show *Default* plus any plugin agent modes and the next session can retry immediately. Restored sessions retain their saved selection.

### Plugin agent modes

Amp plugins can register custom agent modes with `amp.registerAgentMode(...)` plus a matching `// @amp-agent-mode {"key":"...","label":"..."}` metadata comment in the plugin source (see [Amp's plugin docs](https://ampcode.com/manual#plugins)). Examples include `grok45` from `@amp/grok-45-mode` or any mode listed on the [Modes page](https://ampcode.com/modes) under *Agent Mode Plugins*.

amp-acp auto-discovers these modes and appends them to the Model selector in your ACP client. For example, with the Workspace `official-modes` plugin loaded you get:

```text
Model  [Default ▾]
  Default
  anthropic/claude-opus-5-5
  openai/gpt-6-sol
  ...
  Grok 4.5
```

Discovery uses two sources, in Amp's plugin precedence order (project, then system, then personal/workspace):

- `// @amp-agent-mode` comments in project plugins (`.amp/plugins` under the session cwd) and system plugins (`~/.config/amp/plugins` on macOS/Linux, `%USERPROFILE%\.config\amp\plugins` on Windows). These supply both the mode key and its label.
- `amp plugins list`, which reports every plugin Amp actually loaded — including Personal and Workspace plugins that are not on the local filesystem. Mode keys from that listing that were not already found locally are appended (the CLI does not print labels, so the key is used as the display name).

Set `AMP_ACP_SYSTEM_PLUGIN_DIR` to point at a different system plugin directory. Set `AMP_ACP_DISABLE_PLUGIN_LIST=1` to skip the CLI listing (tests use this). Agent modes are passed through as-is to the Amp CLI (`--mode <key>`) or the Amp SDK; Amp rejects keys that do not match a loaded agent.

The `amp plugins list` result is cached for 60 seconds per working directory, so a mode plugin installed while amp-acp is running appears in the selector of new sessions within about a minute, without an adapter restart.

The selector lists the discovered entries, but the adapter accepts any non-empty value: a discovered model id or a `provider/model` value uses `--model`, and anything else passes through to Amp unchanged as an agent mode (`--mode`). Amp is the authority on selection resolution: it rejects unknown values when the prompt runs. This keeps amp-acp forward-compatible — including an agent mode plugin installed moments ago, before discovery picks it up. Likewise, a session restored via `session/load` or `session/resume` keeps its persisted model or agent mode even when discovery no longer lists it; the value stays visible and selected in the option list.

### Reasoning effort

The ACP config option **Reasoning Effort** selects how much reasoning the selected model performs.

The option always offers `auto`, which uses the model's default. Other values come from the model's `capabilities.efforts` in `amp plugins show-agent-options --json`, out of `none`, `minimal`, `low`, `medium`, `high`, `xhigh`, and `max`. *Default* and agent modes offer only `auto`, because Amp accepts `--effort` only together with `--model`. A model missing from discovery offers every value and Amp validates the choice; a discovered model that reports `reasoning: true` with an empty effort list (common for custom URL provider models such as `moelove/deepseek-v4-flash`) also offers every value. Setting an effort the model does not list returns an invalid-params error. Switching to a model that lacks the current effort resets it to `auto`. Each **Model** option also carries that model's efforts in `_meta.reasoningEfforts`, so clients such as Paseo can offer efforts before a model is selected.

amp-acp passes the value as `--effort <value>` next to `--model` when Amp creates the thread, for local and Orb sessions. Amp pins the effort per thread and rejects `--effort` on `threads continue`, so later turns omit it and amp-acp rejects effort changes once the first prompt starts. The selection is persisted with the session mapping and restored by `session/load` and `session/resume`, even when the current discovery no longer lists that value for the model: loading keeps the saved effort selected instead of resetting it to `auto`.

Amp thinking blocks are included in the stream by default (`--stream-json-thinking` or SDK `thinking: true`) and forwarded as ACP `agent_thought_chunk` updates. Set `AMP_ACP_DISABLE_THINKING=1` to use plain `--stream-json` output.

### Prompt queue and cancellation

ACP v1 describes `session/prompt` as a long-running request, so most clients wait for the response before sending the next prompt. Some clients can send a follow-up while a turn is still running. amp-acp serializes prompts per session:

- The first prompt starts immediately.
- Up to 32 follow-up prompts are queued in arrival order.
- When the active turn finishes, the next queued prompt starts and continues the same Amp thread.
- `session/cancel` aborts the active turn and resolves every queued prompt with `stopReason: "cancelled"` without starting them.
- A prompt sent after cancellation starts a new turn; with `AMP_ACP_CANCEL_MODE=steer`, it is delivered to the still-running local Amp process as a steer instruction.
- A 33rd pending prompt is rejected with an invalid-params error instead of growing memory without bound.

The queue is internal to amp-acp and requires no new ACP capability. ACP v2 has native prompt queueing and steering; this is the v1 compatibility path.

### Steering extension

ACP v1 has no method for adding a message to a running turn. amp-acp advertises an `amp-acp/steering` extension in `_meta` with one method and two notifications:

```json
{"method": "_amp/session/steer", "params": {"sessionId": "S-...", "prompt": [{"type": "text", "text": "also check the failing test"}], "steerId": "client-generated-id"}}
```

The response is one of:

- `{"outcome": "startedNewTurn"}` when the session was idle and the message started a turn immediately.
- `{"outcome": "queued"}` when a turn is active; on local sessions the message is placed at the front of the queue and becomes the next turn, and on API-backed Orb sessions it is posted into the running turn with `steer: true`.
- `{"outcome": "failed", "reason": "..."}` for CLI-backed Orb sessions, when the Orb transport rejects the steer, or for a full queue.

For `startedNewTurn` and `queued`, the adapter sends `_amp/session/steer_applied` with `{sessionId, steerId}` when the message starts, or as soon as an Orb API-backed steer is accepted. If a queued steer is cancelled or its turn fails, the adapter sends `_amp/session/steer_failed` with `{sessionId, steerId, reason}`. Prompt blocks are validated before the steer is accepted, so malformed text, resource, or image entries return an invalid-params error instead of starting a turn that immediately fails.

Local sessions use this as a next-turn extension, not live mid-turn injection. Amp's CLI keeps its process alive under `--stream-json-input`, and amp-acp now reuses one local process per ACP session. It still cannot safely detect a turn boundary for arbitrary in-process steering, so overlapping prompts remain queued.

### Native cancel-then-prompt steering

Native steering uses the CLI transport because Amp exposes the steer marker through `--stream-json-input`. Set `AMP_ACP_CANCEL_MODE=steer` for clients that represent steering as ACP cancellation followed immediately by another prompt. In that mode, the adapter keeps the input stream alive and the replacement prompt writes `{"steer":true}` to the active Amp process instead of arriving as ordinary queued input. Closing the ACP connection still terminates the process, and cancellation without a replacement leaves it idle. Without the setting, cancellation terminates Amp as required by the standard ACP stop behavior. CLI-backed Orb execution does not support streaming input, and the SDK compatibility transport does not expose the steer marker. API-backed Orb sessions use the `_amp/session/steer` path above instead; cancellation interrupts the Orb turn.

### Slash commands

amp-acp advertises these ACP commands through `available_commands_update`:

| Command | Behavior |
|---|---|
| `/init` | Adapter-generated prompt that asks Amp to create or update `AGENTS.md` for the project |
| `/review` | Amp's built-in review prompt for the current changes |
| `/ship` | Amp's built-in ship prompt: commit, push, and open or update a pull request |
| `/update-base` | Amp's built-in prompt to rebase the current branch onto its base |
| `/refactor-commits` | Amp's built-in prompt to restack and refactor the branch's commits |

Amp's built-ins require the text to reach the agent, so amp-acp passes `/review`, `/ship`, `/update-base`, and `/refactor-commits` through unchanged. `/init` is the only command the adapter rewrites. Text after a built-in command name is forwarded as-is, which matches Amp's own command input handling.

### Experimental ACP v2

The adapter selects the experimental ACP v2 draft when `initialize` has `protocolVersion: 2`; v1 clients keep using the existing v1 adapter. Set `AMP_ACP_PROTOCOL=v1` or `v2` to bypass negotiation when debugging or testing:

```sh
AMP_ACP_PROTOCOL=v2 amp-acp
```

The v2 adapter keeps the existing session, model, queue, and Amp transport behavior, and translates between the two protocol shapes:

- `initialize` returns `protocolVersion: 2`, `info`, and v2 session capabilities.
- `session/prompt` returns `messageId` immediately and reports the background turn through `state_update` (`running` then `idle`). Streamed content chunks carry a `messageId`; when Amp does not provide one, the bridge generates one per message so strict v2 clients accept the chunks.
- Client config options are exposed as v2 `configId` fields.
- v1 `plan` updates become v2 `plan_update`; v1 `tool_call` updates become v2 `tool_call_update`.
- `session/resume` honors `replayFrom`. `{ "type": "start" }` replays the full Amp thread history, like v1 `session/load`. Omitted or `null` resumes without replay. Other cursor types return `-32602`. Every resume sends a `state_update` before the response: `running` if a turn is in progress, else `idle`.
- `session/close` and `session/archive` cancel the session's turns, send their final updates and the idle `cancelled` state, close the Amp CLI process, and then respond.
- `session/delete` is advertised through `capabilities.session.delete`. It works like v1 delete: it cancels turns, closes the CLI process, and removes the local mapping.
- A failed turn ends with an idle `state_update` that has `stopReason: "error"` and an `error` object (`code`, `message`), with no separate error notice.
- `session/list`, `session/unarchive`, `session/set_title`, `session/status`, `session/options`, and `session/set_config_option` forward to the existing implementation. Listing discovers adapter-persisted sessions, with working-directory filtering, titles, timestamps, and cursor pagination, and includes existing Amp threads when `AMP_ACP_LIST_AMP_THREADS=1` or the Amp API is configured.

v1 behavior is unchanged for Zed, Lody, Paseo, and other clients that negotiate ACP v1. The v2 adapter is a compatibility bridge, not yet a native v2 implementation: Amp's internal queue and cancellation still drive turns, and there is no v2-native steering or persisted plan identity. The v2 bridge does not register or advertise the v1 `amp-acp/thread-lifecycle` and `amp-acp/steering` extensions. `session/prompt` still returns a `messageId` immediately.

#### Live threads

An Amp thread can start working without the ACP client: on a schedule, from a GitHub event or a subagent, or because someone sent a message from the Amp web app. ACP v2 allows `session/update` outside a prompt, so the bridge can report that work:

```sh
AMP_ACP_PROTOCOL=v2 AMP_ACP_LIVE_FOLLOW=1 amp-acp
```

- A session is followed once it has an Amp thread: after `session/resume`, or after its first turn.
- Changes are detected with `amp threads list`, one call for all sessions, every 4 seconds (`AMP_ACP_FOLLOW_INTERVAL_MS`, minimum 2000). `amp threads export` runs for a thread only when it changed or is still running.
- The turn is reported as `state_update` `running`, the new messages and tool calls, then `idle`, or `requires_action` when Amp waits for approval.
- Messages sent from elsewhere arrive as a quoted agent message, because clients drop user messages they did not send.
- `state_update` carries `background: [{ "type": "amp_thread_watch" }]` while a session is followed, so clients that close idle sessions can keep this one open.

Off by default. Text arrives per complete message, not per token, and a very large thread is read less often because its export takes longer.

## MCP Configuration Passthrough

MCP servers configured in Zed's `context_servers` are automatically forwarded to Amp. This is compatible with how other ACP agents like [Claude Code](https://github.com/zed-industries/claude-code-acp) and [Codex](https://github.com/zed-industries/codex-acp) handle MCP servers.

### Supported MCP Server Types

| Type | Description | Example |
|------|-------------|---------|
| **stdio** | Local command-line MCP servers | `@playwright/mcp`, `@modelcontextprotocol/server-filesystem` |
| **HTTP** | Remote HTTP MCP servers | `https://mcp.exa.ai/mcp` |
| **SSE** | Remote Server-Sent Events MCP servers | `https://mcp.monday.com/sse` |

### MCP tool calls and code mode

By default Amp does not call MCP tools directly. The model finds them with `tool_search` and calls them from a `code_exec` script, and Amp's stream reports only the `code_exec` call with a Markdown summary of the script's output. The individual MCP calls are not in the stream, so amp-acp cannot forward them.

A plugin agent mode that excludes `tool_search` and `code_exec` makes Amp send MCP tools to the model directly:

```ts
// @amp-agent-mode {"key":"direct-mcp","label":"Direct MCP"}
import type { PluginAPI } from '@ampcode/plugin'

export default function (amp: PluginAPI) {
  const agent = amp.createAgent({
    model: 'anthropic/claude-sonnet-5-5',
    tools: { exclude: ['tool_search', 'code_exec'] },
  })
  amp.registerAgentMode({
    key: 'direct-mcp',
    label: 'Direct MCP',
    description: 'Calls MCP tools directly instead of through code_exec.',
    agent: agent.definition,
  })
}
```

In that mode each MCP call arrives as its own `tool_call`. The title is the MCP tool name, `_meta.amp` holds `mcpServer` and `mcpTool`, and `rawOutput` is `{ content }` with the MCP result's content blocks. Amp's stream drops `structuredContent`, so it is not in `rawOutput`. The opt-out applies to every MCP server in the mode; Amp has no per-server setting.

### Example: Using Exa Search with Amp

```json
{
  "agent_servers": {
    "Amp": {
      "type": "custom",
      "command": "npx",
      "args": ["-y", "amp-acp"]
    }
  },
  "context_servers": {
    "exa": {
      "url": "https://mcp.exa.ai/mcp"
    }
  }
}
```

### Example: Multiple MCP Servers

```json
{
  "agent_servers": {
    "Amp": {
      "type": "custom",
      "command": "npx",
      "args": ["-y", "amp-acp"]
    }
  },
  "context_servers": {
    "playwright": {
      "command": "npx",
      "args": ["-y", "@playwright/mcp@latest", "--headless"]
    },
    "filesystem": {
      "command": "npx",
      "args": ["-y", "@modelcontextprotocol/server-filesystem", "/path/to/allowed"]
    },
    "github": {
      "command": "npx",
      "args": ["-y", "@modelcontextprotocol/server-github"],
      "env": {
        "GITHUB_PERSONAL_ACCESS_TOKEN": "your-token"
      }
    }
  }
}
```

For more details, see [docs/mcp-passthrough.md](docs/mcp-passthrough.md).

## Development

```bash
bun install
bun run build        # Bundle to dist/index.js
bun run lint         # Type-check with tsc
bun test src/        # Run unit tests
bun run test:binary  # Run binary integration and ACP client E2E tests
bun run test:all     # Run all tests
```

The regular suite uses a deterministic fake CLI and is safe for CI. Maintainers can additionally run the full-stack verification with one command against their installed, authenticated Amp CLI:

```bash
bun run test:e2e:live
```

This opt-in command is never enabled by CI. It runs the binary integration and fake-CLI e2e suite plus two live layers: the real Amp CLI layer creates a temporary workspace, runs two short prompts with a model selected through the Model config option, and verifies streaming and same-thread continuation through the official ACP client SDK, then registers a plugin-defined custom agent mode (`acp-flash`, pinned to `zhipuai/glm-5.3-flash`), selects it through the ACP config options, prompts with it, and confirms via `amp threads usage --details` that the custom model served the request; the orb layer runs a turn in a remote Amp orb through the `execution-environment` config option. All of it consumes a small amount of Amp usage: the custom-mode test requires the pinned model to be usable by your Amp account, and the orb test requires orb access to the repository's Amp project (inferred from the git `origin` remote).

Everything also runs inside an Amp orb out of the box — orbs ship the Amp CLI and authentication, and the repository's `.agents/setup` installs the dependencies — so maintainers can ask an Amp thread to run `bun run test:e2e:live` instead of testing with a local editor.

## Troubleshooting

**Adapter doesn't start**: Make sure you have Node.js 18+ (for `npx`) or use a pre-built binary / Zed extension instead.

**Connection issues**: Restart Zed and try again. The adapter creates a fresh connection each time.

**Amp CLI not found**: Run `amp --version` in a terminal. If it works there but not in your editor, set `AMP_CLI_PATH` to the absolute CLI path in the agent server environment.

**Tool execution problems**: Check Zed's output panel for detailed errors from the Amp CLI.

**`Amp rejected the model "…"`**: Amp refused to create a thread with the selected model. Choose another model, or *Default*.

**MCP server not connecting**: Ensure the MCP server command is correct and any required environment variables are set. Check Zed's logs for connection errors.

## License

[Apache-2.0](https://opensource.org/licenses/Apache-2.0)
