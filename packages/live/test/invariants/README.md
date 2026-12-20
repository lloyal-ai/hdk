# Live stream invariants

This directory holds property-based tests and named scenarios that enforce the live stream's lifecycle invariants: the guarantees documented in `packages/live/src/stream.ts` and `packages/live/src/commands.ts`. The sibling files in `packages/live/test/` cover specific behaviors and regressions. These invariant tests make the structural guarantees machine-checked across arbitrary interleavings.

## Directory layout

- `harness.ts`: `runStream(spec)` composes `../harness`, owns a single stream's lifecycle, and records every harness mark, wire event, stream event, and trace event onto one causal timeline (`entries`), plus `expectAllLiveInvariants(run)`.
- `predicates.ts`: pure predicate functions (`L1` through `L8`) that consume a `StreamRun` and return `{ ok, violations }`.
- `predicates.test.ts`: unit tests proving every predicate (`L1` through `L8`) accepts valid runs and catches synthetic violations.
- `stream.prop.test.ts`: `fast-check` property tests over interleaved view and harness actions with a pinned seed.
- `scenarios/*.scenario.test.ts`: concrete named lifecycle walkthroughs asserting explicit event sequences and every invariant.

## Invariant catalog

- `L1` (utterance-ends-once): Every received `speak` is either `asked` or `refused` in the trace; every `refused` emits a `stream:sent` `error`; every accepted utterance instance (`asked` to `ended`) emits at most one outbound ending (`spoken`, `cancelled`, or `error`) matching its trace `ended` event; sequential `requestId` reuse after completion is allowed.
- `L2` (track-announced-before-samples): Every app track is announced once before its first `audio`, `spoken`, or `hushed` event; every view track is on `facts` before any `hearing`, `heard`, or `end` on that track, and `played`/`hushed` on `facts` follow their app track announcement.
- `L3` (unbroken-sample-count-per-participant): Each app track advances contiguously from sample `0` with no gaps or overlaps, and every `spoken` interval matches the track's cursor, starts at its first audio sample (or reports an empty range when sampleless), and never overlaps a prior utterance on that track.
- `L4` (nothing-follows-cancelled-or-hushed): Speech acquisitions never exceed unfinished queue heads for that text; every utterance releases the speech service before its outbound ending, trace `ended`, or any `hushed` covering it (preserving per-invocation snapshots across overlapping hushes); and no audio is sent without an active started queue head or after the head finished on the wire.
- `L5` (record-and-view-say-one-thing): Engine-sent `Said` events (`track`, `end`, `hearing`, `heard`, `spoken`, `hushed`) on `streamEvents` and `stream.facts` match `stream:sent` in exact order and payload (remaining an exact prefix if close halts delivery mid-turn).
- `L6` (view-track-end-once-after-listeners): Only view tracks emit `end`, at most once, and no `hearing`, `heard`, `stream:reading`, or `stream:weighed` on that track ever follows `end`.
- `L7` (heard-admitted-and-refused-roots): `heard` carries only roots admissible under the run's store and bound capabilities (`admissibleDigests`) in `attachments`, and inadmissible roots (missing, corrupted, or requiring an unbound service such as `vision`) in `refused`, deduplicated, disjoint, with empty lists omitted; every attachment-bearing `write` on an open view track produces a matching `heard` accounting for its roots before the next received command or run end.
- `L8` (closing-order): On close, every started speech utterance releases before channel close, no speech starts after close, any `closed` event precedes channel close, every completed connected stream closes its channel (even on session teardown without `live:closed`), channel close precedes `live:closed`, and `stream:closed` is emitted once inside every completed `live:stream` trace scope.

## Running

```bash
npx vitest run packages/live/test/invariants/
```
