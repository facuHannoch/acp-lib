# Measuring the 2 s stdio RPC deadline

I ran `bun test test/service-egress.test.ts test/suspension.test.ts` with
`strace -f -ttt -T -y -e trace=fsync,fdatasync`. In a second traced run I
logged timestamps at client send, server dispatch and reply, and client
completion. The timing hooks were temporary. All tests kept the 2 s RPC deadline.

| Request | Send to dispatch | Dispatch to reply | Reply to client completion | SQLite sync during dispatch |
| --- | ---: | ---: | ---: | ---: |
| Service egress `channel/push` | 504 ms | 928 ms | 560 ms | 80 ms |
| Suspension suite `session/create` | 15 ms | 1,003 ms | 294 ms | 266 ms |
| Suspension suite `channel/suspend` | 1 ms | 1,313 ms | 3 ms | 538 ms |

The instrumented HTTPS service-egress failure was `session/idle`. The client
timer fired 2,276 ms after send. The server began dispatch at 2,323 ms and
replied 1 ms later. The child spent 179 ms in 16 sync calls while that request
waited for dispatch. A suspension test also timed out on `initialize` before
dispatch, before a session database was opened.

SQLite durability contributes to the cost of write-heavy and checkpoint
paths. The observed deadline misses include substantially larger delays
before dispatch, and a slow reply can spend hundreds of milliseconds reaching
the client. Host CPU pressure was elevated during the measurements
(`/proc/pressure/cpu` showed about 63% over 10 seconds). The timestamps
locate the delays but do not distinguish scheduling, Bun event-loop work,
and tracing overhead. The suspend test also holds its RPC open while running
several other operations before releasing the tool so it can checkpoint.

A clean run without tracing or timing hooks passed all 19 tests in 32.58 s.
The two traced runs took 82.95 s and 84.60 s and each had two failures.
This confirms sensitivity to run conditions and limits what the traced
failures establish about the original intermittent failures. No deadline or
SQLite durability setting changed.
