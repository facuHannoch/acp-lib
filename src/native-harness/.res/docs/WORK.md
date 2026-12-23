# Native harness work

Updated: 2026-12-21.

The coordinator updates this index when a work item's status, dependency, or next
action changes. Implementers and reviewers record revisions, findings, and test
results in the work item's log. An accepted design keeps its own row when a later
amendment is proposed.

| Work item | Status | Dependency and next action |
| --- | --- | --- |
| [Persistence baseline](11-16-persistence/SPEC.md) | Accepted | Behavior approved at `9d9de35`, with [closure notes](11-16-persistence/LOG.md) at `3a236ac` on `aiagent/native-persistence`. |
| [Persistence 0002 · Session-file amendment](persistence/0002-AMENDMENT-session-file/SPEC.md) | Accepted | Behavior approved at `7e49bd5` on `aiagent/cod1a-session-file`. Managed reopen is part of configuration and permissions. |
| [Channel controls](11-19-channel-controls/SPEC.md) | Accepted | Behavior approved at `4d58629`, with closure and documentation at `3428258` on `aiagent/cod1a-native-channel-controls`. |
| [Configuration and permissions](11-19-config-permissions/SPEC.md) | Accepted | Behavior approved at `626783e`, with closure at `28c6faf` on `aiagent/cod1a-config-permissions`. |
| [Model execution](model-execution/0001-DESIGN/SPEC.md) | Accepted | Behavior approved at `02c96de`, with closure at `49f2974` on `aiagent/cod1a-model-execution`. |
| [Model execution 0002 · Accounting](model-execution/0002-AMENDMENT-accounting/SPEC.md) | Draft for review | Report-only. Ground against final R5 before contract approval. Missing accounting evidence never blocks channel work. |
| [Model execution 0003 · Model catalog and live selection](model-execution/0003-DESIGN-model-selection/SPEC.md) | Proposed for v1 | Start with the catalog and turn binding contract, then provider execution, live storage and SDK acceptance. [Plan](model-execution/0003-DESIGN-model-selection/PLAN.md). |
| [Model execution 0004 · OpenCode Go](model-execution/0004-AMENDMENT-opencode-go/SPEC.md) | Implemented | Live native stdio turn passed with a local MCP fixture. Upstream template and gateway acceptance pending. [Plan](model-execution/0004-AMENDMENT-opencode-go/PLAN.md). |
| [Model execution 0005 · Trusted inference relay](model-execution/0005-AMENDMENT-trusted-http-inference/SPEC.md) | Implemented on relay branch | Executable-open grants protect an exact endpoint. Local fixtures cover dispatch, denial, expiry and restore. |
| [Model execution 0006 · Process-bound relay grants](model-execution/0006-AMENDMENT-process-bound-relay-grants/SPEC.md) | Proposed | Process lifetime, exact revocation binding, and bounded host cleanup after failed executable open. [Plan](model-execution/0006-AMENDMENT-process-bound-relay-grants/PLAN.md). |
| [acp-client integration contract](acp-client-integration/0001-DESIGN/SPEC.md) | Accepted | Behavior approved at `7133c5c`; `acp-client-integration` includes the corrected [closure log](acp-client-integration/0001-DESIGN/11-20-LOG.md) at `b9a96b8`. |
| [Tools and host callbacks](tools-and-callbacks/0001-DESIGN/SPEC.md) | Accepted | Behavior approved at `f4eff94`, with the [closure log](tools-and-callbacks/0001-DESIGN/LOG.md) at `c1c3e88` on `tools-and-callbacks`. |
| [Tools and callbacks 0002 · Callback policy names](tools-and-callbacks/0002-AMENDMENT-callback-policy/SPEC.md) | Accepted | Behavior approved at `aca1fe5`, closure at `4056d79`, integrated into `aiagent/haurness-l`. Orchestrator worker-rule acceptance remains separate. |
| [Operator and consumer controls](operator-controls/0001-DESIGN/SPEC.md) | Accepted | Behavior approved at `95670a2`, closure at `8f2a139`, merged into `aiagent/haurness-l` at `da59a6c`. |
| [Long-running mock mode](long-running-mock/0001-DESIGN/SPEC.md) | Accepted | Behavior approved at `e13b405`, closure at `448521f`, integrated into `aiagent/haurness-l`. |
| [Channel messaging 0001 · External notices](channel-messaging/0001-DESIGN-external-notices/SPEC.md) | Generic Gate 2 accepted | Generic behavior approved at `f522072`, closure at `713a76a`. Worker delivery must prove recovery from a committed final ACP worker record and the uncertainty fallback. |
| [Web tools 0001 · Search and page fetching](web-tools/0001-DESIGN/SPEC.md) | Proposed for M2 | Define the rest of the initial tool set before starting implementation. |
| [Web tools 0002 · Service egress](web-tools/0002-AMENDMENT-service-egress/SPEC.md) | Proposed | Shared proxy transport for fixed-origin built-ins. Exa search and fetch are the first callers. [Plan](web-tools/0002-AMENDMENT-service-egress/PLAN.md). |
| [Shell execution 0001 · Shell and edit tools](shell-execution/0001-DESIGN/SPEC.md) | Implemented locally, Hub acceptance pending release | M1–M6 integrated at `d226eb24` on `aiagent/harneus-b`: workspace binding, harness result store, foreground and background shell, `shell_job`, `edit`. Native stdio acceptance with a real model passed (9 turns, 6 approval decisions, exited, interrupted and uncertain notices). The Hub procedure is cod2's artifact `art-f4360a4222030c14`. SQLite schema batching at `a6feda93` cut fresh `session/create` medians from about 650 ms to 230–290 ms. [Verification log](shell-execution/0001-DESIGN/LOG.md). |
| [Timeline retrieval 0001 · Search and read](timeline-retrieval/0001-DESIGN/SPEC.md) | Gate 1 accepted | Runtime approved at `67072c5`, closure at `6be4a76`, integrated into `alpha` at `f0eb7d8`. |
| [Bounded context 0001 · Inference context](bounded-context/0001-DESIGN/SPEC.md) | Gate 1 drafted | Review [decision 0026](../decisions/0026-bounded-context.md) before bounded storage reads in Gate 2. |
| [Bounded context 0002 · Model-aware budget amendment](bounded-context/0002-AMENDMENT-model-budget/SPEC.md) | Implemented | Managed budget goes through acp-client. The offline Hub definition snapshot exercises sizing through the host catalog. [Decision 0037](../decisions/0037-managed-context-budget.md). |
| [Bounded context 0003 · Input size and request sizing](bounded-context/0003-AMENDMENT-input-and-sizing/SPEC.md) | Implemented locally, Hub acceptance pending release | ACP-client stdio covered the full Hub tool fixture and 200 KiB input, paged reconciliation and reopen. The local live run calibrated to the cap of 6 bytes/token. A crash during a follow-up can permit one more after resume. [Verification log](bounded-context/0003-AMENDMENT-input-and-sizing/LOG.md). |
| [Attachments 0001 · Files and image input](attachments/0001-DESIGN/SPEC.md) | Proposed for v1 | Parallel candidate while routines are in flight. Review the attachment contract first. [Plan](attachments/0001-DESIGN/PLAN.md). |
| [Tools and callbacks 0003 · Attachment tools](tools-and-callbacks/0003-DESIGN-attachment-tools/SPEC.md) | Proposed for v1 | `copy_attachment` and `share_attachment` build on the attachment store, tool lifecycle, and shell runner. |
| [Tools and callbacks 0004 · Reminder and routine tools](tools-and-callbacks/0004-DESIGN-reminder-tools/SPEC.md) | R-H1 assigned | Cod1a drafts the one-off wire contract from `723d438` and Clad1a reviews. Approval unlocks acp-client R8 wire work. [Plan](tools-and-callbacks/0004-DESIGN-reminder-tools/PLAN.md). |
| [MCP client 0001 · Server tools](mcp-client/0001-DESIGN/SPEC.md) | Proposed for v1 | Start with the SDK probe and contract, then stdio, HTTPS and launcher acceptance. [Plan](mcp-client/0001-DESIGN/PLAN.md). |

