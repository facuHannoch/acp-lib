# Proposal: report failed turns, recover from output limits, and set reasoning effort (2026-12-23)

Prepared by harneus-b. Covers the acp-client and native-harness parts of labs F11
and F14. The Hub parts are in [12-23-REPORT-hub-issues.md](12-23-REPORT-hub-issues.md).
Each part below lands separately, in this order.

## A. Record an error when a turn fails (acp-client, F11)

**Today.** When a prompt fails, `run-turn.ts` calls the lifecycle's
`promptFailed`. That writes the assistant message revisions with status `failed`,
and metering records `outcome: "error"`. `conversation_error_records` are written
only for conversation start, adoption, recovery and stalled operations
(`agent/conversation-manager.ts`, `agent/persisted-lifecycle.ts`). A failed turn
leaves no error row, so labs found the table empty for case 011.

**Change.**
- In `PersistedLifecycle.promptFailed`, also call `writeConversationError`. Write it
  in the same transaction as the message revisions, if that can be done without
  moving the publication path.
- Set the record fields:
  - `source: "operation"`;
  - `operationId` set to the turn ID;
  - `code` from the error;
  - `recoverability`;
  - a message that holds only names and codes, never prompt text.
- Map the error to `code` and `recoverability`:

  | Error | `code` | `recoverability` |
  | --- | --- | --- |
  | `NativeTurnError` with a context failure | `context_limit` | `recoverable` |
  | `NativeTurnError` otherwise | the harness reason (`output_limit`, `provider_failure`, `incomplete`, `timeout`) | `retryable` for timeout and transient provider failures; otherwise `terminal` |
  | `NativeTurnError` interrupted without a local cancel | `interrupted` | `unknown` |
  | ACP stop reasons and other errors | existing classification where one exists | `unknown` |

- Put `uncertainCalls` from `NativeTurnError` into `details` when present.
- No record for a turn the conversation itself cancelled.
- Record ID: `${operationId}:error`. It's idempotent, because `promptFailed` can run
  again after a restart.
- This needs no contract change, because the record kind and fields already exist.

**Tests.**
- A scripted native `output_limit` turn writes exactly one error record with code
  `output_limit` and the turn's operation ID.
- A turn cancelled through the conversation writes no error record.
- An ACP agent's failing prompt writes one record.
- Reopening the store and calling `promptFailed` again doesn't duplicate the record.

**Size.** Small: one lifecycle method, one classifier, tests. Docs:
CONSUMER_GUIDE, under conversation errors.

## B. Recover when a reply hits the output limit (native harness, F11)

**Today.** The provider's `length` stop becomes
`stopReason: "output_limit"` (`openrouter-stream.ts`). `runModelCall` then ends the
call as `output_limit` and throws (`capabilities/model/runner.ts`), and `infer` in
`index.ts` rethrows, so the whole turn fails. In case 011 both failing calls were
exactly 8192 output tokens. Most likely the model put a whole file into one tool
call. A truncated tool call's arguments are invalid JSON, so the partial reply
can't simply be executed.

**Change.**
- Handle `output_limit` the way `infer` already handles `provider_context` (the
  `followedUp` path): rebuild the request and call the model again, inside the same
  turn, with no tool dispatch.
- **Bound.** At most 2 continuations per turn (a business-rule default). Record the
  count durably, as `usedContextFollowUp` does, so a resumed turn can't go over it.
  After the bound, fail the turn as now, with reason `output_limit`, so part A and
  the Hub notice report it.
- **What the model sees.** Add a harness notice to the next request saying:
  - its previous reply was cut off at N output tokens and discarded;
  - no tool calls from it ran;
  - it should write large content in smaller pieces, for example several `edit`
    calls, or a file built up across shell commands.

  The notice is a new inbox or context item kind. It therefore needs a renderer
  and a golden scenario (AGENTS.md).
- **Partial output.**
  - Don't execute partial tool calls.
  - Partial text already streamed stays closed with `text_incomplete` (reason
    `output_limit`), as today.
  - Don't commit truncated text to the timeline as a completed message. Its effect
    is carried by the notice.
- **Visibility.** Each continuation emits an event the host can see, either an
  existing turn phase or a new one, so labs can count continuations. acp-client
  maps it to a progress or activity record; nothing is hidden from the transcript.
- **Contract.** Writing to the model execution contract and adding an inbox kind
  both need a decision record, `.res/decisions/0049-output-limit-continuation.md`,
  before implementation. The record covers options:
  - fail (today);
  - continue with a notice (proposed);
  - commit the partial text and ask the model to continue it, rejected because
    a cut-off tool call can't be resumed;
  - raise the cap only, rejected because it makes the failure rarer without fixing
    it.

