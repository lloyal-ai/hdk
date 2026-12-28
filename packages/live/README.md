# @lloyal-labs/live

**Voice calls with your harness, on models you own: it hears you as you speak and answers out loud as it goes.**

`live` serves live streams for a harness. A view, the app's window on desktop or a page on the web, opens a stream and sends the person's microphone on it. The harness hears what is said while it is being said, transcribed by the models it has bound, and speaks back through its speech model, each piece of sound sent the moment it is made. Every stream travels on a channel of its own beside the harness's commands, so sound never waits behind a command, and the harness holds each stream for as long as it is open.

```bash
npm i @lloyal-labs/live
```

## What becomes possible

- **Listen while it speaks.** The person's track is heard the whole time the harness talks. `hearing` says what is being said as it is said; `heard` says it once it is over.
- **Know when someone has finished.** With a turn detector bound, a pause is weighed by what came before it. A turn the detector is sure has ended is over at once; one it is not sure of waits through a longer quiet, so someone who stops to think is not cut off.
- **Stop when interrupted.** `hush` stops everything a voice was saying or was about to say, and once nothing more of it will be sent, tells the view to drop what it has not yet played. Nothing trails after.
- **Know what the person actually heard.** The view reports how far it has played each of the harness's tracks, so a reply the person talked over is known to the sample.
- **Several voices.** The harness speaks as any participant it names, each on a track of its own. One participant's utterances come in the order they were asked for; two participants can talk at once.
- **Words typed on the call.** What the person types is heard on their track as if they had said it, with whatever they attached that the host admits. A root the host does not admit is named in `refused`, so nothing downstream is handed content it cannot read.
- **One clock.** Every track says when it started on the engine's clock, and everything on it says where it sits in samples, so what was said and what was heard line up.
- **Keep a call.** `retain: 'asked'` keeps a stream whose view asks, `retain: 'always'` keeps every stream. Each track is stored as a WAV in the run's content store when the stream closes, and `live:closed` names the kept tracks.
- **One record.** The stream's messages, utterances, hushes and listening edges are recorded in the session trace under the stream's own scope.

## What a harness needs

The models a call carries, bound in `harness.yml`. Each block's presence turns its part on:

```yaml
model:
  speech:
    id: pocket-tts-2026-10-int8        # the voice it answers with
  transcription:
    id: parakeet-tdt-0.6b-v2-int8      # listens live; its speech detector is paired by itself
  transcription-turn-detection:
    path: <a turn detection bundle>    # optional: when someone has finished, not only paused
```

The speech and live transcription engines run on `sherpa-onnx-node`, and turn detection on `onnxruntime-node`: optional peers of `@lloyal-labs/rig`, installed beside it.

A stream needs a placement that can carry its channel. On desktop the shell hands the engine a port for each stream; on the web the view opens a socket for each. In a terminal there is no channel to carry, and a view asking what is live is told nothing is.

## In the harness

`useLiveCommands` is a command group: it describes, opens and closes streams, and it is served beside the harness's own groups. `join` is what the harness does on each stream. It runs once for every stream that opens, is handed the stream, and ends with it, so whatever it started on a stream goes when the stream does.

```typescript
import { each } from 'effection';
import { useLiveCommands } from '@lloyal-labs/live';

const live = yield* useLiveCommands({
  wire, // the harness's command wire: what describes, opens and closes a stream is answered on it
  *join(stream) {
    // The record is held until it is read: reading it late loses nothing and holds up nothing.
    for (const fact of yield* each(stream.facts)) {
      if (fact.type === 'heard') yield* stream.speak(`You said: ${fact.text}`);
      yield* each.next();
    }
  },
});
```

What is heard is transcribed under the harness's own policy, passed beside `wire`: `bias` reads the words that matter when a track starts, and `transcript` corrects what was heard before it is recorded or said.

## Live perception and change triggers

`useLiveCommands` can carry a stream's observation window through `perception`. Its `triggerPolicy` decides when gated video observations emit a change trigger, using `source`, `minChangedPixels`, `triggerOnTrackStart`, `debounceMs`, and `cooldownMs` controls (the default session policy uses a 2s cooldown). A join handler reads `context.perception` for recent observations, transcripts, the current frame and the observed-through watermark, and `context.triggers` for latest-per-track change triggers. Trigger events are traced as `perception:trigger` and `perception:triggerSuppressed`.

`liveVisualCortex({ pool, observations, keep, note, onEvent })` owns the rolling visual region over the pool spine and starts under the harness's scope: it consumes `context.observations` (latest unread observation per track, coalesced by the stream), admits each with the harness's model-facing note at a safe point (waiting while a live fork holds the spine), evicts old media, and tracks the admitted watermark for turns and triggers. `perception.latestThrough(...)` is the window query for turns and triggers, and `perception.trackEnds` is the stream-owned track-end lifecycle the cortex uses to forget per-track watermarks. `liveVisualAttention.admitObservation` is the lower-level single-observation append.

## In the view

`useListening` from `@lloyal-labs/ui` is the call as a control sees it: one microphone, one stream and one set of captions shared by every control on the page.

```tsx
import { useListening } from '@lloyal-labs/ui';
import workletUrl from '@lloyal-labs/ui/pcm-worklet?url&no-inline';

function CallButton() {
  const call = useListening({ workletUrl });
  const on = call.phase === 'starting' || call.phase === 'listening';
  return (
    <button disabled={!call.available} onClick={() => (on ? call.stop() : call.start())}>
      {on ? 'End call' : 'Call'}
    </button>
  );
}
```

It also gives `captions` (everyone's words, as they are said), `level` and `voiceLevel(track)` for meters, `mute(muted)`, which mutes where the sound is recorded so nothing said while muted is sent, and `write(text, attachments)` for words typed on the call.

## Surface at a glance

```typescript
import { useLiveCommands } from '@lloyal-labs/live';
import type { LiveCommandsOptions, LiveStream, LiveFact, Listener } from '@lloyal-labs/live';
```

- **`useLiveCommands(options)`**: the live command group. Options: `wire`, `join`, `listeners`, `models` (what the view calls each bound model), `retain` (`asked` or `always`), the transcription policy (`bias`, `transcript`), and `ocrDetail` (whether the live consumer reads the 1280px detail frame and supplies its OCR text; only when the harness also has vision is the `ocr` capability advertised and screen capture allowed to use 640px prefill frames).
- **`LiveStream`**: one open stream, as the harness holds it. `address`; `tracks`, each with whose it is, its rate and when it started; `facts`, its record; `speak(text, { participant, voice, pauseAfterMs })`, which answers what was said and where once it is said; `hush(participant)`; `close(reason)`.
- **`LiveFact`**: what goes on the record. A track joining (`track`) and ending (`end`); what is being said (`hearing`) and what was said (`heard`); what the harness said (`spoken`); a voice hushed (`hushed`); how far the view has played a track of the harness's (`played`); what the view reported about its own side (`view`); and a group of video frames on a video track (`frames`).
- **`Listener`**: something else that hears. Each listener a harness passes hears every track the view sends at its rate, from its first sample, beside the transcriber.

Each stream runs in a task of its own, so a run being stopped never reaches it. A stream ends when it is closed, when its view goes away, or with the session; whatever it was speaking is let go and its channel closed before it is said to be closed.

## License

See [LICENSE](./LICENSE) (Functional Source License 1.1, Apache 2.0 Future License) and the [licensing FAQ](./LICENSE-FAQ.md).
