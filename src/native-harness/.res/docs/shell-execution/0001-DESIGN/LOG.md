# Shell execution · log

## 2026-12-21 02:05 (UTC-3) · harneus-b · revision 2 of the spec

Prompted by the [12-21 gaps report](../../todos/12-21-REPORT-native-harness-gaps.md),
Gap 1. The spec was never implemented, so it is revised in place rather than amended.

RP decisions (2026-12-21):

- **Tool set.** Ship `shell` and one `edit` tool. `read`, `write`, `list` and
  `grep` are deferred, because the model reads and searches through the shell.
- **Edit approach.** `edit` uses exact-string replace, not a patch format. Line-number
  edits, unified diffs and whole-file rewrites were rejected as error-prone.
- **Runner.** It lives in the harness. The harness must be self-sufficient, with no
  dependency on acp-client's `terminal/*` or `fs/*` or on host callbacks.
- **Workspace.** The working directory is sent at open, as ACP agents receive it in
  `session/new`. acp-client sends `conversationDefaults.cwd`.
- **Outside the workspace.** Paths there are allowed, gated by the
  `outside_workspace` policy entry, with `ask` as the proposed default.

Proposals in this revision that still need RP review: latest open wins for `cwd`;
no workspace means no `shell`/`edit`; the subprocess environment allowlist; the
workspace section in the system prompt; the edit details (whitespace tolerance,
file creation, atomicity).

Current state checked: `src/agent.ts:175` and `:308`, `src/native/connection.ts:25`,
`interfaces/protocol/server.ts:282`.

## 2026-12-21 (UTC-3) · harneus-b · review 0001 and revision 3

[Review 0001](reviews/0001-review.md) found three blockers. The RP asked for a
model that copies what other harnesses already do instead of adding limits.
Only the single timeline, parallel conversations and policies are fixed; the
rest of the implementation can change.

RP decision (2026-12-21), may be revisited:

- **Long output.** Hybrid, as OpenCode, Claude Code and Pi do. The harness stores
  the full output in its own file store and returns head and tail with a result
  ID. `read_tool_result` reads the harness store first (host only for host
  functions), gains `pattern`, needs no approval and stays channel-scoped. With
  `shell`, the result also gives the file path. Shell-only reading was rejected:
  with `shell` at ask, every read would prompt, and any channel could read any
  other channel's output file. Recorded in business rules.

Applied in revision 3 as part of the same model (proposals, RP review pending):

- `shell` and `edit` default to ask and ignore the policy fallback (review B3).
- The environment is inherited minus harness credentials and secret-looking
  names, replacing the allowlist that would break real use (M11).
- The boundary is stated as approval, not isolation, as in OpenCode, Pi and
  Hermes (B2). No "trusted only" restriction.
- `outsideWorkspace` is a typed policy field checked for `edit` only; `shell`
  is not path-checked (M1, m9). Corrected the Codex and OpenCode claims.
- Edit: re-match after approval (`stale`), temp file plus rename, per-path
  serialization, symlink resolution (M3–M5).
- A new `cwd` applies from the next model call.

Still open from the review: the load and storage format change for the
workspace (M6, M7), approval request fields (M2), the edit runner contract
(M10), decision records to name (M12), the workspace path in tool descriptions
instead of the system prompt (m1), the outdated handoff and implementation brief
(M8, M9), and whether attachment tools fall under `outsideWorkspace` (m10).

## 2026-12-21 (UTC-3) · harneus-b · M0 questions settled

RP decisions (2026-12-21), applied to the spec:

- Workspace: optional `cwd` on create and open; load view
  `workspace: { cwd, available }`; storage version bump, older sessions open
  without a workspace (review M6, M7).
- Approval request: `command`, `cwd`, `outsideWorkspace`, `diff` up to 16 KiB
  (M2).
- One execution port with `run`, `read`, `writeAtomic`, `realpath`, shared by
  `shell` and `edit` (M10).
- Workspace path in the tool descriptions, system prompt unchanged (m1).
- Attachment tool paths go through `outsideWorkspace` (m10).
- Background jobs ship in this delivery (plan M5).
- Work split: cod1 implements input sizing, cod2 implements shell, harneus-b
  coordinates and reviews milestone gates.

