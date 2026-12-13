# User-message admission and durable latest delivery status

Date: 2026-11-28
Status: implemented on feat/durable-message-status (2026-11-30); validation and limitations in 11-30-LOG-user-message-persistence.md
Scope: acp-client Agent-owned conversation persistence

## Model

An accepted conversation.prompt() or promptFrom() call creates one durable user message with a stable input message ID. Messages are inserted in prompt-admission order. That insertion sequence determines history ordering permanently.

Scheduling, delivery, and turn execution operate on that same message. They update its latest delivery status in place; they do not insert another user message or change its sequence. A backend turn ID may be associated later if useful, but is not needed for message identity or ordering and is not required by this change.

ACP and native conversations use the same admission and recording path. Queued messages appear in history before dispatch. Withdrawn or failed admitted messages remain visible with their latest outcome.

## Problems

Native prompts currently go through sendToBackend, bypassing the user-record write in PersistedConversationLifecycle.beforePrompt. Backend-started runTurn has no prompt content, so native user input, participants, and consumerMetadata are missing from consumer history even though the harness stores the input.

MessageStatusTracker currently retains delivery milestones only in memory. Reopening loses the latest known tick. Only the latest value is required; transition history is not required. Assistant messages also need a latest delivery status for delivery to an arbitrary third party, with consumer-supplied acknowledgements.

## Required behavior

- Record one user message for each successfully admitted prompt call, in admission order, for both backends.
- Preserve participant, opaque consumerMetadata, supported input/media and pasted parts, and capture policy.
- Use a stable inputMessageId independent of any backend turn ID.
- Keep message insertion sequence fixed across dispatch, status changes, and optional later turn association.
- Persist deliveryStatus separately from MessageRecord.status, which describes completion/cancellation/failure.
- Update the existing row only; no user-message revisions or copied content for delivery updates.
- Reopened history exposes the latest committed status. Historical rows without it remain unknown.
- Preserve consumerMetadata, including hub_message, without storing library state in it.

## Admission and shared recording

Relevant code:

- src/agent-session.ts: prompt admission, ID minting, acceptedMessages, messageStatus.accept, scheduling, backendTurnHost, and ownerRecordWrite.
- src/agent/persisted-lifecycle.ts: beforePrompt currently resolves input/participants, loads identity, commits user records, publishes records, updates identity, and composes provider input.
- src/agent-conversation-owner.ts: lifecycle contracts and OwnedPromptInput.
- src/conversation-turns/run-turn.ts: ACP preparation and separate legacy/v2 transcript paths.
- src/conversation-turns/backend-turns.ts: native dispatch and steering.

Extract reusable input-resolution and user-record commitment helpers from beforePrompt and expose an admission-recording lifecycle operation. Call it from the common prompt admission path, before selecting ACP/native scheduling. Both prompt() and promptFrom() use it.

Register each input synchronously in the existing message/cancellation machinery before starting asynchronous admission. Attach an admission promise and cancellation state; do not make a message invisible to withdraw, interrupt, queue clearing, or stop while persistence awaits. Reuse existing registration where possible rather than creating a separate scheduler.

Assign inputMessageId synchronously at admission using the existing generated prompt ID. Serialize admission writes per conversation in call order. Asynchronous participant or media resolution must not allow a later prompt to commit first. This ordering guarantee applies to user messages, not to unrelated assistant/activity records interleaved with them.

Admission includes synchronous promptability and argument validation. Factor native supported-input validation so unsupported input can be rejected consistently without duplicating validation rules. Asynchronous resolution or transaction failure rejects the prompt and prevents dispatch; no partial user record may commit. Database commitment is the definitive admission boundary. Post-commit hook failure cannot undo that admission. A failed admission need not create a placeholder record. After an admission failure, later independent inputs must still be able to proceed unless existing persistence-health policy blocks them.

The shared writer retains resolveParts, attachmentParts, persistParts, participant resolution, capture policy, transactional writes, committed-record publication, and audit notification. Respect capture policy: successful admission may intentionally produce no captured message row.

Once the user record commits, scheduling may dispatch it. Every ACP dispatch and native push must await its own admission result. Native steer remains eligible for immediate dispatch into a running turn after admission commits; it must not wait behind completion of that running turn merely to write its user record.

