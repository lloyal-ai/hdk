# Live stream invariants

This directory holds property-based tests and named scenarios that enforce the live stream's lifecycle invariants: the guarantees documented in `packages/live/src/stream.ts` and `packages/live/src/commands.ts`. The sibling files in `packages/live/test/` cover specific behaviors and regressions. These invariant tests make the structural guarantees machine-checked across arbitrary interleavings.

## Directory layout

- `harness.ts`: `runStream(spec)` composes `../harness`, owns a single stream's lifecycle, and returns a `StreamRun` carrying typed observations (`HarnessMark`, wire events, stream events), harness `facts`, trace events, and store-held digests, plus `expectAllLiveInvariants(run)`.
- `predicates.ts`: pure predicate functions (`L1` through `L8`) that consume a `StreamRun` and return `{ ok, violations }`.
- `predicates.test.ts`: unit tests proving every predicate (`L1` through `L8`) accepts valid runs and catches synthetic violations.
- `stream.prop.test.ts`: `fast-check` property tests over interleaved view and harness actions with a pinned seed.
- `scenarios/*.scenario.test.ts`: concrete named lifecycle walkthroughs asserting explicit event sequences and every invariant.

## Invariant catalog

- `L1` (utterance-ends-once): Every accepted utterance ends at most once (`spoken`, `cancelled`, or `error`), matching its trace ending; duplicate-request refusals are identified structurally rather than by message text.
- `L2` (track-announced-before-samples): Every app track is announced once before its first `audio` or `spoken` event; every view track is on `facts` before any `hearing`, `heard`, `end`, or `spoken` on that track.
- `L3` (unbroken-sample-count-per-participant): Each app track advances contiguously from sample `0` with no gaps or overlaps, and every `spoken` interval matches the track's cursor, starts at its first audio sample (or prior spoken end when uninterrupted), and never overlaps a prior utterance on that track.
- `L4` (nothing-follows-cancelled-or-hushed): A cancelled utterance releases the speech service before `cancelled` is sent and produces no audio afterwards; every pre-hush utterance ends and releases before `hushed` is sent, and no audio follows `hushed` until a new utterance is asked.
- `L5` (record-and-view-say-one-thing): Engine-sent `Said` events (`track`, `end`, `hearing`, `heard`, `spoken`, `hushed`) match the engine-sent `Said` facts on `stream.facts` in exact order and payload.
- `L6` (view-track-end-once-after-listeners): A view track emits `end` at most once, and no `hearing` or `heard` on that track ever follows `end`.
- `L7` (heard-admitted-and-refused-roots): `heard` carries only store-held roots in `attachments` and only missing/corrupted roots in `refused`, deduplicated, disjoint, with empty lists omitted.
- `L8` (closing-order): On close, every started speech utterance releases before channel close, any `closed` event precedes channel close, channel close (when connected) precedes `live:closed`, and `stream:closed` is emitted once inside the `live:stream` trace scope.

## Running

```bash
npx vitest run packages/live/test/invariants/
```