## 2026-12-21 (UTC-3) · harneus-b · review 0002 and revision 4

[Review 0002](reviews/0002-review.md) covered both work items. RP decisions:

- Output view stays within the 16 KiB inline limit (H-M1).
- Host-passed command variables dropped; agent config `shell.keepEnv` names
  inherited variables to keep despite the secret filter, as in Codex (H-M5).
- The workspace is set only by an executable open; a view open with a different
  `cwd` is `invalid_state`; not exported (H-M4).

Applied: latest `shell`/`read_tool_result` results kept whole through
`keepLatestWhole` from the input-sizing amendment (X-B1); `read_tool_result` and
`shell_job` exempt from policy (H-M2); job contracts (records, `shell_job`,
completion via external notices with `itemId: job:<id>`, lifecycle hooks,
`uncertain` after restart) moved to M0 (H-M3); storage format 11 layered like
web and attachments, archive unchanged; `ResultReference.source`; `pattern` is
literal with `ignoreCase`; path scoping stated; reserved names and policy
fingerprint; missing directory is a dispatch error; CLI resume keeps the
workspace; AC9 rewritten; handoff section and implementation brief replaced by
the plan. Merge order with cod1 in PLAN M0. Decisions 0046–0048 reserved.

## 2026-12-21 13:44 (UTC-3) · cod2 · M0 contract draft

Decisions 0046–0048 and contracts cover workspace binding and format 11,
execution, permissions, producer-scoped results, jobs and lifecycle hooks.
No runtime changes. Input sizing owns `keepLatestWhole`.

On 2a4f3d99, `bun run typecheck` passed and
`bun test ./test/{boundaries,config-policy,tools-catalog,tools-protocol,storage-memory,storage-sqlite}.test.ts`
passed 146 tests with zero failures. These check compatibility of existing
behavior. Rebase on input-sizing M0 and review remain pending.

## 2026-12-21 13:54 (UTC-3) · cod2 · M0 ready for review

Rebased on e2bdb5a3 after the attachment contract import on 9f5165f9
failed the boundary test. ShellResultToolDefinition now requires
`keepLatestWhole: true` for shell and read_tool_result.

`bun run typecheck` and `git diff --check e2bdb5a3` passed.
`bun test ./test/boundaries.test.ts` passed (1 test).
`bun test ./test/{config-policy,tools-catalog,tools-protocol,storage-memory,storage-sqlite}.test.ts`
passed (151 tests, zero failures). Runtime work awaits the M0 gate.

## 2026-12-21 14:03 (UTC-3) · cod2 · M1 session workspace

On 11625d3b, format 11 stores the local directory and underlying format.
Memory and SQLite bind on executable open, preserve omitted cwd and export
the portable base. Protocol views check current directory availability.
CLI start defaults to its process directory only on create. The native host
forwards conversationDefaults.cwd independently of the launcher directory.
Managed config validates shell.keepEnv names. Decision 0048, spec and the
read arguments use ignore_case. Dispatch checks come with the tools in M3–M4.

- Harness and acp-client `bun run typecheck` passed.
- Harness `bun test --timeout 30000 ./test/{workspace-storage,workspace-protocol,development-cli,config-policy,storage-memory,storage-sqlite,session-file,protocol,attachment-tables,attachment-memory,web-usage-storage,boundaries}.test.ts` passed 146 tests.
- acp-client `bun test --timeout 30000 ./test/native/{workspace,host}.test.ts`
  passed 36 tests, including real stdio create and reopen.
- `git diff --check 11625d3b` passed. Awaiting review and cod1-first integration.

## 2026-12-21 14:07 (UTC-3) · cod2 · M1 integration recheck

Added a fresh-endpoint test with an incompatible policy. A different cwd
fails with invalid_state and both inspection and a later executable open
confirm the stored binding is unchanged.

After rebasing on 2dbc274d, both typechecks passed. The M1 commands above
passed 147 harness tests including boundaries and 36 acp-client tests
including stdio workspace create and reopen. Rebasing again on f741fb65
changed only the input-sizing spec and log. git diff --check passed.

