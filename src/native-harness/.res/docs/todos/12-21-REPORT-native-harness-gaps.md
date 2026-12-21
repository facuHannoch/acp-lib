<!-- Copied 2026-12-21 from the handoff report written on the Hub. Kept as received; see the work items for corrections. -->
<!-- Review notes (harneus-b, 2026-12-21):
  - The harness talks to acp-client over its own HarnessClient protocol, not ACP. It cannot call
    `terminal/*` or `fs/*`; the host-side equivalent is a consumer function (`functions/call`, decision 0021).
  - Take already defers inputs that do not fit (`engine.ts` boundaryPending); batching does not fail.
  - 256 KiB per input collides with `maxReadBytes` (256 KiB) and the 1 token/byte estimate.
  - Shell is already specified in shell-execution/0001-DESIGN; not implemented.
  - The estimator counts 1 token per byte (others: bytes/4), the main reason the budget feels small.
  Follow-ups: bounded-context/0003-AMENDMENT-input-and-sizing (Gaps 2, 3); shell-execution/0001-DESIGN revision (Gap 1). -->

# Report: what acp-client's native harness is missing

A handoff for the agent that will work on the native harness in acp-client. Paths are relative to `acp-lib/src` unless noted. Checked on 12-21 against the source in `acp-lib`, against `@qlairoslabs/acp-client` as installed in `agents-core/node_modules`, and against a real native agent's session: **glasses-transport-f**, `ags-2b8ddd2b-3416-46ae-888b-0963ee2e8f18`, on the user's Hub.

Only items inside acp-client are covered here. Hub-side issues are tracked separately: manual attach, session start cost, transcript storage and `send_message` results.

## Evidence: what happened to glasses-transport-f

The user asked: "hello, well work on the agents-even, check that package and lets talk". `agents-even` is a folder in the agent's own workspace, which is a worktree on the host runtime. The folder exists and has `package.json`, `README.md` and so on.

What the agent did:
1. **Made 24 web calls guessing**: 7 `web_search` and 17 `web_fetch` against npm, PyPI, GitHub search and even.dev. Each search costs money. It treated "agents-even" as a public package because it couldn't see any files.
2. The user wrote "no, its a module in here", "here, a dir agents-even", "its literally ./agents-even … just do ls", and "dont you have a bash command".
3. The agent then probed the Hub's `artifact_create` with `agents-even`, `../agents-even`, `/agents-even` and `agents-even/package.json`. All failed.
4. It ended with: "No — I don't have a bash tool … nothing that [reads files]".

Seven turns and about 3 minutes, with no useful work done.

## Gap 1: no workspace tools (shell, files, search)

The harness's own tools in `native-harness/src/capabilities/tools/` are:
- `builtin`: `current_time`, `notify_channel`;
- `reminders`: schedule, list, cancel;
- `web`: `web_search` and `web_fetch`;
- `timeline` and `runtime`: `read_tool_result` and similar;
- test-only tools: `echo`, `record`, `hold`, `test_*`.

Nothing runs a command, lists a directory, reads, searches, writes or edits a file. Everything else a native agent has comes from MCP servers the host passes in (the Hub's tools and the connector gateway), and those don't cover the workspace either. So a native agent can't do repository or coding work, even when it runs inside a checked-out workspace.

acp-client already contains the client side of these operations:
- `terminals.ts`: ACP `terminal/*` (create, output, wait for exit, kill, release), with `cwd`, `env` and an output byte limit;
- `fs-access.ts`: ACP `fs/read_text_file` (with `line`/`limit`) and `fs/write_text_file`.

The native harness never calls them. `terminal/create` and `fs/read_text_file` don't appear anywhere in `native-harness/src`. The harness also doesn't appear to keep a working directory for the session; the only `cwd` handling in `native-harness/src` is for MCP stdio servers.

Options:
1. **Tools built on ACP client methods.** The harness offers `bash`, `read`, `write` and `edit` as its own functions, and runs them by calling the client's `terminal/*` and `fs/*` methods, which acp-client already implements. This is how ACP agents normally get a shell and files. The client keeps control of cwd, environment and sandboxing. Offer the tools only when the client advertises the `terminal` / `fs` capabilities.
2. **Tools run in the harness process.** Simpler, but the harness then needs its own workspace root, environment filtering and process control. That duplicates what `terminals.ts` does, and moves command execution into the harness's trust boundary.

Either way, the tools need:
- the session's working directory, from ACP `session/new` / `session/load` `cwd`, kept in session state;
- `list`/`glob` and `grep`/search, not only read and write. Over a terminal these can be commands, but dedicated tools keep the output small and structured;
- an `edit` that replaces an exact string, not only whole-file write;
- permission policy entries (`allow`/`ask`/`deny`) like other tools, so hosts can require approval for writes and commands;
- the existing large-result path: `DEFAULT_INLINE_FUNCTION_RESULT_BYTES = 16_384` (`native-harness/src/contracts/tools.ts:122`) and `read_tool_result`, so long command output doesn't flood the context;
- scenario and scripted-model coverage, so hosts can test them offline.

## Gap 2: input over 8 KB is refused

Written up in `.res/4docs/12-20/12-20-REPORT-native-input-limit.md`; still accurate.

- `SESSION_INPUT_MAX_BYTES = 8 * 1024` (`native-harness/src/contracts/input-limits.ts`). It is enforced per input in `native-harness/src/state/storage/engine.ts:568` (`acceptItem`) and `native-harness/src/util/intake.ts` (`maxTakenTextBytes`).
- The same 8 KB caps the **total** text of all inputs taken into one turn (`native-harness/src/state/storage/inference.ts:44–49`). Several messages batched into one turn (inbox messages, steers, quick follow-ups) can fail the turn with `context_limit`.
- `CONTEXT_LIMITS.maxInputBytes` (`native-harness/src/capabilities/context/session.ts:13`) reuses it.

8 KB is about 100–150 lines of log, or 2k tokens, while the models used here have 100k+ token contexts.

Recommendation:
- Raise the per-input limit to at least 256 KB, and size the per-turn total against the model's `contextBudget`.
- Take inputs into a turn only while they fit, leaving the rest for the next turn, instead of failing the turn.
- First check whether storage rows, context assembly or local clients rely on 8 KB.

## Gap 3 (minor, tests): the scripted model has no context budget

When a model has no `contextBudget`, the harness falls back to `CONTEXT_LIMITS.contextTokens: 16_384` (`native-harness/src/capabilities/context/session.ts:15`). Real model protocols (openrouter, openai-compatible, opencode-go) accept a `contextBudget`, and hosts set one. The scripted model (`scripted:<file>`, `native-harness/src/contracts/scenario.ts`) can't.

So offline scenario tests can't offer a full tool set. agents-core works around this by offering scripted sessions fewer tools. Allowing a `contextBudget` in the scenario header or the scripted model config would let tests run with the same tool surface as production, which matters once Gap 1 adds more tools.

## Suggested order

1. **Gap 2:** small constant and batching change, removes a visible failure.
2. **Gap 1:** the real work, with option 1 recommended. Ship `bash` and `read` first, then `write`/`edit`, then `list`/`grep`.
3. **Gap 3:** alongside Gap 1, so the new tools can be covered by scripted tests.

After a release of `@qlairoslabs/acp-client`, the Hub has to switch on the client capabilities for native sessions. Today agents-core passes `terminal: false` and `fs: false` for native launches. That follow-up is on the Hub side.