Remove user-record commitment from ACP beforePrompt to avoid duplicates. Preserve provider preparation, identity loading, out-of-band composition, and receipt bookkeeping there. Reuse resolved input where appropriate rather than unnecessarily resolving/storing media again.

Moving user-record publication earlier changes when identity observes user input. Specify the resulting lifecycle explicitly: admission publishes the committed user message and updates identity; dispatch-time preparation loads identity and composes provider context without recording the message again. If the post-commit identity update fails, retain the admitted record, prevent dispatch, persist failed delivery unless already seen, and reject the handle with the identity error. Preserve existing identity recovery policy; a retry is a new input unless an explicit retry API is introduced. Check identity integration tests for this deliberate timing change.

Out-of-band input uses a dispatch-time snapshot, independent of user admission sequence. Select eligible out-of-band messages during provider preparation, compose exactly that snapshot, and retain its delivery watermark. Advance the cursor only after successful completion and only through the messages covered by that snapshot; later appends remain eligible for a later dispatch. Failed dispatch does not acknowledge out-of-band delivery. Replace beforePrompt's reliance on the newly committed user-record sequence with this explicit boundary, including for combined prompts.

Backend-started runTurn continues to write assistant output and metering without inserting input again. Native sendToBackend and steerIntoRunningTurn consume already-admitted messages.

## Identity, record IDs, and operation IDs

inputMessageId is the original prompt ID, scoped to the conversation. It is the key for delivery updates. Every original input has its own ID, including inputs later combined into one ACP turn.

Each admission creates its own record ID, such as <inputMessageId>:user. Combined ACP inputs are therefore no longer first created under a shared turn's <operation>:user[:N] naming scheme. Update affected expectations and document this intentional change. Previously stored records remain readable.

Do not fabricate a native turn operation under an input ID. A record may initially have no operationId. Actual turn association is optional enrichment and outside the required ordering/status implementation. Existing turn and metering operation IDs retain their meanings. Audit consumers that assume every user record has a turn operationId; adapt necessary consumers to inputMessageId rather than relying on an accidental equality of IDs.

## Latest-status persistence contract

Relevant code:

- src/message-status.ts: MessageStatusTracker and transition semantics.
- src/persistence/backend.ts: MessageRecord and ConversationMessagePersistence.
- src/persistence/sqlite-schema.ts: schema version and migrations.
- src/persistence/sqlite-conversation-records.ts: message insertion and hydration.
- src/persistence/sqlite-backend.ts: message reads, updates, and record insertion equality.

Add optional read fields inputMessageId and deliveryStatus to MessageRecord. inputMessageId applies to admitted user messages; assistant messages use their existing stable logicalMessageId. deliveryStatus is role-specific: user messages use MessageStatus; assistant messages use sent, received, or seen. Existing records may have neither field. New captured admitted user messages populate both inputMessageId and deliveryStatus.

Add a required ConversationMessagePersistence operation equivalent to:

    updateDeliveryStatus(conversationId, inputMessageId, status)

Backward compatibility with custom persistence implementations is not required for this interface addition. Update every supported implementation and fixture; no capability flag or silent live-only fallback.

The operation changes only the latest delivery status of the matching user message. It does not append records, alter content, participant, consumerMetadata, record ID, timestamp, or sequence, or mint operations. Return distinguishable updated/unchanged/missing results. A deliberately capture-excluded message is handled as uncaptured by admission registration; it must not be confused with a missing expected row.

Add SQLite input-ID and delivery-status columns and a conversation/input lookup enforcing one captured user message per input. Bump schema version and cover all supported migration paths. Existing rows retain null values without inferred backfill. Update insertion and hydration so normal history APIs expose saved status.

Record insertion idempotency compares immutable message fields while excluding mutable deliveryStatus. Retrying an identical initial insertion returns the existing row with its current status and cannot reset it. Different immutable content still conflicts. Initial insert timestamps/IDs must be stable across retries; do not regenerate them on each attempt.

## Status ordering and durability

Preserve MessageStatusTracker rules:

- Forward order: queued -> received -> taken -> delivered -> seen.
- Failed is allowed before seen; seen remains seen if the turn later fails.
- Withdrawn is allowed only before taken.
- Withdrawn and failed are terminal; duplicate or older observations do nothing.

Share transition logic between tracking and persistence where practical. Durable updates must be atomic against stale/concurrent writes.