## 2026-12-21 14:17 (UTC-3) · cod2 · M2 local draft

On 48951ef4, added the session-bound result store contract to 0048 before
implementation. Output streams to private files with seven-day expiry and
cleanup on restart. Reads check committed ownership and route by producer.
Literal line search uses bounded byte reads for either source. The scoped
reader is exempt, offered with shell or catalog, and sets keepLatestWhole.
Updated the strict catalog expectation for that exemption.

- Both projects passed `bun run typecheck`.
- Harness `bun test --timeout 30000 ./test/{result-store,tools-catalog,tools-protocol,config-policy,boundaries,model-stream-adapter,development-cli,workspace-protocol}.test.ts` passed 64 tests.
  After adding a pagination case, `bun test test/result-store.test.ts`
  passed all four fixture tests including escaped multibyte reconstruction.
- acp-client `bun test --timeout 30000 ./test/native/{functions,function-host}.test.ts`
  passed 17 tests.
- Pending cod1 M2 integration, rebase and verification of the full latest
  page in the next model request.

## 2026-12-21 14:23 (UTC-3) · cod2 · M2 integration recheck

Rebased on 075e941a. Open-time sizing and turn offers now share the
shell-dependent rules after policy filtering. A static shell and job control
definition count alongside one reader. A denied shell alone supplies neither
scoped tool. The fixture compares each next model input against the committed
result, including a shell preview above 2 KiB and a reader page above 16,000
text bytes. Actual Bash and job implementations remain M3 and M5.

- Both projects passed `bun run typecheck`.
- Harness `bun test --timeout 30000 ./test/{result-store,session-intake,tools-catalog,tools-protocol,config-policy,boundaries,model-stream-adapter,development-cli,workspace-protocol,workspace-storage,storage-memory,storage-sqlite}.test.ts` passed 178 tests.
- acp-client `bun test --timeout 30000 ./test/native/{functions,function-host,workspace}.test.ts` passed 18 tests.
- `git diff --check 075e941a` passed.

## 2026-12-21 14:37 (UTC-3) · cod2 · M3 foreground shell

Rebased on 70b49740. Copied fixed offers before adding the reader and
documented older importers in 0048. Amended 0046 before implementation
for workspace-aware sizing under ownership, a command-only port and output
backpressure. Kept legacy intake when supplied storage lacks openLimits.

Bash owns a process group with bounded termination and drain. Tests cover
child-held pipes, escalation, interruption, timeout, environment filtering,
independent directories, nonzero exit and escaped output. Overflow combines
streams in arrival order on disk and previews them separately. Dispatch
uses the existing approval gate, asks by default, checks workspace again
and passes the exact command and cwd. The stdio test verifies one launch.
Background requests are unavailable until M5. Edit is M4.

- Both projects passed `bun run typecheck`. `git diff --check 70b49740` passed.
- Harness `bun test --timeout 30000 ./test/{bash-runner,shell-protocol,shell-tool,approval-protocol,result-store,session-intake,config-policy,workspace-storage,workspace-protocol,development-cli,tools-catalog,tools-protocol,boundaries,storage-memory,storage-sqlite}.test.ts` passed 200 tests.
- Updated acp-client tool-list expectations for workspace sessions. One
  combined rerun hit the host test's 60 ms startup deadline. Unchanged
  `bun test --timeout 30000 ./test/native/host.test.ts` passed 35 tests and
  `bun test --timeout 30000 ./test/native/{workspace,functions,context-budget}.test.ts`
  passed 14 tests separately.

## 2026-12-21 14:55 (UTC-3) · cod2 · M4 edit

Rebased onto 577ea0ef. Edit now resolves paths through links before the
outside-workspace decision, asks once with a bounded unified diff, then
rechecks under a per-path lock. Replacements are ordered, preserve mode and
line endings, and use a flushed sibling file and one rename. A changed
approval target fails stale. The spec makes the 0047 fallback rule explicit.
The assembly in src/index.ts stays with the other built-ins so sizing, offer,
policy checks and paired results use the same turn state. File operations and
matching live in the adapter and edit capability.

