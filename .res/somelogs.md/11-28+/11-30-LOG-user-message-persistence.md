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