A message starts queued. Status transitions can race asynchronous admission, including withdrawal while media resolution or storage awaits. Admission registration must preserve the latest tracker state and then apply subsequent transitions without a sampling/commit gap. If a successfully admitted message was withdrawn while admission awaited, retain the message with withdrawn and prevent dispatch. If resolution or the admission transaction fails, no message record is required. Stop sets cancellation synchronously, prevents late admission completions from dispatching/enqueuing new work, and drains pending admission/status writes. Withdrawal need not abort ongoing media resolution; it prevents dispatch and leaves a withdrawn record if admission commits.

Serialize status writes with appropriate owner persistence ordering, but do not block them behind completion of a running turn. Normal prompt finalization and conversation/Agent close drain scheduled admission and status writes. Handle settlement waits for that message's admission and latest observed status writes, including withdrawal and rejection. Use a message-specific persistence barrier, not a drain of all future conversation writes. After successful settlement, an immediate history read must expose the committed latest status. If persistence fails after provider success, surface a distinct persistence error carrying the successful provider result; if both execution and persistence fail, preserve both errors. Do not report a storage failure as proof the provider did not execute, and document that consumers must not automatically retry such a result. Keep live notifications immediate and use existing persistence-health/error reporting for write failures. Avoid unhandled promise rejections.

An abrupt process kill preserves only committed writes. This change stores the latest known status; it does not make the local queue replayable or automatically reconcile unfinished inputs after restart.

Mutable status writes do not advance transcript append sequence. Connected consumers use existing message_status events; reconnecting consumers refresh history to obtain the last saved value. No new committed-record notification is emitted by pretending a status update is another user message.

## User-message milestone evidence

User-message statuses remain automatically managed by acp-client. Recording a message establishes queued, not backend receipt. Native milestones retain their current evidence: received on harness acceptance, taken on turn claim, and delivered/seen on provider receipts. For ACP, promotion occurs at the supervised provider prompt barrier, after recovery, identity preparation, and dispatch hooks (not merely the scheduled turn_started event). Delivered and seen occur at the same promotion point: whenever ACP is promoted to delivered, immediately promote it to seen too. Do not wait for the first provider output to promote ACP to seen. Preserve ordered events for the skipped forward milestones and update the tests and documentation accordingly.

## Assistant-message delivery

Assistant delivery concerns an arbitrary third party chosen by the consumer: a chat UI, notification destination, another agent, or another application. acp-client does not interpret what that destination considers received or seen.

Use exactly three delivery statuses: sent -> received -> seen. Do not introduce available or another pre-send status. A persisted assistant message that has not been published has no delivery status.

- sent is managed automatically by acp-client when it publishes the assistant message to the consumer. It establishes publication at the acp-client boundary, not proof of forwarding to a third party.
- received is set explicitly by the consumer when its destination has received the message according to its application semantics.
- seen is set explicitly by the consumer when its destination has seen/read/processed the message according to its application semantics.

The committed assistant-message event is the durable acknowledgement boundary, using the Agent committed-record publication path (Agent.publishCommittedRecords/event bus), not raw onChunk/onResponseChunk callbacks. Expose the stable logicalMessageId on that event. Apply this rule to streamed snapshots, final-only responses, standalone appended assistant messages, and recovered assistant-message publication.

After recording the snapshot, persist sent on the latest snapshot immediately before emitting its committed message event. Complete registration before invoking consumer listeners so acknowledgements inside those callbacks are valid. If saving sent fails, do not publish that committed message event; continue publishing independent records whose markers succeed, then surface the persistence failure through existing error handling. Serialize publication batches so asynchronous marker writes cannot reorder committed-record events. Earlier raw streaming callbacks may already have delivered content; their observation is not rolled back. The emitted committed event must expose the effective status after the publication update: sent, or an already advanced received/seen value. Do not publish the stale record object returned before that update with an unset or regressed status; construct or refresh the event payload from the effective update result.

Early streaming chunks can be rendered immediately. Durable acknowledgement eligibility is determined by persisted sent or a later delivery status, not proof that a callback observed an event. The first publication path saves that marker immediately before emission. Before the marker exists, return an explicit not-yet-published outcome rather than buffering acknowledgements. No acknowledgement buffer, delivery queue, or automatic resend is introduced.

