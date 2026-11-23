# @lloyal-labs/cactus

The Cactus engine as a child process: resolve the binary, run one transcription, read the JSON it prints, turn how
it ended into a code.

**The engine is not included, and the HDK does not redistribute it.** Cactus Compute publishes prebuilt engines for
each platform; download one yourself and point the resolver at it:

```sh
export LLOYAL_CACTUS_BIN=/path/to/cactus
```

Using the engine means accepting Cactus Compute's terms, which are worth reading before you build on it: the
*released binary* ships an Apache-2.0 LICENSE, while the *source* carries a grant that covers organisations with
under $2M of funding **and** under $2M of annual revenue, and terminates thirty days after either is crossed. That
is a term you cannot pass on to your users, which is why nothing here bundles it. Ask `founders@cactuscompute.com`
before you depend on it commercially — this paragraph is a summary, not legal advice.

## What it gives you

`transcribe` is an [`Operation`](https://frontside.com/effection), so its lifetime is the caller's: the child is a
`resource` that kills on teardown and the keyword file is an `ensure`, which means halting a dictation stops a run
immediately instead of waiting for the deadline. Failures are codes (`no-binary`, `no-model`, `start`, `exit`,
`parse`, `timeout`) and the child's output never appears in an error — it is a transcript.

`@lloyal-labs/rig` binds this as one runtime: `model.transcription.runner: cactus`. The bias this engine applies is
a **decode-time keyword list**, and it is worth knowing what that can and cannot do: it reweights the decoder among
words it can already spell, so it steers a name like `Shavorn`, and it cannot produce a spelling outside the
vocabulary — `lloyal` stays `loyal` at any strength. A dictionary's guarantee is the replacement step after
transcription, never the bias.

## Licence

FSL-1.1-Apache-2.0 — see [LICENSE](./LICENSE) and [LICENSE-FAQ.md](./LICENSE-FAQ.md).