- Both projects passed `bun run typecheck`. Diff checks passed.
- Harness `bun test --timeout 30000 ./test/{edit-tool,edit-protocol,shell-tool,shell-protocol,result-store,approval-gate,approval-protocol,config-policy,boundaries,development-cli,workspace-protocol,session-intake,tools-catalog,tools-protocol}.test.ts` passed 126 tests, including AC8 and path permissions in AC9.
- Root acp-client `bun test --timeout 30000 ./test/native/{context-budget,workspace,functions,host}.test.ts` passed 49 tests.
- On 61f80f3a some stdio cases hit the two-second client deadline during
  session/create or channel/push. The unchanged deadlines passed on the final
  run. The root context-budget regression reproduced on that base without
  shell M4 and passed after cod1's 577ea0ef fix. The scripted agents-even
  scenario remains part of M6.

## 2026-12-21 15:12 (UTC-3) · cod2 · M5 background jobs

Local draft on 84076b6e, pending cod1-first integration. Extended 0048 and
the contracts before implementing the workspace journal, streaming output
allocation and resource holds. The scheduler owns generic confirmation
waiters alongside turn waiters. The session assembly uses the existing
approval, dispatch and result paths. These additions stay with the existing
lifecycle and tool wiring in channels.ts and index.ts. The shell capability
owns job records, retries, channel scope and recovery.

Background launches are fenced before asynchronous setup. A live result ID
is persisted before Bash starts. Termination commits before notice delivery.
A pipe watcher kills the detached group on abrupt process loss. Pending
controls show suspending until termination is confirmed. Stop, replacement
and deletion behavior is documented in the spec. Also added best-effort
directory sync after the edit rename.

- Both typechecks and diff checks passed.
- The 20-file harness run (shell-jobs, bash-runner, shell-tool, shell-protocol,
  result-store, edit-tool, edit-protocol, approval-protocol, channel-controls,
  suspension, external-notices, startup-channel-changes, workspace-storage,
  workspace-protocol, session-intake, config-policy, development-cli,
  storage-memory, storage-sqlite, boundaries) had 235 passes and two failures.
  Fixed immediate reopen by keeping close synchronous without resources.
  The other failure hit the two-second stdio session/create deadline.
  Reruns passed 20 job and shell protocol cases and 35 config, CLI and intake
  cases. All 14 job tests passed with the final provisional checkpoint test.
  A further nine-file run passed 67 cases and hit two session/create deadlines
  in config-policy. Both passed unchanged on targeted rerun.
- Root acp-client `bun test --timeout 30000 ./test/native/{workspace,functions,context-budget,host}.test.ts`
  passed 49 tests.

## 2026-12-21 15:15 (UTC-3) · cod2 · M5 stdio startup timing

Measured 5faf208a in a temporary instrumented copy. Each sample starts a
fresh stdio harness with a separate temporary SQLite home and the scripted
echo fixture. Timed only the client call to `session/create` after initialize,
alternating which case went first. The test helper sets a **2,000 ms** RPC
deadline (`test/helpers/stdio.ts`), independent of Bun's test timeout. The
measurement copy used 15 seconds to observe slow replies without censoring.

| Local workload | Samples per case | No cwd, median ms (range) | Bound cwd, median ms (range) |
| --- | ---: | ---: | ---: |
| Sequential, no local typechecks | 6 | 1,209 (619–1,687) | 1,014 (785–1,628) |
| Sequential during both typechecks | 6 | 680 (635–1,413) | 1,099 (582–1,809) |
| Two concurrent series, separate homes | 12 | 622 (398–1,086) | 1,096 (384–1,806) |

None of the 48 creates hit 2 seconds, so these runs cannot establish that the
earlier timeouts were load-only. In `state/storage/sqlite.ts`, executing
SCHEMA and installReadIndexes in publish, before workspace binding, accounted
for a median 78% of unbound and 74% of bound request time. The remainder of
adapter.open after publication, which includes binding and recovery, had a
measurable cost (median 18 ms unbound and 75 ms bound). The fresh result store
including sweep took 0.49 ms and 0.46 ms respectively. Bound shellJobs setup
including the empty journal scan took 0.90 ms median, 8.03 ms maximum.
These measurements cover create, not reopen with a populated journal.