Persistence and event emission cannot be atomic. A crash after saving sent but before publication can leave a message marked sent whose event was never observed. In this contract sent records commitment to publication at the acp-client boundary, not guaranteed callback execution or third-party receipt. Only consumer-reported received establishes destination receipt. Consumers must refresh history after reconnect rather than assume every saved sent state had a corresponding observed event.

Expose APIs equivalent to:

    conversation.acknowledgeAssistantMessage(logicalMessageId, "received" | "seen")
    conversation.getAssistantMessageDeliveryStatus(logicalMessageId)

The names may follow existing API conventions. The acknowledgement API persists the change before resolving; the query reads the latest persisted snapshot and distinguishes an unknown message from a captured message with unset status. Scope lookups to the conversation and reject acknowledgement of a user message. History also exposes the saved deliveryStatus.

Use the stable assistant logicalMessageId shared by streaming snapshots and the final record. Store deliveryStatus on the latest persisted snapshot of that logical message. Consumer acknowledgements target the logicalMessageId, never a snapshot record ID, and update the latest snapshot in place. Do not introduce a separate assistant delivery-state table.

When inserting any subsequent snapshot or final record, inherit the current deliveryStatus from the latest stored snapshot. Carry-forward and insertion occur in the same transaction. Acknowledgement lookup and update also occur atomically in a transaction, serialized against snapshot insertion. Thus an acknowledgement either updates the previous snapshot before the new one inherits it, or updates the new latest snapshot after insertion. A new snapshot/final record or repeated sent publication must never reset received/seen. Stored latest status takes precedence over a lower status supplied by an incoming snapshot. Generic record appends must enforce this rule as well as normal recording, finalization, recovery, and retries; they cannot advance received/seen by supplying those values. Only the acknowledgement operation advances received/seen, and the publication operation establishes sent. Immutable content equality still controls duplicate-record conflicts. Enforce these rules in the persistence boundary rather than relying only on callers.

Example: snapshot 1 null; snapshot 2 null; snapshot 3 sent; snapshot 4 sent, then updated to received; snapshot 5 inherits received. Earlier snapshots retain their prior stored values; they are not synchronized retroactively. Ordinary message history and the status query resolve the latest snapshot and therefore return the authoritative latest value. Sequence-bounded historical/raw reads may expose older status values and are not a delivery-transition history.

This requires one latest-status lookup during persisted snapshot insertion, not per token/chunk. Received/seen acknowledgements perform an indexed latest-snapshot lookup and update. Existing history folding reads the status from the selected snapshot without an additional status-table join.

Forward updates and skipped steps are allowed; seen implies received. Repeated and older acknowledgements are no-ops. Reject acknowledgements while the latest persisted snapshot has no delivery status, with the explicit not-yet-published outcome; accept them once persisted sent or a later status exists. Ensure synchronous consumer callbacks that acknowledge during publication see a correctly registered message. A persisted sent state is retained as the publication marker across restart, subject to the documented crash window; no callback-observation proof or replay is promised. Awaiting an acknowledgement guarantees its durable state is queryable.

Assistant delivery is independent of generation completion, cancellation, or failure. A streaming message may already be sent, received, or seen. For this initial design an acknowledgement applies to the logical message, not a particular revision; it does not prove the destination saw all later streamed content or the final response. Do not reset seen as more content arrives. Document this limitation explicitly.

Maintain one consumer-managed delivery state per logical assistant message. Recipient-specific state, per-device receipts, revision-specific receipts, and automatic third-party transport instrumentation are outside this change. The consumer chooses how it aggregates multiple destinations.

The required persistence contract must support both user updates by inputMessageId and assistant updates by logicalMessageId, through separate typed operations or a role-discriminated target. Preserve user transition rules and assistant transition rules independently. Existing assistant logical-message indexes should be reviewed for efficient conversation-scoped latest-snapshot selection. Old records retain unknown status; no backfill is required.

Durable assistant delivery status is supported only when capture retains an assistant message snapshot. Do not create identity-only placeholders or a separate status store when capture excludes the message. Such output may still reach live consumers, but acknowledgement/query cannot persist or retrieve its status. Document this accepted limitation. For a live known capture-excluded message, return an explicit not-tracked result; after restart, an absent record may be indistinguishable from an unknown ID, and the API must not promise otherwise. No content may be recreated merely to enable acknowledgement.

## Compatibility and scope

