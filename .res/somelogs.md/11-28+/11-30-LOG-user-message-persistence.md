# User-message persistence implementation log

Branch: feat/durable-message-status
Spec: 11-28-SPEC-user-message-persistence.md

## Step 1 — shared ordered admission (2026-11-30)

Implemented stable inputMessageId storage (SQLite schema 23), ordered per-conversation admission, shared media/participant/user recording for ACP and native, cancellation visibility, dispatch barriers, and admission-time identity updates. ACP provider preparation reuses resolved inputs; out-of-band selection uses a dispatch-time watermark. Removed the obsolete operation-keyed out-of-band fallback. No turn binding is fabricated for user input.

Self-review found and fixed a regression where a previous queue drain could unwind after a newly settled handle started another drain, clearing the new operation's protocol attribution. Generation guarding now prevents that. Reviewed failed combined admission settlement as well.

Validation: TypeScript; 122 tests across admission, owner, steering, native withdrawal/checkpoint, and out-of-band suites passed. Additional focused admission/combined-input review run passed. The handoff protocol-attribution test was compared against original source to establish the regression and then passed with the fix.

Intentional behavior changes: queued inputs are recorded before dispatch; invalid queued native media now rejects at admission rather than waiting behind the active turn; combined ACP inputs have individual input-keyed record IDs; user records no longer imply a turn operation ID. Updated affected expectations. No known unintended regression remains in the checked suites.

Testing gaps/limitations: broad characterization snapshots, worker-recovery consumers, and full schema migration coverage are deferred to final integration review. Delivery statuses are still live-only in this intermediate commit; withdrawn admitted records receive durable delivery outcomes in step 2. Local admission is not an automatic restart/resend queue. Native provider payload semantics are unchanged.

## Step 2 — durable latest user status (2026-11-30)

Added required user delivery-state update API, SQLite schema 24 status column, atomic monotonic updates, shared transition rules, and insertion equality that excludes mutable delivery state. Updates preserve sequence/content/metadata and do not append snapshots. ACP now promotes delivered and seen together. Per-input status barriers make settled handles readable immediately; MessagePersistenceError retains successful provider results and/or original execution errors when saving status fails. Capture-excluded inputs are tracked explicitly by the owner and do not create placeholders.

Validation: TypeScript and 54 tests across status, admission, native withdrawal, and SQLite persistence/migrations passed. Additional injected seen-write failure test passed and verified preservation of provider success. Admission tests now assert reopened seen/withdrawn values. Direct persistence tests cover no-op backward/failed-after-seen updates, missing targets, unchanged sequence, duplicate insertion after advancement, and immutable-content conflicts.

Self-review/regressions: migration tests exposed duplicate-column errors when older-version fixtures retained newer columns; migrations now inspect actual columns before adding them. The step-1 input index was globally unique although identity is conversation-scoped; replaced it with an indexed lookup and transactional per-conversation duplicate enforcement. These issues are fixed in this commit. No known unintended regression remains in the checked suites.

Testing gaps/limitations: no multi-process status writer stress test; atomic SQLite transaction behavior is covered through normal repository operations. Abrupt crashes retain only committed status writes. Reopened unfinished inputs are not reconciled automatically. Broad characterization/worker-recovery expectation updates remain for final integration. Assistant delivery acknowledgements are implemented in the next step.

## Step 3 — assistant acknowledgements and final integration (2026-11-30)

Implemented required assistant sent/acknowledge/query persistence methods and public conversation APIs. Sent is saved immediately before committed-record publication; event payloads carry the effective state and permit acknowledgement inside callbacks. Received/seen update the latest assistant snapshot transactionally; later snapshots/final records inherit it in the same insertion transaction. Generic appends cannot fabricate advanced acknowledgements, and retry equality ignores mutable status. No delivery-state table or per-token work was added. Capture-excluded live output returns not-tracked without creating placeholder records. Updated consumer documentation and the spec implementation notes.

Self-review and regressions fixed in this commit:

- The step-1 admission await changed immediate-stop behavior for detached conversations. Removed admission scheduling points when no Agent-owned admission exists; original detached stop expectations pass.
- Admission-time queued records could enter recovery context before dispatch. ACP receipt-through-seen promotion now happens at the actual supervised provider prompt barrier after recovery/hooks, rather than merely turn scheduling. Recovery/checkpoint sources exclude undelivered new inputs; checkpoint coverage waits for live pending inputs without being blocked forever by abandoned pre-restart queue records. Legacy records remain supported.
- Wrapping provider dispatch initially dropped PreparedTurn's dynamic live/replay signal and caused a supervision timeout. Preserved the getter; all 10 fake-controller supervision tests pass after the fix.
- Queued assistant publication failures could become unhandled before finalization drained them. Observe write rejection immediately while retaining it for the operation drain; MessagePersistenceError preserves provider success when sent persistence fails.
- Updated worker-recovery and transcript/turn-path test consumers to use input identity rather than assuming every user record has a turn operation ID. Updated characterization snapshots for intentional admission timing, individual combined-input IDs, and delivery fields; no status-only message revisions were added.
- Added actual schema-22 missing-column migration coverage, conversation-scoped input/assistant isolation, and correction of the intermediate schema-23 globally unique input index on upgrade.
- Retained out-of-band delivery fallback for custom backends lacking a cursor repository, using completion metadata and legacy fallback instead of assuming new user operation IDs.
- Retained input status tracking after handle settlement for late observations; resolved-media admission caches are released. Captured/uncaptured identity bookkeeping lives for the conversation runtime, like the existing status tracker.

Validation:

- Final TypeScript checks and git diff --check pass.
- Combined acceptance/regression gate: 193 tests across 13 suites passed (owner, steering, native checkpoint/withdrawal, user status, admission, assistant delivery, out-of-band, checkpoint coordinator/recovery, turn path, worker process recovery, SQLite persistence).
- Latest post-review gate: 38 tests across 6 suites passed, including the repaired supervision path, out-of-band fallback, stop/identity failure, checkpoint/recovery, and acknowledgements.
- Latest assistant suite: 5 tests passed, including durable callback acknowledgements, streaming/final carry-forward, standalone append, capture exclusion, failed sent persistence, and an injected interruption between saving sent and emitting its event followed by reopen.
- SQLite migration/isolation suite: 37 tests passed, including a real schema-22 table without the added columns and equal logical/input IDs in different conversations.
- Characterization snapshots were updated, reviewed for expected changes, then rerun without update: 37 tests and 35 snapshots passed.
- Broad regression run: 2437 passed, 3 skipped, 2 failed across 273 files. One failure was the live/replay wrapper regression described above, subsequently fixed and verified with the complete 10-test supervision suite. The other is the unchanged native-harness HTTPS egress test described below. Final small self-review changes were covered by targeted reruns, not another complete 5-minute harness run.

Unresolved test failure (not introduced by this work): src/native-harness/test/service-egress.test.ts, “Exa operations use the verified HTTPS CONNECT tunnel”, fails in undici/Bun with setTypeOfService EBADF. It also fails in isolation (3 pass, 1 fail); the harness is independently extractable and this test does not use the changed acp-client paths. No harness or dependency workaround was made in this feature. The full suite is therefore not green in this environment. No known feature regression is left unresolved after the targeted fixes/reruns.

Testing gaps and accepted limitations:

- No SQLite throughput/latency benchmark or sustained multi-process acknowledgement stress test. Assistant snapshot insertion and publication each perform indexed latest-state reads; there is no per-token status work.
- The sent/emission failure window was tested with a deterministic injected exception and reopen, not an OS SIGKILL at that exact instruction. Sent can persist without observed publication; received remains the consumer's receipt evidence.
- Delivery state is per logical message, not recipient/device/revision. Seen during streaming does not prove the final content was seen.
- Capture-excluded assistant messages cannot have durable acknowledgements; missing versus not-tracked can become indistinguishable after restart.
- No automatic local queue replay, unfinished-input reconciliation, historical message backfill, or historical status inference. Detached legacy/v2 transcript behavior remains outside Agent-owned status persistence.
- Custom persistence implementations must implement the new required methods. The provided SQLite backend is tested; external implementations are not exercised here.

## Atlas review follow-up (2026-12-09)

Verified the read-only review and fixed confirmed races:

1. Admission rejection removes the queued operation before settling/cleanup, preventing dispatch after the caller has observed rejection. Regression test holds an earlier native dispatch, rejects a queued admission, drains the queue, and asserts no rejected input was pushed.
2. All delivery mutations now use the repository WriteRunner; root mutations wait behind unrelated transactions rather than nesting savepoints inside them. Delivery-state query uses the root read runner too. Regression test queues sent/received/user-seen while an unrelated transaction awaits and then rolls back, and verifies all delivery updates survive.
4. afterPrompt wraps publication and identity follow-ups in OwnedPromptPostCommitError with the already-committed provider attachment. Preserved the agreed spec behavior that failed sent persistence suppresses publication; did not adopt the suggestion to publish a misleading event despite that failure. Existing owner/assistant failure suites pass. No new dedicated final-only attachment-publication-failure test was added.
5. Taken inputs are retained in checkpoint/recovery sources. Completed turns also persist delivered for captured inputs inside their completion transaction, without regressing seen or terminal states. Queued/received and terminal withdrawn/failed inputs remain excluded under the no-replay policy.
6. awaitAdmission cancellation/stop settles the whole combined item; terminal settlement is guarded against repeated callbacks. Regression test stops an ACP combined run while its second admission waits and verifies both handles settle.
7. Zero/missing out-of-band cursors now consult the completed-record fallback even when a cursor repository exists, preserving old-history delivery suppression.
9. Settlement cleans admittedInputIds and captured-input bookkeeping as well as admission/status-write maps. This supersedes the earlier lifetime-retention note for settled user inputs.
10. ALTER TABLE delivery_status now carries the same allowed-value CHECK as fresh schema creation.

Intentional compatibility consequences / remaining review limitation:

- Item 3: required custom-backend methods are explicitly approved by the spec (backward compatibility was waived). Added a prominent consumer-guide migration statement. No optional-method fallback was added.
- Item 8: user records without turn operation IDs are also explicit in the approved admission model. Operation-scoped reads cannot retrieve admitted inputs, and operation-based recent-page expansion can omit the paired prompt outside its sequence window. Documented this as a known consumer compatibility limitation, not a fixed pagination guarantee. Restoring durable input-to-turn grouping requires a separate association decision; no guessed turn IDs or insertion-order changes were introduced.
- Publishing committed records despite failed sent persistence would contradict the agreed publication gate. Suppression is retained; attachment post-commit acknowledgement is repaired. Broader internal-inference error handling remains governed by its existing completion path.

Validation: TypeScript passes; 96 tests across six affected suites passed; 45 admission/SQLite tests passed including the two new race regressions; final 41-test gate across admission, supervision, assistant delivery, out-of-band delivery, and consumer history passed. git diff --check passes. No complete harness rerun, performance benchmark, or new process-crash stress suite in this follow-up. The prior unrelated HTTPS EBADF limitation remains recorded above. No newly observed unintended test regression remains in these targeted gates; operation-scoped prompt pairing remains the explicit limitation described above.

## Atlas follow-up review (2026-12-09, after 3777a548)

Disposition and changes:

1. Running native steer admission failure was not reproduced. sendToBackend already registers the wait, awaits host.beforeSend/awaitAdmission, and removes the wait on failure; rejection already removes acceptedMessages. Added a real held-turn/native-steer regression proving rejection, zero injection, and cleanup of accepted/backend wait state. No speculative second withdrawal path was added.
2. Confirmed batch failure suppressed independent records. Publication now emits successful records individually, continues past failed markers, and reports failures afterward. The failed record remains suppressed, as required by the approved sent-persistence gate; it is not emitted with an unset delivery status. Added a three-record batch test failing the middle marker and checking that first/third events are delivered. Self-review then exposed event reordering when marker writes queued behind metering commits; added an ordered, failure-resilient Agent publication chain. Unchanged characterization contracts/snapshots now pass.
3. Historical queued/received/null-status inputs are retained in checkpoint/recovery context, along with taken inputs. Terminal withdrawn/failed inputs remain excluded. Recovery explicitly excludes live queued/received inputs via the live-conversation predicate so the current prompt is not seeded and then dispatched again. Historical uncertain evidence is annotated as context, not inferred delivered or automatically replayed. Added direct null/queued/received/taken/terminal and live-input seed coverage.
4. Per-provider-context OOB cursors are authoritative when a cursor repository exists, including zero. The conversation-wide fallback is now limited to backends lacking that repository. This supersedes the zero-cursor fallback in the previous follow-up: preventing cross-context omission takes precedence over suppressing possible duplicate legacy-context delivery. Added a new-context test after delivery in the original context. A missing cursor in old history may conservatively replay OOB rather than silently claim receipt in the new context.
5. Durable status writes and completed-turn delivery evidence no longer depend on capturedInputs surviving cache release. Session observers also schedule non-queued late receipt writes after handle cleanup; finished late-write promises are removed. Added direct releaseInput/recordMessageStatus coverage and an actual delayed seen receipt after handle settlement, verifying delivered advances to seen in SQLite.
6. The existing combined-stop test now also asserts both persisted user delivery states are withdrawn after handle settlement. Cancellation still uses the normal tracked status-write path and fan-out settlement.
7. Removed nested bun:sqlite transaction wrappers from delivery methods: WriteRunner already owns transaction boundaries. Added scoped-acknowledgement rollback coverage alongside the existing root-write/unrelated-rollback isolation test.

