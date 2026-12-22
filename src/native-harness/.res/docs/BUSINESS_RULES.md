# Native harness business rules

Updated: 2026-12-21.

This index records choices we might want to revisit, such as a default limit or
what to show a user when an operation is interrupted. Each entry links to the
spec that owns the behavior. Add the code location when the rule ships.

Keep adjustable values together in a named configuration or defaults module.
Give a behavioral choice a named decision at the boundary where it applies.
For example, retry eligibility belongs in the retry policy and the partial
reply rule belongs in stream finalization. A named decision can be changed and
tested independently. Expose a public setting when a consumer needs to choose.

## Model execution

These rules are implemented from the
[model execution spec](model-execution/0001-DESIGN/SPEC.md).

| Rule | Current proposal | Why |
| --- | --- | --- |
| Retry budget | One automatic retry for a transient provider failure. | Recover from a brief failure while bounding additional latency and usage. |
| Retry after output | Close the retry window when the runner accepts its first nonempty text delta for publication or commits a response. Apply the same cutoff in both delivery modes. Privately buffered tool fragments can still establish Seen. | Prevent duplicate partial answers and keep execution independent of who subscribes. |
| Call timeout | 120 seconds for the model call, including the complete stream, retry wait, and retry. Tool execution and approval waits use separate limits. | Bound the wait for one call while letting a turn keep working across many iterations. |
| Retry delay | Wait one second before the single eligible retry, within the original deadline. | Give transient failures a brief recovery window without resetting the deadline. |
| Partial reply | Keep it visible locally as incomplete if the reply ends before commit. On reconnect, a committed reply with the same ID replaces the draft. | Preserve what the user saw and recover an answer committed before the connection failed. |
| Default text delivery | Send completed messages by default. Interactive clients can opt in to deltas. | Reduce event traffic for consumers that display whole messages. |
| Slow reader | Coalesce live deltas within a bounded buffer. Fall back to the committed reply when the reader falls behind. | Keep inference independent of live rendering speed. |
| Provider output limit | End the turn with `output_limit`, mark any streamed reply incomplete, and skip all tool requests in that response. | Avoid acting on a truncated response. |
| Retry during suspension | An eligible retry can finish the current call within its original deadline. | Let suspension finish the current iteration with a bounded wait. |

Implementation locations: retry budget, deadline and cutoff are in
`src/capabilities/model/runner.ts`; stream publication and reference decisions
are in `src/interfaces/protocol/server.ts` and `live-queue.ts`; durable call,
receipt and script-reservation transactions are in `src/state/storage/engine.ts`.
The stdio and in-process transports share the bounded live queue.

The spec owns execution contracts and invariants. Commit-before-dispatch, tool
result pairing, and fencing output after interruption stay defined there.

## Tools and host callbacks

These rules are proposed in the
[tools and callbacks spec](tools-and-callbacks/0001-DESIGN/SPEC.md).

| Rule | Current proposal | Why |
| --- | --- | --- |
| Tool execution deadline | Use a per-tool deadline or an optional session default. When both are unset, there is no harness wall-clock deadline. | Tools have different durations, and approval and model waits already have separate boundaries. |
| Suspension during a tool call | Wait for the dispatched tool and show which call is holding suspension open. An operator can interrupt it. | Preserve the iteration checkpoint while keeping the wait visible and cancellable. |
| Large results | The producing process saves the full result and returns a preview and opaque ID. A scoped reader returns bounded portions to the producing channel. | Keep callback frames and model context bounded while preserving access to successful results across sandbox boundaries. |
| Tool visibility | Offer available tools whose effective policy is allow or ask. Omit denied and unavailable tools. Keep the offered list across retries of the same inference. | Keep the model's choices relevant and its retries consistent. |
| Runtime tool lifetime | Keep runtime selections in memory. The consumer supplies them on reconnect before execution starts. Preserve configured grant revocations across reopen and export/import. | Let the consumer restore temporary selections explicitly and preserve lasting access decisions. |
| Quiet callbacks | Show the active tool and phase start time. Use `session/status` to probe the connection. Native turn supervision leaves a quiet callback running under its own execution deadline and cancellation rules. | A responsive connection and a silent handler provide different information. |
| Temporary result retention | The producer owns retention and declares how long it can serve the bytes, including any restart or relocation guarantees. Report expiry explicitly and keep the original outcome. Choose inline and per-read bounds at the contract gate using the wire and model-context budgets. | Keep temporary storage and retrieval limits visible to consumers. |

## Bounded context

[Decision 0045](../decisions/0045-input-admission-and-request-sizing.md)
implements [input size and request sizing, revision 6](bounded-context/0003-AMENDMENT-input-and-sizing/SPEC.md).