- Prompt admission is the shared boundary for native and ACP; dispatch-time hooks no longer determine whether a successfully admitted message exists in history.
- Queued, subsequently withdrawn, and dispatch-failed admitted messages remain in history.
- Preserve existing message content and metadata semantics, but deliberately change combined-input record creation and identity-loading timing as described above.
- Update raw-history, worker-recovery, identity, and turn-path consumers where they assume operation-keyed user records.
- No historical native-message backfill or historical-status inference.
- No required durable input-to-turn binding, harness scheduling change, or harness extension for ordering.
- No available/pre-send assistant delivery state, recipient-specific receipts, or revision-specific acknowledgements.
- No automatic resend after restart; queued history is evidence of admission, not a durable dispatch queue.
- Detached legacy/v2 transcript parity is outside this Agent-owned persistence change.

## Validation

- Native and ACP prompts persist exactly one user message with participant and hub_message metadata and return it after reopening.
- Queued prompts appear before dispatch; slow resolution cannot reorder later prompt admissions.
- Native steers persist once and can enter a running turn without waiting for its completion.
- Combined ACP inputs retain individual IDs and order, without creating extra user records during dispatch.
- Shared resolution preserves supported media/pasted parts and capture policies.
- Unsupported native input is consistently rejected; a later valid input still succeeds.
- Admission storage failure prevents dispatch and does not partially commit a message.
- Withdrawal during admission retains a withdrawn record on successful admission and prevents dispatch.
- Rejected beforeDispatch hooks/pushes retain admitted messages with failed status when not already seen.
- Native/ACP latest statuses survive reopening, including received, seen, withdrawn, and failed.
- Duplicate/stale/concurrent status updates do not regress state.
- Initial-record/status races lose no transitions.
- Updating status leaves content, metadata, timestamp, sequence, record ID, and message count unchanged.
- Replaying an initial insertion after status advancement succeeds without resetting status; changed immutable content conflicts.
- Migration preserves old records with unknown delivery status.
- Capture-excluded inputs do not produce content/status placeholders or false missing-row errors.
- Finalization/close drain writes; failures surface through existing persistence-health handling.
- Immediate withdraw, interrupt/clearQueue, and stop during admission find the input; late admission completion never dispatches after stop.
- Post-commit identity failure retains the record with failed delivery and rejects without provider dispatch.
- Out-of-band input arriving while a prompt waits is included at dispatch; later appends and failed turns do not incorrectly advance its cursor.
- Immediate history reads after handle settlement expose committed status; persistence failure preserves the provider outcome and does not imply safe retry.
- ACP delivered immediately promotes to seen at the same point, including before any provider output.
- Assistant sent is automatic at publication, with unset status beforehand; saving alone does not establish sent.
- Consumer received/seen acknowledgements survive reopen and are queryable immediately after acknowledgement resolves.
- Unknown/wrong-role assistant targets are rejected; known unpublished messages remain distinguishable from missing messages.
- Duplicate/backward acknowledgements and later streamed/final snapshots cannot reset assistant status.
- Assistant history/query returns status from the latest snapshot, independently of generation completion and without adding content revisions for status changes.
- Acknowledgements racing snapshot/final insertion retain the advanced status in either transaction order; later snapshots never regress it.
- Duplicate/retried snapshot writes preserve advanced delivery status without immutable-record conflicts.
- Capture-excluded assistant output has no durable delivery status or placeholder; live not-tracked and post-restart missing behavior match the API contract.
- Raw/sequence-bounded reads may retain older snapshot statuses; normal current history/query returns the latest status.
- A synchronous acknowledgement during committed publication works without a registration race.
- Early chunk callbacks do not establish acknowledgement eligibility; acknowledgements before the persisted sent marker return not-yet-published without buffering. A persisted marker remains sufficient after restart, even in the documented pre-emission crash window.
- Committed event payloads expose the effective post-update status rather than an unset/stale pre-update record value.
- Failure to save sent prevents the committed event and surfaces an error, even if raw chunks were already observed.
- Crash injection after saving sent but before emission leaves the documented sent state without claiming received or replaying automatically.
- Generic snapshot appends cannot regress stored status or bypass the acknowledgement API to establish received/seen; immutable-content conflicts remain enforced.
- Streamed, final-only, standalone appended, and recovered assistant publication all use the same committed-event boundary.
- Identity and out-of-band preparation operate correctly after admission-time user recording.

