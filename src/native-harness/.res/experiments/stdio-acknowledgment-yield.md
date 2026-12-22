# Yield before starting work accepted over stdio

The kernel schedules a newly accepted item's pump with `setImmediate`.
Acceptance still commits synchronously. The yield lets the acknowledgment's
promise chain reach the stdio writer before synchronous turn work occupies the
event loop. It does not wait for a blocked stream to drain.

The local baseline was `3f5a2635`, the diagnosis cherry-pick atop
`450edbd3` and `be53e68f`. The supplied SHA `05fca82c` was unavailable.

## Measurements

I ran the same `e2e`, `service-egress`, and `suspension` suites back to
back on the shared host, using Bun 1.4.5, original deadlines, no syscall
tracing, and identical temporary timing hooks. RPC timings cover client send
through completion and include only clients using the stdio test helper's
2 s timeout. The publication timers cover draft schema/index installation
and the subsequent metadata/index transaction, including table disposal
for the second measurement. Both transaction timings include execution and
COMMIT and exclude the final hard link.

| Measurement | Before n | Before median / max (ms) | After n | After median / max (ms) |
| --- | ---: | ---: | ---: | ---: |
| `channel/push` | 48 | 48.9 / 501.6 | 46 | 33.4 / 169.4 |
| `session/create` | 19 | 185.9 / 388.1 | 19 | 204.6 / 1,091.3 |
| Publication schema and read indexes | 19 | 28.3 / 247.7 | 19 | 25.5 / 472.1 |
| Publication metadata and remaining indexes | 19 | 30.8 / 81.6 | 19 | 30.5 / 188.2 |

An initial pair with mixed in-process and stdio RPC timing passed 22/22
on both versions. The stdio-only timing pair passed 22/22 before the
change and 21/22 after. The after run hit a `channel/suspend` RPC timeout
while the test held the call open across other work. It therefore has two
fewer push samples. Both push statistics improved in this pair. Create and
publication maxima varied substantially, although the experiment changes
neither path. This sample does not establish a change in timeout frequency.

The two-channel relocation test asserts that each push acknowledgment
precedes its turn-start event on the wire. The same assertion also passes
on the baseline. The test verifies both channels start while their tools
are blocked, suspend, and resume exactly once after relocation.

With timing hooks removed, harness typecheck passed, as did all 28 tests
in e2e, suspension, channel controls and boundaries, and four selected
native checkpoint tests covering permission response, consumer timeout,
shared channels and reattachment.

## Alternating repeat

Five consecutive baseline/yield pairs ran `service-egress.test.ts` and
`suspension.test.ts` on the same shared host with Bun 1.4.5, unchanged
runtime settings, no syscall tracing, and the same temporary client timing
hook. Only the kernel scheduling change alternated. The hook recorded
successful stdio push and channel-suspend round trips and all stdio RPC
timeouts. The table excludes rejected calls from latency statistics.
Host CPU pressure (60-second average) at suite boundaries ranged from
43% to 60%.

| Pair | Push before median / max (ms) | Push after median / max (ms) | Suspend before (ms) | Suspend after (ms) |
| --- | ---: | ---: | ---: | ---: |
| 1 | 60.6 / 243.9 | 28.9 / 73.5 | 624.3 | 390.0 |
| 2 | 51.1 / 467.4 | 44.6 / 89.7 | 677.6 | 609.8 |
| 3 | 152.0 / 561.8 | 28.4 / 76.4 | 698.4 | 557.2 |
| 4 | 46.9 / 223.6 | 37.4 / 126.2 | 323.9 | 985.3 |
| 5 | 49.0 / 198.5 | 31.8 / 179.3 | 414.7 | 932.0 |
| Pooled median / max | 55.7 / 561.8 | 30.9 / 179.3 | 624.3 / 698.4 | 609.8 / 985.3 |

The paired suites had 145/144 successful pushes and 5/5 successful
`channel/suspend` calls (baseline/yield). Neither measured method timed
out. All 95 baseline tests passed. The yield passed 94 of 95, with one
`session/idle` timeout in HTTPS egress in pair 3. The failing test accounts
for the missing push sample.

Ten additional alternating pairs isolated the stdio channel-controls
case in `suspension.test.ts` with the same timing hooks. All twenty
tests passed and neither version recorded any stdio RPC timeout.
Each version had 60 successful pushes and ten successful suspends.

| Isolated case | Baseline median / max (ms) | Yield median / max (ms) |
| --- | ---: | ---: |
| Push | 60.7 / 339.7 | 25.4 / 89.8 |
| Channel suspend | 552.9 / 780.1 | 800.7 / 1,087.0 |

Suspend was slower with the yield in seven of ten isolated pairs. The
suspend request measures time through checkpoint, including the other
channel's work before the test releases the held tool. The measurements
do not isolate which part of that sequence added latency.

The crash recovery test provides a check independent of timing. It kills
the stdio process synchronously just after the first successful
`beginTurn` commit and inspects the captured pipe. The baseline failed
because the accepted push acknowledgment was missing. With the yield the
acknowledgment was present and the recovery assertions passed.

The experiment improved push latency and demonstrated that a response can
reach the pipe before the first take's crash point. It failed the
integration criterion because suspend latency worsened in the isolated
repeat. No deadline or SQLite durability changes were made.

All three e2e tests and harness typecheck passed after removing the timing hooks.