Validation: TypeScript and git diff --check pass. Final combined gate: 117 tests across eight suites passed. Independent unchanged characterization/turn-path/assistant gate: 59 tests and all 35 snapshots passed without snapshot updates. The initial characterization run caught the ordering regression described above; it was repaired rather than updating expectations. No full harness rerun or load benchmark in this follow-up. The previously isolated HTTPS EBADF test limitation and acknowledged operation-grouping compatibility limitation remain unchanged. No newly observed unintended regression remains in the targeted gates.

## Approved follow-up, step 1 — bounded publication retry (2026-12-13)

Implemented two total marker attempts with one 25 ms backoff, restricted to SQLite BUSY/LOCKED error codes and extended variants. First-attempt success and permanent/unknown errors have no retry delay. Publication remains ordered; exhaustion identifies the record through exported AssistantPublicationError and releases later records. No prompts, provider generation, or third-party delivery are retried. Recheck deletion before the second attempt. Agent shutdown aborts backoff and drains its publication chain before resources close. At most one retry timer is active; the existing publication chain is reused.

Self-review: retained per-record error isolation and failure-resilient publication ordering. Cancellation removes its abort listener/timer, and shutdown does not start a second attempt. Actual in-flight backend writes are awaited, not forcibly cancelled. A hung backend remains outside the delay bound. No new known regression in the checked suites.

Validation: TypeScript and git diff --check pass. Retry/assistant, unchanged characterization, and supervision gate: 58 tests and all 35 snapshots passed. Added transient-success/exhaustion/permanent-error, duplicate-emission/order, shutdown, and deletion tests. Testing gaps: injected errors exercise control flow rather than genuine SQLite contention; no load benchmark or full harness rerun; shutdown timer cancellation is covered, but no attempt is made to interrupt arbitrary unresolved custom backend promises.

## Approved follow-up, step 2 — explicit execution uncertainty (2026-12-13)

Added shared prompt-only uncertainty annotation/instruction for checkpoint source and recovery-tail construction. New input-identified user records with queued, received, taken, or missing delivery evidence are marked executionEvidence=unconfirmed; missing status is labelled unknown in serialized context only. The instruction explicitly forbids claiming execution/completion or automatically replaying them, including inference from an unrelated assistant response. Canonical records are not mutated. Legacy records, delivered/seen evidence, terminal exclusions, and live-pending boundary logic retain their existing handling.

Self-review: verified source construction preserves original content/status evidence and does not turn the annotation into a persisted milestone or retry operation. Terminal inputs remain filtered and legacy input lacks the new annotation. No new regression observed; no characterization expectations were changed.

Validation: TypeScript and git diff --check pass. Checkpoint strategy/recovery/coordinator/SQLite gate: 53 tests passed. New checkpoint test exercises all uncertain statuses, delivered/seen, terminal exclusions, legacy treatment, and unchanged stored history. Recovery coverage verifies explicit unknown/unconfirmed labels and instruction text. Final combined gate for both follow-up steps: 167 tests across ten suites, zero failures, all 35 existing snapshots passed (admission, assistant retries/acknowledgements, owner, out-of-band, characterization, supervision, checkpoint strategy/recovery/coordinator, SQLite persistence).

Testing gaps/limitations: tests verify generated context and instruction content with scripted inference, not live-model obedience or summary quality. No full native-harness rerun, process-crash stress run, custom-backend contention test, or performance benchmark. The previously recorded unrelated HTTPS EBADF failure and accepted operation-scoped grouping limitation remain unchanged. No known newly introduced regression remains in the targeted gates.

## Final-review problem 1 — separate source capture from provider adaptation (2026-12-13)

Implemented the approved two-stage shared media pipeline. materializeParts prepares sources without capability gating and retains automatic-vs-explicit copy/link intent; preparePartsForProvider performs pure eventual-provider selection/validation. resolveParts composes those stages for existing direct-client/standalone callers. Admission uses materialization + existing persistParts transaction/capture policy; its existing cache now holds prepared input. beforePrompt uses negotiated current capabilities after provider readiness. No new persistence path or scheduler, schema change, duplicate store write, or source reopening at dispatch was added.

Self-review: preserved normalization, SVG kind mapping, thresholds, explicit links, ref ownership, keep/record policies, strict unsupported-copy errors, native validation and PTY rejection. An automatic below-threshold path retains a link alternative. If reading its copy fails while the link is valid, cache the read error: link fallback is allowed only when capabilities select it; supported-copy dispatch rethrows the error. Canonical history represents the captured source, not necessarily its eventual provider transport. This can capture copy bytes even where delivery later selects a link; explicit links remain unopened for content. Existing source validation errors still reject without partial user-record commit.