In a temporary diagnostic variant, grouping SCHEMA and installReadIndexes
in one transaction with synchronous=FULL retained reduced sequential create
medians to 326 ms unbound and 334 ms bound (six each). This suggests a
follow-up for SQLite startup. No production code or test deadlines changed.

## 2026-12-21 15:37 (UTC-3) · cod2 · M5 gate on 4b2c52a2

All 15 draft commits rebased unchanged by range-diff. Both typechecks and
diff checks passed. Kept the SQLite startup experiment separate.

- Harness `bun test --timeout 30000 ./test` ran 676 tests across 106 files.
  671 passed, three image checks skipped (ffmpeg and ffprobe absent), two
  failed. The stdio suspension case hit the two-second session/create RPC
  deadline and passed on rerun. Exa HTTPS CONNECT failed again in Undici
  7.29.0 with setTypeOfService EBADF on Bun 1.4.5. The same test reproduced
  the error on an unmodified archive of 4b2c52a2 with the same dependencies.
- Root `bun test --timeout 30000 ./test/native` ran 311 tests in 35 files.
  308 passed. Three checkpoint cases timed out (permission responder, consumer
  timeout and reattachment). The reattachment test also left its wait for
  Alice's tool outstanding after session/create timed out. All three passed
  on targeted reruns with the original deadlines.

## 2026-12-21 15:45 (UTC-3) · cod2 · M6 integration and acceptance

On 48618a11, a2ceb4e0 fixes a live job read race. The regression holds the
writer's published byte count behind a visible append. Three successive
non-final reads use the observed file length. Before the fix the first failed
with invalid_result. Host and settled references retain the recorded bound.
Foreground process groups now have the owner-loss watcher too. Shell approvals
show background and effective timeoutMs, including null for no deadline.

- Both projects passed typecheck and diff checks passed.
- Harness `bun test --timeout 30000 ./test/{bash-runner,shell-tool,shell-protocol,shell-jobs,result-store,edit-tool,edit-protocol,approval-protocol,workspace-protocol,session-intake,boundaries}.test.ts` passed 77 tests.
- Root `bun test --timeout 30000 ./test/native/{shell,workspace,functions,host,context-budget}.test.ts` passed 50 tests. The new scripted HTTP provider drives
  real ACP-client stdio for "check ./agents-even", verifies the bound path
  in the offer, lists a file, approves a single outside edit, and reads the
  actual long result by offset and literal pattern with no host executor.

Local live acceptance used OpenRouter deepseek/deepseek-v4.1-flash through
native stdio with a temporary workspace and six protocol approvals. Approved
the listing, denied a marker write and verified absence, then approved and
verified an edit. Three approved background launches produced one notice
each. Normal exit woke the idle conversation. Channel suspension confirmed
cleanup and held the interrupted notice until resume. SIGKILL of the owning
harness followed by reopening the same session delivered uncertain. The two
interrupted commands each wrote exactly one marker line. Nine turns completed.
The credential was supplied only through the environment. The final scan of
stderr, events retained by the driver and temporary files found no key.

**Hub acceptance pending release.** The current Hub agent runs the previous
build. Registered the post-release operator script as art-f4360a4222030c14
(native-shell-hub-acceptance.md) under cod2-d. No deployment or reconfiguration.
The coordinator owns README, BUSINESS_RULES and WORK updates.

## 2026-12-21 15:49 (UTC-3) · cod2 · SQLite startup follow-up

Separate storage change on 52628055. The new draft database installs SCHEMA
and the read indexes in one transaction. Kept synchronous=FULL, foreign keys,
the existing metadata transaction, atomic publication and test deadlines.
Existing files use the same open path as before.