Run TypeScript checks and focused status, owner, identity, steering, native checkpoint/withdrawal, SQLite migration, worker-recovery, and turn-path tests. Review snapshot changes for intentional admission timing/identity differences; status updates must not introduce repeated user-message snapshots.

## Implementation order

1. Add input identity and required latest-status update contract, SQLite migration, equality rules, and direct persistence tests.
2. Extract shared user-input resolution/commit helpers and implement ordered admission recording.
3. Make ACP/native dispatch await admission; remove dispatch-time duplicate user writes and preserve provider preparation.
4. Connect tracker transitions to in-place updates with race-safe registration and lifecycle drains.
5. Add automatic assistant sent publication, consumer acknowledgement/query APIs, and atomic latest-snapshot status updates/carry-forward across assistant snapshots.
6. Update consumers/tests for admission-time records and document user/assistant status meanings, ordering, streaming limitations, and restart semantics.

## Implementation review notes (2026-11-30)

Admission-time records are visible to checkpoint/recovery readers. Recovery tails and checkpoint sources exclude terminal withdrawn/failed input. They retain historical uncertain/null-status input as quoted context without claiming delivery or automatically replaying it. Recovery excludes live queued/received inputs that will be dispatched separately. Checkpoint coverage stops before an undelivered input still owned by the live runtime, preserving its later inclusion; abandoned pre-restart queued records do not permanently block coverage or trigger automatic replay. Legacy records without input identity retain existing interpretation.

Custom backends without a dedicated out-of-band cursor repository use a committed assistant completion watermark, with the legacy operation-keyed fallback retained for old records. When that repository exists, its per-provider-context cursor is authoritative even at zero; a new context must not inherit another context's delivery watermark. This avoids dependence on new user records carrying turn operation IDs.

Assistant sent publication performs an indexed latest-snapshot status lookup in addition to insertion's carry-forward lookup. It only writes when establishing sent and never regresses acknowledgement state. Neither operation occurs per token/chunk. See the implementation log for unmeasured performance limits and the unrelated HTTPS test runtime failure.

Follow-up receipt lifetime: resolved admission caches may be released at handle settlement, but later tracked receipt events still update the durable user row. Captured-id caches do not gate database status writes or completed-turn delivery evidence. Missing rows after failed admission/capture exclusion do not create placeholders. Scoped delivery mutations execute directly under their owning WriteRunner transaction; root methods serialize behind other transactions without nested transaction wrappers.

## Approved publication retry policy (2026-12-13)

When a sent-marker write fails with SQLITE_BUSY/SQLITE_LOCKED (including extended code variants), make one additional attempt after a 25 ms backoff: two attempts total. Successful first attempts and permanent/unknown errors have no backoff. Only the marker for the already committed message is retried; never execute a user prompt or generate assistant content again.

Keep later publications behind this bounded retry to preserve event order. On exhaustion suppress that record's event, continue later records, and surface AssistantPublicationError (inside MessagePersistenceError.persistenceError) with recordId, attempts, and original cause. The time bound is 25 ms backoff plus storage-call time, not a deadline on a hung backend. One active backoff is owned by the existing serialized Agent publication chain; do not introduce another unbounded retry queue or persistent retry state.

Agent shutdown cancels pending backoff, prevents a second attempt, and drains active publication work before closing the event bus/database. Already executing storage calls must finish; they are not forcibly interrupted. Recheck conversation existence/deletion before the retry. No automatic retry on restart, no opportunistic later retry after exhaustion, no automatic received/seen promotion, and no guarantee that a sent marker proves an event was observed.

## Explicit checkpoint uncertainty (2026-12-13)

For new user records carrying inputMessageId, queued/received/taken/null delivery evidence is not confirmation of execution. Checkpoint source serialization and recovery tails annotate these records with executionEvidence=unconfirmed; null status is labelled unknown only in the prompt representation. Include an explicit instruction to preserve uncertainty, not claim execution/completion, and not automatically replay the request. A nearby unrelated assistant response does not establish its outcome. Do not write these annotations or inferred milestones back to canonical history.

Legacy rows without input identity retain their existing interpretation. Delivered/seen inputs retain their existing evidence. Terminal withdrawn/failed records remain excluded, while the existing live-pending boundary/exclusion rules remain intact. This is faithful context construction, not an automatic reconciliation or resend policy.