Validation: TypeScript and git diff --check pass. Existing media suites passed before adding regressions. Final focused gate: 150 tests across 13 files passed, including all 35 unchanged characterization snapshots, media parts/store/client/content/capture/persistence/transcript, admission, handoff, native checkpoint, and withdrawal. Additional five-test media-admission suite passed after adding a real queued provider switch in both capability directions. The original reviewer reproduction /tmp/final-review-media.ts now reports SUCCESS with initial capabilities still null.

New coverage: deferred first image/audio/file copies; capture content/none; exactly one configured media-store put per captured source; real unsupported-copy rejection before provider prompt preparation with persisted failed status; automatic link fallback; frozen copy bytes after source mutation/deletion; explicit link behavior; automatic unreadable-copy/link fallback; queued supported-to-unsupported and unsupported-to-supported provider changes. An initial test spy observed the root SQLite media store rather than the transaction-scoped store and was corrected to use a configured shared store; this was a fixture issue, not a source regression.

Testing gaps/limitations: no full harness run, live provider, performance benchmark, or extra process-crash stress test. Materialization can read/capture a small automatic path before learning that its provider will use a link; this follows provider-independent source capture and differs from the former capability-driven read avoidance. Link targets remain externally mutable. No newly observed regression remains in the focused gates.

Only final-review problem 1 is addressed here. The separately reproduced post-commit internal-inference handle hang and publication-poisoned owner queue/content loss (problems 2/3 in the solution discussion) are deliberately not changed in this commit. The branch is not yet merge-ready until those are resolved and reviewed.


## Final-review problem 2 — isolate publication failure from content recording (2026-12-13)

Problem: after a streaming assistant snapshot committed, failure to persist its sent marker rejected ownerRecordWrite. Every later queued observation inherited that rejection, so final response persistence and afterPrompt were skipped despite provider completion. A two-message response could retain only the first in-progress snapshot.

Implemented the approved separation within existing boundaries: shared record-capture helpers return committed records plus publication errors; actual transaction errors still reject. Lifecycle record/promptFailed/afterPrompt propagate publication outcomes while retaining their audit, identity and completion follow-ups. The existing owner write queue remains serialized and healthy after publication-only failure. A per-operation collector reports those errors at runPrompt settlement, outside runTurn's generic execution-failure finalizer, retaining provider result and any separate execution/hook error. Collector entries are removed in finally. Direct/imported owned writes report at their own call boundary without poisoning the queue. Existing marker retry, event order and failed-event suppression are unchanged; no new scheduler or input replay.

Self-review: normal finalization still commits completed content, delivered input evidence, worker-delivery outcome and provider attachment. Attachment acknowledgement occurs even when a separate post-commit hook fails. Metering is not finalized twice merely because publication failed. Actual content-write/hook failures retain prior handling; collected publication failures survive alongside execution and final identity-hook errors. The original /tmp/boub-review-record-poison.ts reproduction now retains both complete messages instead of a lone in-progress first message. Spec and consumer guidance describe the changed failure boundary.

Validation: TypeScript passes. Broader gate passed 264 tests across 14 files with all 35 unchanged characterization snapshots (owner, assistant delivery, admission, consumer reads, worker recovery/process/native delivery, native checkpoint/withdrawal, metering records, steering and turn paths). After adding a final direct-write regression, the focused suite passed all eight tests/64 assertions. New coverage includes native/ACP first-marker and all-marker failures, complete final response history, exactly one metering record, one acknowledged provider mapping across a subsequent turn, collector cleanup, simultaneous execution/publication failure, simultaneous final identity-hook/publication failure, true owned-write fail-stop behavior, and direct-write recovery. git diff --check passes.

Testing gaps/limitations: failures are deterministically injected at marker/lifecycle boundaries over real SQLite and scripted ACP/native providers; no live-provider run, full harness rerun, load benchmark or additional process-crash stress run. The true-write-failure regression injects the lifecycle rejection rather than a real disk-full/SQLite rollback. Existing worker suites exercise normal durable delivery, not every worker-delivery failure combined with a marker error. No newly observed regression remains in these gates. Consumers can still miss suppressed committed events and must use history; this change does not guarantee event observation or resend exhausted publications.

Only final-review problem 2 is resolved here. The separately reproduced internal-inference post-commit handle-settlement hang (problem 3) remains deliberately unresolved and still prevents declaring the full branch ready.