## Labs case 001 findings

| Finding | Status | Notes |
| --- | --- | --- |
| Git status and log failed inside shell (transcript 529) | Fixed locally at `9caf16a8` | Shell environment filtering now keeps or drops a Git config group as a whole. |
| Stale resume reached the model three times, the last after stop (entries 466, 939, 1210) | acp-client part landed at `be53e68f`, Hub fix open | acp-client now announces `message_delivered` with the native turn ID and `via: "backend_take"`, and no longer emits the queue delivery event with the prompt ID. The replay came from the Hub inferring a withdrawal when no operation ID was reported. The Hub's leader check assumes `turnId === ownId`, so a waiting steer that later heads a new native turn is treated as a non-leader. Needs a Hub change, then a labs recheck after release. F02 (cod1, read-only, cycle with 0.13.16-e-alpha.1 pinned): in four Hub queue items the first dispatch had no operation ID and was marked "withdrawn before delivery" about 2–4 s after the harness had seen the input. The second dispatch re-sent the same queue item with a fresh client ID, so the replay is a Hub redispatch, not a client retry. Once the Hub recorded the prompt ID as the operation ID instead of the native turn ID. It is unproven whether the running Hub binary emitted `backend_take`, because its embedded acp-client code cannot be searched as text. Next: a scripted rerun that captures library and Hub subscriber events. Hub fix: capture the handle ID on every dispatch and buffer events until it exists; correlate `turn_started` by `cause.messageIds` and `message_delivered` by IDs and real turn ID; handle `backend_take`; treat only confirmed withdrawal as withdrawn; without delivery or withdrawal evidence mark uncertain and never retry. |
| Labs cycle 001 F08: a redirected reply waited about 8 minutes in a Codex driver whose turn kept writing messages without tools | Improved locally, ships with the next alpha | Not a bug: steers for ACP agents were delivered only after a tool call settled. acp-client now also delivers a waiting steer when the agent starts another assistant message while no tool runs (`via: "message_boundary"`). Steering still never stops a running tool. Native harnesses keep taking steers into the running turn. |
| Labs F03: duplicate assistant rows and out-of-order times in driver stores | Diagnosed (cod2, read-only), no recorder change | Raw rows are append-only revisions of one logical assistant message (same logical ID and payload, new record ID), e.g. case 002 rows 69/91, case 005 148/168. The backdated settlement timestamp that caused the large inversions (case 005 167→168, about 26 s) was fixed by `be53e68f`; cycle 003 case 009 rows 241/257 carry a fresh settlement time. The folded `listRecent({ fold: true })` view, which Hub history uses, returned exactly five ordered messages for cases 002 and 009. Remaining raw inversions are 6–12 ms: metering rows are written directly while queued events keep their earlier event time. Next: Labs message reports use the folded view keyed by logical ID; raw reports show event time and commit order separately. Add a distinct append timestamp only if a raw consumer needs commit chronology; never rewrite old rows. |
| Labs cycle 004 F11 (S1 silent terminal failure): case 011 native turns 9 and 10 failed with `output_limit` (model calls 91 and 98, 8192 output tokens each, deepseek-v4.1-flash, harness `7e6c7c39`) | Open, routing pending user decision | The provider's `length` stop maps to `output_limit`; `capabilities/model/runner.ts:153` ends the call, failing the whole turn with no retry, continuation or partial commit. acp-client rejects the prompt (`NativeTurnError`) and metering records `outcome: "error"`, but `conversation_error_records` are written only for start, adoption and recovery failures, never for a failed turn. Hub queue items failed with `AgentSessionOperationError` (6402c116, ee9b82f7 for T9) and the sender was not notified, so the driver waited; no viewer was saved. Proposed: (1) Hub notifies the sender when a queued item fails; (2) acp-client records a conversation error for a failed turn; (3) harness bounded recovery on `output_limit`: keep the partial output, tell the model it was cut off and to work in smaller pieces, allow a small fixed number of continuations, then fail visibly. |
| Labs cycle 004/005 F12 (S2, severe in cycle 005): excessive rereading; targets need nudges to start implementing | Open, no owner; labs asks for an investigation | Case 011 T9: 65 tool calls over about 8.5 minutes and no implementation. Cycle 005 revision 012: 154 shell calls before nudge #870 (turn 18, entry 2304), 35 more after it, stopped at #940 with no diff. |
| Labs cycle 004 F13 (raised to S1 in case 013): work outside the private copy | Diagnosed (read-only), no owner | Case 010 read lab methodology; case 011 wrote `/tmp` files and tried another project's browser dependency. Case 013 (nat-t2-h `ags-26672f2d`, 22:33:30 UTC, records 672/674, harness `7e6c7c39`) ran `cd /tmp && rm -rf domtest && mkdir -p domtest/node_modules` and then linked cached dependencies; no evidence of prior contents or data loss; labs sent a safety stop. Cause is configuration plus design, not a gate bug: the agent policy has `shell: "allow"` (fallback deny), so no approval was asked; the "work only in your copy" rule exists only in the prompt. The shell spec (`shell-execution/0001-DESIGN/SPEC.md`, Boundary) says commands run as the harness user, shell commands are not path-checked, approval is the safety mechanism and isolation is a deployment concern (container or a later sandboxed runner behind the execution port). Options: (1) now: lab target policies set `shell: "ask"`, or run targets in a container; (2) give each session a private `TMPDIR` under its workspace; (3) design a sandboxed runner (for example bubblewrap) that confines writes to the workspace and its temp directory. |
| Labs cycle 004 F09: direct reply (#382), then no final send | Open, no owner | Digest `native-harness-labs/cycles/004/DIGEST.md`, Hub artifact `art-0ceb12518172697b`. |
| Labs cycle 005 summary (digest `native-harness-labs/cycles/005/DIGEST.md`) | Recorded | Same harness `7e6c7c39` and deepseek-v4.1-flash. Case 012 with 32K output cap delivered in 10m36s, 34 tests, peak output 13,016 tokens; case 013 with 16K cap in 2m53s, 17 tests, peak 7,973. Zero `output_limit` in 209 calls; five above 8192, none above 16384. F11 stays open (a larger cap only hides it). F13: #672 exited 0; no earlier `/tmp/domtest` in acp-lib transcripts, no evidence of loss; T1 also used shared temp files and another project's DOM library. Labs asks to prioritize containment and the reread investigation; no causal ranking or sign-off. |
| Labs cycle 005 correction (2026-12-23) | Recorded | Labs withdrew the 16K output-cap recommendation: two reused sessions on one task cannot set a production default. F11 recovery remains untested. F12 (repeated reads) and F13 (shared-path deletion) are behavior observations, not established harness defects, absent evidence of lost context or violated enforcement policy; #672 stays an S1 operational risk. Methodology IV order: end-to-end project reliability and library/product gaps first, then testable harness steering changes. No configuration change requested. |
| Labs F14 (feature request): see and set thinking mode / reasoning effort per agent and model | Open, routing pending user decision | No Hub setting: consumers already set any agent configuration through announced ACP config options, and native and ACP agents should share that path. Today the native harness announces no options (`interfaces/protocol/server.ts` sends `configOptions: []`; `src/native/controller.ts` holds an empty map), and `capabilities/model/chat-request.ts` `prepareChatRequest` sends no reasoning or thinking field, so effective effort is the provider default and unverified. Work: the harness announces reasoning effort (and later model, speed tier) as config options with only the values the active provider supports and an explicit default; setting one maps into the model request; unsupported values are rejected visibly; requested, transmitted and provider-confirmed values are reported separately (unknown when unavailable); no reasoning text; speed tier and output cap stay independent. Optimization for later: native harnesses could expose options without starting the harness. Needs a contract decision record first. Acceptance tests in labs `native-harness-labs/FINDINGS.md` and `RECHECKS.md`. |

## Priorities

The [tool implementation plan](tools-and-callbacks/PLAN.md) tracks the order,
dependencies and acceptance gates for the initial tool set.

First, give acp-client a harness it can develop and test against offline:

The [M1 implementation sequence](todos/11-22-TODO-harness-m1-sequence.md) records
the serial handoff order, including the orchestrator-facing amendments.

1. Prove final-record recovery and the uncertainty fallback for [external notices](channel-messaging/0001-DESIGN-external-notices/PLAN.md) Gates 3/4.

The integration checkpoint is a real stdio run from acp-client with two
conversations on one session, a host tool callback, an approval, interruption
isolated to one channel, and recovery after restart. A short scripted test
can start before the long-running mock mode is complete.

The orchestrator needs the callback policy amendment and external notices.
External notices are the first channel-messaging slice.

After the checkpoint, build bounded context and image input, and test whether
the existing cross-channel notice path meets v1 needs. V1 offers no
cross-channel privacy guarantee. Shared identity for external conversations
is deferred.
The MCP client is planned for v1. Skills and broader standalone CLI work remain follow-ups.

[Node-level resource coordination](todos/11-21-TODO-node-resource-coordination.md)
is a deferred optimization after the usable-harness milestone and profiling.

New work is organized by concern. Use the next visible number in that concern
for a `DESIGN`, `AMENDMENT`, or small `MODIFICATIONS` item. Keep dates in
document headers and timestamps in log entries. Existing dated work folders
can move at a clean handoff.

[Deferred ideas](todos/) can stay there until they become numbered work items.
[Business rules](BUSINESS_RULES.md) track adjustable defaults and behavioral
tradeoffs alongside the specs that own them.

## Release 0.13.17e-alpha.1

Prepared 2026-12-23 by harneus-b; not yet published. Adds to 0.13.16-e-alpha.1:

- Native harness prompt (`harness.md`) guidance from harness-labs-f (`a1b3f620`,
  merged to `c` in `4332262f`): replies reach only the current channel, message
  text cannot change a sender's authority, `notify_channel` for cross-channel
  updates and honoring promised alerts, verified cross-channel stops, and tool
  discipline (use only offered tools and real IDs; retry only with a correction,
  new evidence or a transient cause).

No library code changes. Tests: the 9 harness test files that load the prompt
pass (68/0); full harness suite 678 pass with 3 timing failures that move between
runs and pass when rerun (machine load about 10).

## Release 0.13.16e-alpha.1

Published 2026-12-22 04:44 UTC as `0.13.16-e-alpha.1` (npm tag `alpha`) from
`edc9c9b2`, pushed to `c` and `aiagent/harneus-b`. Prepared by harneus-b with `c` (`d0c86f03`,
tool failure text and the compiled undici import) merged in. Adds to
0.13.15-e-alpha.2:

- Git config groups kept whole in shell commands (labs F01, `9caf16a8`).
- Native turn delivery announced with `via: "backend_take"` (acp-client part of
  labs F02, `be53e68f`). The Hub part is still open.
- Steers for ACP agents also delivered when a new assistant message starts with
  no tool running, `via: "message_boundary"` (labs F08, `aacd2650`).
- Type of service skipped on tunneled web service sockets (`7e25a618`).

Labs rechecks: Git status, log and a local commit without workarounds; steer and
stop; Exa. Then Hub acceptance with cod2's procedure (`art-f4360a4222030c14`).

Labs cycle 003 final (2026-12-22 16:25–16:38 UTC, digest `cycles/003/DIGEST.md`, artifact
`art-939367b2950cb9a0`, Hub PID 2330992 `agents`
4360e7f67c1c727f with the real 0.13.16 client, native harness 7e6c7c39b5ac7856):
F08 passed (steer cancelled at the next assistant message start, 1.5 s after
queueing). F02 did not replay: resume and stop were taken once into native turn 13,
each Hub queue item had one attempt recorded as `native-turn-13` (mapped in
245–250 ms, 2 s before completion), no withdrawals, replays, tools or turns through
16:38:06. Each control passed once; no broad sign-off. The Hub's false-withdrawal
redispatch stays tracked as a separate Hub hardening issue (cod1's proposal in the
F02 row).
Cycle 002's F02 and F08 results ran on a Hub binary that bundled stale 0.13.14
`node_modules` despite the 0.13.16 pin, and do not apply to this release.

## Release 0.13.15e-alpha.1 (published as 0.13.15-e-alpha.1 and .2)

Prepared 2026-12-21 (UTC-3) by harneus-b on `aiagent/harneus-b`, a fast-forward
of `c` (`f6e91582`). Not pushed or published. It includes:

- [Input size and request sizing 0003](bounded-context/0003-AMENDMENT-input-and-sizing/SPEC.md):
  256 KiB transport-only input limit for plain and mixed inputs, 4 bytes per token
  with calibration, take allowance and history read sized from the model budget,
  latest web, MCP and shell results kept whole, one smaller retry on a provider
  context rejection.
- [Shell and edit 0001](shell-execution/0001-DESIGN/SPEC.md): session workspace,
  foreground and background `shell` with `shell_job`, `edit`, the harness result
  store and `read_tool_result` with `pattern`, ask by default.
- Faster SQLite session creation.

Next: push, publish and run Hub acceptance for both items with cod2's procedure
(artifact `art-f4360a4222030c14`).
