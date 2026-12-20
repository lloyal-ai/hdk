# Lloyal working context

## Shared knowledge

- [Engineering principles](https://linear.app/lloyal/document/engineering-principles-7ce0944c48b3)
- [Architecture and project knowledge](https://linear.app/lloyal/document/architecture-and-project-knowledge-b7c3375f9525)
- [Working agreements](https://linear.app/lloyal/document/working-agreements-6495e1c0504e)
- [liblloyal architecture and existing primitives](https://linear.app/lloyal/document/liblloyal-architecture-and-existing-primitives-b42e4fc089b8)

These documents live in the Linear Lloyal Platform project. Read the relevant document when working in its area; the essential rules below remain available without Linear. Follow the owner's latest instructions and use live repository contents for current implementation, versions, licensing, and release state. Historical plans do not reactivate old tasks.

## Principles

Every change is judged, before it is committed, against [PRINCIPLES.md](PRINCIPLES.md): the programming style and the guiding principle, in the owner's words, with the judgments he has made. Read it before changing code; it is the one statement of them in this repository.

## The commit gate

The judgement above comes from `@lloyal-labs/hickey`, wired in `lefthook.yml`. What it does with a commit, and what the hooks and trailers do, is documented in the installed package (`node_modules/@lloyal-labs/hickey/README.md`); read it there rather than a paraphrase here.

What is this repository's to say:

- **Stage by path**, exactly what belongs in the commit: the judge reads the index, so a broader `git add` makes it review work you were not committing.
- **A refusal names one decision.** Make it, then commit again; or split the commit when the decision is really that the change belongs on its own.
- **Re-audit after a rewrite.** When revising code for a gate refusal or review comment, re-walk the touched state transitions whole rather than patching only the flagged line; second-order bugs hide between the old state and the new guard.
- **Book a deferral.** Work deliberately left out is an issue named in the commit message; an exception nobody can find later is not an answer.

## Native context boundary

- All native-context access from other `packages/*` must go through `packages/sdk`.
- Keep native binding details behind the SDK's public API. Add missing capabilities at that boundary instead of bypassing it in a consumer.
- The Node binding repository is `../lloyal-node`; its sibling submodules are `../lloyal-node/liblloyal` and `../lloyal-node/llama.cpp`. Trace SDK behavior through those implementations when changing the native contract.
- Existing bypasses are migration work, not precedent for new ones.
- Preserve native ownership, admission/accounting, and failure semantics. In-flight native work must settle before its state is pruned or disposed.

## Working agreements

- Read the relevant implementation, tests, instructions, and current diff before changing code. Keep changes targeted and preserve unrelated user work.
- All package and application layers must have clear responsibilities. Keep native details out of UI; compose reusable mechanics in their owning packages.
- Verify the behavior affected by the change. Distinguish source inspection, typechecks, automated tests, real-model runs, and measurements in reports.
- Check state transitions adversarially against the owning source. Before committing stateful code or invariants, inspect every keyed map, counter, and terminal guard for three failure modes and test them explicitly: reuse after release (an ID, track, or slot re-entered after completion), activity after terminal state (events or work starting after close, cancel, hush, end, or prune), and non-standard exits (scope teardown, abort, or error paths that skip normal announcements).
- Integration tests, locally and in CI, must use their intended models: SmolLM2 for text, Qwen3.5-4B with its vision projector for image projection and strict multimodal checks, Qwen3-ASR with its audio projector for audio, and the designated embedding model for embeddings. The point is that every test runs on the model scoped to what it tests: a reasoning test never runs on a model that cannot reason, and CI never substitutes a smaller model. Select each model explicitly. This is not a limit on how many models one process loads; a test that composes several models, as a harness does, loads each one it needs. Never use text-only SmolLM for multimodal tests or weaken grounded image assertions with a mechanics-only substitute.
- For local Node/SDK native runtime tests, set `LLOYAL_LOCAL=1` and verify package resolution reaches the intended local Node checkout. Direct C++ integration runners bypass that loader switch; verify their include paths and linked local engine artifacts instead.
- Preserve approved public wording and design. Explain factual corrections; avoid em dashes in new public copy and unrequested README rewrites.
- Public-facing documentation and comments must not contain internal links. Keep internal planning and progress in Linear; public material should stand on its own for an outside reader.
- Do not push, merge, tag, release, or publish without authorization for the current task. Honor authorization already given without repeated permission requests, and follow applicable repository requirements for commits and PRs.
- Keep changing facts dated and sourced. A merge alone is not proof of a published release.