| Rule | Behavior | Source under `src/` |
| --- | --- | --- |
| Admission | After retry lookup, allow up to 256 KiB of UTF-8 in `JSON.stringify(text)`, including quotes and escapes. Join mixed text with newlines. A larger message or notice returns `input_too_large`, `maxBytes` and `actualBytes` without a write. | `contracts/input-limits.ts`, `state/storage/engine.ts` |
| Window | Default to 16,384 tokens with 2,048 reserved for output and 1,024 for estimation error. Scripted and live models accept `contextBudget`. | `util/context-budget.ts`, `util/intake.ts` |
| Intake | At executable open, subtract the system prompt and largest synchronous policy offer at 2 bytes/token from the input budget. Take up to 16 items in order within half the remaining bytes, always taking the head. Later MCP and turn-time offers affect request fit. | `index.ts`, `util/intake.ts` |
| Storage | Read newly taken rows whole outside history caps. Optional history gets the remaining tokens × 2 bytes. Other required rows count toward 64 records. Scan up to 128 shared candidates. Policy evidence gets the full input budget × 2 bytes and 64 records. | `state/storage/inference.ts` |
| History | Allocate two thirds of spare space locally and one third to shared history. Both can borrow spare capacity. Keep the latest exchange whole for tools marked `keepLatestWhole`. | `capabilities/context/session.ts` |
| Fit | Trim optional history and preserve inputs. If a single newly taken input exceeds the remaining tokens while fixed material fits, report `context_limit` with `limit: "input"` and its ID, estimate and budget. Preserve aggregate diagnostics for fixed overflow or zero headroom. | `capabilities/context/session.ts` |
| Estimate | Start at 4 bytes/token. Successful text-only usage calibrates future requests for the open model to 2–6 bytes/token. Transient retries reuse the frozen request. A 200 KiB log yielded about 6.5 bytes/token, clamped to 6. See the [log](bounded-context/0003-AMENDMENT-input-and-sizing/LOG.md). | `capabilities/model/chat-request.ts` |
| Provider rejection | Lower the ratio and send at most one strictly smaller new call per turn. If rebuilding fails, size does not fall or the provider rejects again, report `provider_context`. | `index.ts`, `capabilities/model/runner.ts` |
| Frames | Publish taken identities. Omit mixed parts that would overflow reconciliation and retrieve them through history. Allow one draining frame plus 1 MiB queued behind it. | `kernel/channels.ts`, `interfaces/protocol/operator.ts`, `interfaces/protocol/live-queue.ts` |
| Other text | Reminder and routine text and timeline tool fields retain independent 8 KiB limits. | `contracts/input-limits.ts` |

## Operator and consumer controls

These defaults are proposed for the
[operator controls spec](operator-controls/0001-DESIGN/SPEC.md).

| Rule | Current proposal | Why |
| --- | --- | --- |
| Transcript history on open | Harness history fetching is opt-in. Opening the agent or attaching to a channel fetches no transcript pages unless the consumer requests them. A chat UI can request the newest page automatically when the harness is its transcript source. A consumer using its own transcript can skip the history request. | Keep startup independent of transcript size and avoid retrieving a second copy of history. |
| Conversation page size | Default to 50 committed chat messages when a consumer requests a conversation page. Accept a caller-supplied limit within wire bounds. Tool activity does not consume the message count. | Match acp-client's existing conversation page default and keep pages useful in tool-heavy conversations. |

Forward catch-up is an explicit history request. Live subscription and
targeted reconciliation for tracked inputs or turns are independent of it.

## Tools and host callbacks

These rules are implemented from the
[tools and callbacks spec](tools-and-callbacks/0001-DESIGN/SPEC.md) and
[decision 0021](../decisions/0021-tools-and-host-callbacks.md).

| Rule | Current choice | Why | Code |
| --- | --- | --- | --- |
| Tool execution deadline | None unless the tool (`deadlineMs`) or the session (`defaultDeadlineMs`) sets one. The tool's value wins. | A host function can legitimately run for a long time. A consumer that wants a bound says so. | `runFunction` in `src/capabilities/tools/functions.ts` |
| Deadline expiry | Cancel, commit one paired `tool_timeout` result with unknown effect, continue the turn. | The model can react. The effect is not assumed either way. | Same |
| Inline result limit | 16384 UTF-8 bytes of the complete serialized success result. More must come as a preview and a reference. Inline bytes over the limit fail as `result_too_large`. | Keeps a callback response well inside one frame and the context small. | `TOOL_LIMITS.inlineBytes` |
| Preview size | At most 1024 bytes, cut by the harness if longer. | Enough to judge whether to read more. | `TOOL_LIMITS.previewBytes` |
| Result read size | At most 16384 bytes per `read_tool_result` call. | Same bound as an inline result. | `TOOL_LIMITS.readBytes` |
| Result access | Only the channel that produced a result can read it. | A result ID seen in shared history must not grant access. | `readResult` |
| Offered order | Built-ins, fixed entries by name, `read_tool_result`, then changeable entries by name. | A stable prefix for providers that cache it. | `offer` in `src/index.ts` |
| Skipped built-in calls | Emit no `tool_call` event, as before. Catalog tools emit `skipped`. | Existing consumers see no new event for existing tools. | `recordSkip` in `src/index.ts` |

