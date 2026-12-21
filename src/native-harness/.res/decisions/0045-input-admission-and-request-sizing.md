# 0045 · Input admission and request sizing

One 8 KiB bound currently controls admission, intake and required reads. A
one-token-per-byte estimate wastes larger windows. Model-dependent admission
would make durable delivery depend on the current opener. Instead, separate
transport admission from request fitting as specified in
[0003 revision 6](../docs/bounded-context/0003-AMENDMENT-input-and-sizing/SPEC.md).

- Amend 0026 and 0033. After checking retry identity, measure the UTF-8 bytes
  of JSON.stringify on stored text (mixed text joined with newlines). Above
  256 KiB, refuse messages and notices without writes. Return
  `input_too_large`, maxBytes and actualBytes through storage, send and RPC,
  suggesting attachments. File, reminder, routine and timeline limits stay put.
- Amend 0019. Publish taken IDs and positions without content. Reconcile
  marks items omitted when parts would overflow the frame. History supplies
  content. Allow one draining frame plus 1 MiB queued behind it.
- Before recovery, share one raw text allowance across kernel, storage and
  routine checks. At two bytes/token subtract system and largest configured
  policy offer from the input budget. In bytes, intake = remaining tokens
  × 2 / 2 and history maxReadBytes = remaining tokens × 2. Take up to 16 in
  order, always at least one. Direct storage opens default to legacy intake.
  Count only synchronous open tools. Archive wake uses legacy intake until recovery.
  Bound policy evidence separately by the full input budget × 2 bytes/token.
- Read taken inputs whole outside history caps. Retain other required rows
  and complete policy evidence. Keep the latest exchange whole for tools
  with `keepLatestWhole` (including web and MCP). Trim optional history first.
  Never truncate inputs. Report a single oversized input by ID with token
  estimate and available budget. Preserve all prior context failure variants.
- Amend 0037. Estimate text with ceiling division starting at four bytes/token.
  Successful text-only usage sets the next session/model ratio, clamped to
  2–6. Keep image accounting, margin and request byte cap. Scripted models
  accept portable profiles and can simulate provider context rejection.
  Freeze `ModelRequest.bytesPerToken` for adapter preflight and retries.
- Rejection ends the call. Once per turn lower the ratio to at most rejected
  bytes divided by window tokens (floor of two). Only send a smaller rebuild
  as a new call with separate ID, capture and deadline. Otherwise or on repeat
  rejection report provider_context. Transient retries retain frozen requests.

No format migration. Parse v1 and v2 measurements. Older clients may surface
a generic send failure and older config readers may reject scripted budgets.
