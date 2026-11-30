# User-message persistence implementation log

Branch: feat/durable-message-status
Spec: 11-28-SPEC-user-message-persistence.md

## Step 1 — shared ordered admission (2026-11-30)

Implemented stable inputMessageId storage (SQLite schema 23), ordered per-conversation admission, shared media/participant/user recording for ACP and native, cancellation visibility, dispatch barriers, and admission-time identity updates. ACP provider preparation reuses resolved inputs; out-of-band selection uses a dispatch-time watermark. Removed the obsolete operation-keyed out-of-band fallback. No turn binding is fabricated for user input.

Self-review found and fixed a regression where a previous queue drain could unwind after a newly settled handle started another drain, clearing the new operation's protocol attribution. Generation guarding now prevents that. Reviewed failed combined admission settlement as well.

Validation: TypeScript; 122 tests across admission, owner, steering, native withdrawal/checkpoint, and out-of-band suites passed. Additional focused admission/combined-input review run passed. The handoff protocol-attribution test was compared against original source to establish the regression and then passed with the fix.

Intentional behavior changes: queued inputs are recorded before dispatch; invalid queued native media now rejects at admission rather than waiting behind the active turn; combined ACP inputs have individual input-keyed record IDs; user records no longer imply a turn operation ID. Updated affected expectations. No known unintended regression remains in the checked suites.

Testing gaps/limitations: broad characterization snapshots, worker-recovery consumers, and full schema migration coverage are deferred to final integration review. Delivery statuses are still live-only in this intermediate commit; withdrawn admitted records receive durable delivery outcomes in step 2. Local admission is not an automatic restart/resend queue. Native provider payload semantics are unchanged.