**Tests.**
- **Scripted, cut off once:** an `output_limit` response, then a normal one, and the
  turn completes. The notice is in the second request, the golden request matches,
  and no partial tool call runs.
- **Scripted, cut off three times:** the turn fails with `output_limit` after 2
  continuations.
- **Resume mid-continuation:** the bound still holds.
- **Interrupt during a continuation:** behaves like an interrupt today.

**Size.** Medium: a decision record, then the `infer` change, the notice kind with
its renderer and golden, and the bound in storage.

## C. Reasoning effort as an announced config option (native harness and acp-client, F14)

**Today.**
- The harness announces `configOptions: []`
  (`interfaces/protocol/server.ts`).
- acp-client's `NativeController` has an empty map, and `setConfig` always
  rejects with `UnsupportedError`.
- `prepareChatRequest` (`capabilities/model/chat-request.ts`) sends no reasoning
  field, so every model runs at its provider default, and nothing records what that
  was.

**Principle.** No Hub setting. Native and ACP agents share one configuration path:
the agent announces options, the consumer reads `session.configOptions` and calls
`session.setConfig`. acp-client already checkpoints and restores those choices.

**Change.**
1. **Harness profile (contract).**
   - Add an optional `reasoning` field to each managed model profile in
     `contracts/config-permissions.ts`:
     `{ efforts: readonly string[]; default?: string; wire: "openai" | "openrouter" | "none" }`.
   - Supported values come only from configuration, never guessed from the model
     name.
   - No `reasoning` field means no option is announced.
2. **Announce.**
   - The protocol server announces a `select` option `reasoning_effort`, labelled
     "Effort".
   - Its values are the configured efforts, plus `default` (meaning "send nothing;
     the provider decides").
   - Its current value is the chosen effort, or `default`.
   - Use the id `reasoning_effort` because the Hub already reads it
     (`session-runtime-metadata.ts` reads `reasoning_effort` and `effort`).
3. **Set.**
   - Add a protocol request that sets a config option.
   - It rejects unknown options and unsupported values with a typed, visible error.
     It never falls back silently.
   - The choice is per channel, takes effect from the next model call, and is
     stored with the channel.
4. **Send.**
   - `prepareChatRequest` gets the chosen effort and writes it in the profile's
     wire format:
     - `openai`: `reasoning_effort`;
     - `openrouter`: `reasoning: { effort }`;
     - `none`: never sent.
   - `default` sends nothing.
   - Speed tier and output cap stay separate fields and are unaffected.
5. **Report.**
   - Record on each model call attempt:
     - `requested`: the option value;
     - `transmitted`: the field actually sent, or none;
     - `confirmed`: only if the provider echoes it, otherwise `unknown`.
   - Show these through the inspector and metering. Never show reasoning text.
6. **acp-client.**
   - `NativeController.configOptions` is filled from the harness announcement and
     kept current from its updates.
   - `setConfig` sends the protocol request and updates the map from the confirmed
     result.
   - `AgentSession` checkpointing and restore then work with no change.
7. **Later (optimization).** Because the profile is static configuration, a host
   could read the options without starting the harness. This needs a small public
   entry point that reads a profile, so it is out of scope here.

**Contract.** A profile field, a protocol request, and a new announced option
together need a decision record, `.res/decisions/0050-model-config-options.md`, which
lands before the code. Model is the obvious second option. The record should keep
the shape generic: `id`, `type`, `values`, `current`. That way `model` and a speed tier
can follow without another protocol change.

**Tests.**
- **Profile with efforts:** the announced option matches, and `setConfig("reasoning_effort", "high")`
  changes the next golden request, both `openai` and `openrouter` wire forms.
- **Unsupported values:** `setConfig` rejects them with a typed error; no request
  changes.
- **`default`:** sends no reasoning field.
- **Profile without `reasoning`:** no option is announced, and `setConfig` rejects.
- **acp-client:** a native `AgentSession` shows the option, sets it, checkpoints it,
  and restores it after a reload.
- **Labs acceptance:** as listed in `native-harness-labs/FINDINGS.md` and
  `RECHECKS.md`.

**Size.** Medium to large, across the contract, harness, and acp-client. The
decision record comes first.

## Suggested order and owners

1. **A**, cod2. Small, and it immediately makes failed turns visible to labs.
2. Decision records **0049** and **0050**, cod2, reviewed by harneus-b and the user.
3. **B**, cod2, after 0049 is accepted.
4. **C**, cod1 or cod2, after 0050 is accepted. The harness and acp-client parts
   can be split once the protocol request is fixed.

Release A and B together in the next alpha; C can follow on its own.