## Final-review problem 1 — provider-independent admission media (implemented 2026-12-13)

Split the shared media resolver into materializeParts (source normalization/materialization) and pure preparePartsForProvider (delivery selection/validation). resolveParts remains their compatibility composition for direct ACP clients and standalone assistant-message input. PreparedPart retains the captured ResolvedPart plus automatic path-copy fallback intent; explicit copies and refs never silently degrade to text.

Admission persists source content under the existing capture/keep/ref ownership policy and caches prepared input, without needing negotiated provider capabilities. beforePrompt selects provider representation using the eventual negotiated capabilities after readiness. It does not reread copy bytes or store the media again. Canonical source capture can be a copy while actual provider delivery uses an automatic path link. Explicit links and above-threshold automatic links remain links and are not opened for content.

For an automatic path whose metadata is available but whose bytes cannot be read, retain the link alternative and cached read error: an unsupported-copy provider can use the link; a copy-supporting provider receives the original read error rather than silently receiving a link. Explicit-copy source errors still fail materialization. Capability rejection discovered only after ACP negotiation retains the admitted row with failed delivery and does not dispatch the provider prompt. Existing native known-capability and PTY restrictions remain.


## Approved owner-turn publication failure isolation (2026-12-13)

Treat a committed record and its subsequent publication as separate outcomes. Shared observation/message helpers return committed records plus publication errors; transaction failures still reject. Owner lifecycle record/failure/completion hooks propagate publication outcomes without poisoning the existing recording chain. Preserve the current sent-marker gate, bounded retry, ordering, and suppression rules.

For a user-prompt turn, collect publication errors by operation ID until normal turn finalization finishes. Continue later snapshots, final content/worker-delivery commits, metering, provider-attachment acknowledgement, audit notification, identity delivery, and checkpoint follow-ups. Report collected errors as MessagePersistenceError only outside runTurn's execution-failure finalizer, retaining the provider result when available and any separate execution/hook failure. Always discard per-turn collection at settlement. A true content transaction or non-publication hook failure retains existing failure handling; this change does not make those paths recoverable.

Direct/imported writes without an active turn report their publication error at their own call boundary while leaving the content queue usable. Do not regenerate content, replay user inputs, or add a scheduler. A failed snapshot publication remains suppressed; a later successfully marked snapshot of the same logical message may still publish normally. Internal-inference handle settlement is a separate review issue and is not resolved by this owner-turn change.


## Approved internal-inference completion boundary (2026-12-13)

An internal inference completes when its artifact, metering, attempt and chain commit, independently of subsequent committed-record event publication. Read the completed attempt/chain within the existing completion transaction and update both live handles before emitting the completed inference notification. The attempt/run result promises resolve from that durable outcome; consumers must not assume artifact events have already arrived when those promises resolve.

Keep execution/transaction failure handling separate from post-commit publication, metering-barrier cleanup and terminal pruning. Post-commit errors go to the optional manager diagnostic callback and the Agent's existing logger as internal_inference_post_commit_failed, with inference/root IDs, stage, record IDs where applicable and the cause. Diagnostic exceptions cannot change completion. Attempt audit notification even when artifact event publication fails. Do not run strategy error classification, inference retry or repository fail on a completed inference. Existing sent-marker retries, event suppression, status acknowledgements and publication serialization remain authoritative.

Mark committed active executions before notifying observers, stop their heartbeat and release metering restoration barriers without waiting for publication. Shutdown can wait under the existing grace policy but must not fail/retry those committed executions. A post-commit observer fenced by shutdown must not perform terminal pruning after returning. No new schema, scheduler, publication outbox, replay or provider invocation is introduced. Arbitrarily hung custom observers/storage operations have no new deadline; their execution slot can remain occupied until they return or shutdown fences them.


## Completed-provider rejection preserves input delivery (2026-12-13)

When prompt rejection carries MessagePersistenceError with result.status=completed, preserve the input's existing delivery evidence instead of emitting/persisting failed. The prompt still rejects with its original error. The successful afterPrompt transaction already writes delivered, and later receipts may advance it to seen through the existing status path. If completion persistence itself failed, preserve the last actually stored status rather than inferring that delivered committed from the provider result alone. Retain the completed result if outstanding status writes also fail during settlement, alongside the original error. Other rejection/cancellation paths and terminal transition rules are unchanged; no new status write, migration or scheduler is needed.