Compared the original and batched implementations with the unmodified stdio
helper (2,000 ms RPC deadline). Timed only session/create after initialize.
Each of 12 pairs used two fresh processes and separate temporary homes with
the same scripted echo fixture. Alternated which build ran first. The
baseline was d226eb24, code-identical to 52628055 apart from documentation.

| Binding | Samples per build | Before median ms (range) | After median ms (range) |
| --- | ---: | ---: | ---: |
| No cwd | 6 | 649 (486–1,214) | 288 (92–668) |
| Bound cwd | 6 | 638.5 (546–743) | 234 (125–384) |

All 24 calls succeeded. This small sample measures local startup and does
not guarantee a deadline under load.

The regression compares ordered sqlite_schema rows after create and reopen.
A separate compatibility check compared pre-change create, post-change create
and post-change reopen of an old database. All 41 unbound and 42 bound rows
matched, including SQL definitions.

Both typechecks and diff checks passed. Harness
`bun test --timeout 30000 ./test/{storage-sqlite,workspace-storage,workspace-protocol,config-policy,session-file,attachment-tables,web-usage-storage,boundaries,protocol,suspension,shell-protocol}.test.ts`
passed 130 tests. The three previously timed-out root native checkpoint
cases passed together with unchanged deadlines.

## 2026-12-21 (UTC-3) · harneus-b · RP decision on deny fallback

RP decision: a policy whose fallback is deny still offers `shell` and `edit` with
approval. Only a named `tools.shell` / `tools.edit` entry of `deny` hides them,
as decision 0047 and BUSINESS_RULES state. No change.

## 2026-12-21 21:35 (UTC-3) · cod2 · D · RPC latency diagnosis

At 4127f953 the 2 s test timer covers the whole client round trip.
Synchronous SQLite writes contribute substantial delay. The other important
factor for push is when the server gets to write the acknowledgment.
In kernel/channels.ts, accept queues pump as a microtask before the async
protocol request resolves. In a sampled push the server committed acceptance
and began the turn before returning the handler result. Take, context build,
startCall and startAttempt transactions then ran before the response write.
The stdio writer in interfaces/protocol/framing.ts serializes writes on a
promise chain. Work for one turn can delay another channel's acknowledgment.

Measurements on this shared Linux host used a temporary instrumented copy.
Recorded client start/finish, dispatch/return, frame writes, SQLite transaction
timings and thread scheduling counters. No request bodies were needed.
Ran service-egress and suspension plus three root native checkpoint tests
(permission responder, consumer timeout and reattachment during a targeted read).

- Without strace, 19/19 harness and 3/3 checkpoint passed. Stdio create
  median/max was 164/544 ms (19 samples), push 93/747 ms (40). The 747 ms
  push spent 22 ms before dispatch, 80 ms inside the handler and 645 ms
  afterward. The write started 644 ms after handler return, with 527 ms
  spent in synchronous COMMITs in that interval.
- Filtering strace to fsync/fdatasync with seccomp-bpf, the same 22 passed.
  A 587 ms create spent 313 ms in 14 syncs and the handler accumulated
  94 ms runnable wait. A 1,065 ms push spent 390 ms in 16 syncs.
- Broader filesystem tracing with transaction caller markers increased
  overhead and reproduced two timeouts (17/19 harness passed). In service
  egress the create timer fired at 2,044 ms during open. By then schema
  and draft publication had spent 728 ms in syncs. The server had already
  accumulated 470 ms runnable wait from dispatch through draft commit.
  In the two-channel suspension test the second push dispatched at +252 ms,
  returned at +781 ms, timed out at +2,024 ms and began writing at +2,174 ms.
  The first response began writing at +1,259 ms and its write promise
  resumed at +1,925 ms amid model and tool processing. Server syncs took
  680 ms across both turns up to the second write. These traced cases show
  where time can accrue. They do not estimate normal failure frequency.
  The selected root checkpoint tests did not reproduce a timeout.

Next experiment would be to give pending acknowledgments a chance to flush
before starting turn work, checking ordering, suspend and concurrent channel
semantics. Profile remaining independent publication transactions separately.
No runtime, durability or deadline changes.

Clean rerun without instrumentation passed 19/19 harness and 3/3 selected root tests.