### Timeline retrieval limits

A search accepts 1024 query bytes, 32 tokens and 256 bytes per exact or
folded token. It verifies up to 1000 candidates and 2 MiB of source text.
The hit cap is 20 and excerpts use at most 512 UTF-8 bytes. A point read
accepts up to 20 neighbors on each side and returns at most 20 fragments
per page. Storage output is capped at 32 KiB of JSON. The model-tool
adapter requests at most 8 KiB so paged JSON and its cursor can fit in
active inference without the generic tool-result string shortening.

## Shell and edit

**Implemented locally** by [shell execution](shell-execution/0001-DESIGN/SPEC.md) M1–M6 at `d226eb24`. Hub acceptance is pending a release.

| Rule | Behavior | Why |
| --- | --- | --- |
| Long output | The harness stores full output in its own file store and returns head and tail with a result ID. `read_tool_result` reads it (offset, length, `pattern`) without approval, scoped to the channel. With `shell`, the file path is also given. May be revisited. | OpenCode, Claude Code and Pi do this. Reading through `shell` alone would prompt on every read and expose output across channels. |
| Output view | Head and tail of each stream within the 16 KiB inline result limit. The latest `shell` and `read_tool_result` results reach the model uncut. | About 4,000 tokens fits small budgets; `pattern` finds the rest. OpenCode, Pi and Hermes show about 50 KB. |
| Reading stored output | `read_tool_result` and `shell_job` are always allowed. `pattern` is a literal string. | They only touch the calling channel's own results. Literal matching avoids slow regular expressions. |
| Output retention | 7 days, then `result_expired`. Code: `capabilities/tools/runtime/result-store.ts`. | OpenCode keeps tool output for 7 days. |
| Default decision | `shell` and `edit` ask unless a policy names them. The policy fallback, allow or deny, does not apply: only an explicit `tools.shell` or `tools.edit` entry of `deny` hides them, and only `allow` skips the prompt. Code: `governance/policy/resolve.ts`. | Claude Code and Codex ask first. Legacy allow-all configs must not silently run commands. A deny-all fallback still offers them with approval, so a policy that must never run commands names them. |
| Outside the workspace | `outsideWorkspace` defaults to ask. It applies to `edit` paths, and to attachment tool source and destination paths when those tools land, after resolving symlinks; the stricter of it and the tool decision wins. It does not apply to `shell`. | Catches mistakes without blocking. Shell paths can't be checked without a sandbox. |
| Subprocess environment | Inherit, minus harness credentials and names containing `KEY`, `SECRET`, `TOKEN` or `PASSWORD`. `shell.keepEnv` names variables to keep. Git's `GIT_CONFIG_COUNT` with its `GIT_CONFIG_KEY_n`/`GIT_CONFIG_VALUE_n` pairs passes as a whole group, or is dropped if incomplete or if a member is a harness credential reference (`runtime/execution/bash.ts`). | Real tools need the user's environment. Secrets stay out unless named; values never cross the protocol. |
| Workspace change | Only an executable open sets `cwd`. A view open with a different one is `invalid_state`. Not exported. | Matches today's open rules; the directory is machine-specific. |
| Background jobs after restart | Reported `uncertain`, never relaunched. | Processes don't survive the harness. |
| Edit file size | Reject files over 1 MiB and binary files. | Exact-string edits on larger files are unreliable and costly to diff. |
| Foreground timeout | Two minutes unless the call sets `timeoutMs`. Code: `capabilities/tools/shell/index.ts`. | Matches common defaults; long work goes to background jobs. |
| Background timeout | None unless the call sets `timeoutMs`. The approval shows `background` and the effective `timeoutMs` (`null` for none). | Long-running work such as servers and watchers is the point of a job; the approver sees it will outlive the turn. |
| Lifecycle | Suspension, channel deletion, stop and replacement cancel jobs. Suspension stays `suspending` until cleanup is confirmed, even past a control deadline. Code: `capabilities/tools/shell/jobs.ts`, `kernel/channels.ts`. | A suspended session must not keep running commands. |
| Owner loss | A watcher process kills the command's process group if the harness dies, for foreground and background commands. Code: `runtime/execution/bash.ts`. | Detached groups otherwise outlive a crashed harness. |

## Web search and fetch

Decision [0035](../decisions/0035-web-search-fetch.md) sets the initial web
research limits. An enabled search returns at most five hits with excerpts up to
512 UTF-8 bytes. Both tools default to a 15-second deadline and emit complete
JSON no larger than 2048 UTF-8 bytes. Direct fetch caps raw responses at 2 MiB,
decoded responses at 4 MiB and follows at most five validated redirects. Exa
fetch requests a 24-hour cache freshness target with live crawling; Exa may
return older cached content if the fresh crawl fails. A reported provider cost
is an estimate, and a paid dispatch without a committed estimate is unknown.
