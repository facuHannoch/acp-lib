# 0048 · Harness results and background jobs

## Problem

Large command output must remain readable without a host. A command may
outlive its turn, including while channel controls race with launch.

## Options

Send all reads to the host or route by producer. Tie jobs to the turn or
persist channel ownership and reuse external notices for completion.

## Choice

Amend 0021 and 0042. Keep the complete serialized shell view within 16 KiB,
including exit status, head and tail of each stream and omitted counts.
Shell and `read_tool_result` set `keepLatestWhole`. Store full overflow in a
durable expiring file under harness home. Disclose the path with shell access,
which can bypass channel scoping. Offer the reader with shell or a catalog.
Check session, channel and expiry before routing by recorded source. Expiry
returns `result_expired` without changing the outcome. Literal pattern reads
optionally ignore case with `ignore_case` and page by one-based line number instead of byte offset.

Persist identity, owner, turn, call, policies, command and directory before
launch in format 11. Return the ID only after launch. Offer `shell_job` with
shell for status, output and cancellation. Commit terminal outcome and any
output reference before external notice delivery. Retry with the launching
policies and stable `job:<id>` item ID. Never replay a command on recovery.
Mark unfinished jobs uncertain on restart and retain captured output.

Generic lifecycle hooks fence launches and cancel resources on suspension,
deletion, stop and replacement. Suspension stays pending until termination
is confirmed. Resume unblocks pending notices and leaves terminal jobs alone.

## Compatibility

Legacy references without source route to host. Durable results can expire.
New references include source. Older importers reject that field as an
invalid tool outcome (invalid_input), even though the archive version is unchanged.
Assembly binds a session-local HarnessResultStore for streamed writes and
byte-range reads. Only shell-enabled views expose the returned path.
Host byte callbacks and channel notices retain their wire shapes. Existing
sessions need no job records.

## M5 adapter details

Keep machine-local resource records in a format 11 journal keyed by ID.
The owner interprets the values. Allocate a result before launch and record
its identity so a restart can measure the captured file even after a crash.
A resource hold keeps channel suspension in `suspending` until both the turn
and cleanup settle. Existing control deadlines can expire while status still
shows this pending state. Await resource teardown before closing storage on
stop or replacement. Adapters without streaming allocation omit job support.
