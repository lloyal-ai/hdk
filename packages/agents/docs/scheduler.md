# The agent pool loop

Think of the pool as **one coordinator advancing many agents together**. Every agent has its own branch of the
shared model context and its own progress; the pool decides, once per tick, which work gets the context.

```mermaid
flowchart TD
    O["Observe<br/>prune what can be reclaimed, forge owed heals,<br/>take in fast-forwards and tool completions,<br/>sample pressure and signals"]
    S["Schedule<br/>one pure decision over one value"]
    A["Apply the schedule<br/>halts, drops, finishes, rejections"]
    E["Execute<br/>prefill, dispatch, spawn, sample, one commit"]
    R["Apply the outputs<br/>interpret stops and prefill outcomes,<br/>queue the next work"]
    O --> S --> A --> E --> R --> O
```

One trip around the loop is a **tick**. A tick can advance many agents. Everything the tick needs to know is read
once, at the top, into a `TickState`; everything it decides is one `Schedule`; the rest of the tick enacts that
schedule and books what came back. That order is the whole design: **decide first, then do, then learn.**

## The five phases, and where each lives

| phase              | file            | what happens                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| ------------------ | --------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Observe            | `agent-pool.ts` | `prunePass()` reclaims every branch that can be reclaimed, to a fixpoint. Heals the failure ladder decided are forged now, after the prune pass, as ordinary spawn requests. If the pool is paused, only a cancel can run a tick, and that tick takes nothing in. Otherwise what arrived from outside the loop is taken in: first the work on a fork an orchestrator asked to be kept (`fastForward`), then the fan-out tool completions. If the last tick ran nothing, the loop waits for a wake or the next due retry. Then one `ContextPressure` sample and one snapshot of the signals become the `TickState`. |
| Schedule           | `scheduler.ts`  | `schedule(state, policy)` returns a `Schedule`. It performs no native call. Its steps run in a fixed order: cancels; admission through one FIFO ledger for spawns and items; produce-phase verdicts per agent; retries; the stall-break; close.                                                                                                                                                                                                   |
| Apply the schedule | `apply.ts`      | `applySchedule(S)` enacts what needs no decode: drops with the recovery each drop decided, finishes, rejected spawns and extends.                                                                                                                                                                                                                                                                                                                 |
| Execute            | `execute.ts`    | `run(S)` in a fixed order: halts of cancelled agents' in-flight tools; admitted prefills, token rail and media rail; tool dispatch, inline on this fiber or fan-out on a child task; spawns and extends as one batched prefill; sampling for the decode set; **one batched commit** for every produced token.                                                                                                                                     |
| Apply the outputs  | `apply.ts`      | `applyOutputs(out, S)` reads the `Outputs`: the token rail's outcome, each media entry's outcome, each stopped agent's parsed output, and a fatal decode if one happened. Tool calls become dispatch requests, returns become results, failures climb the ladder.                                                                                                                                                                                 |

`emit.ts` sits beside these: every state change is a `Transition`, and `project()` turns a transition into the
trace and consumer events. The wire is a projection of what happened, never a second source of truth.

## The Schedule

A `Schedule` is a description of work, not work. Its fields, in the code's own words:

| field                        | meaning                                                                                    |
| ---------------------------- | ------------------------------------------------------------------------------------------ |
| `hold`                       | paused: only cancels' halts run; nothing decodes                                           |
| `halts`                      | agents whose in-flight fan-out tool is halted                                              |
| `drops`                      | schedule-time drops, in decision order, each carrying its recovery decision                |
| `finishes`                   | extracting agents whose report hit its token-stop: finish without sampling                 |
| `spawns`, `rejectedSpawns`   | spawn requests admitted by fit, and those refused                                          |
| `extends`, `rejectedExtends` | spine extends admitted against headroom, landing as one pair; and those that can never fit |
| `prefills`                   | admitted items, in admission order                                                         |
| `stall`                      | stall-break outcomes for items that could not be admitted                                  |
| `abandoned`                  | wind-down: parked retries settled as an honest failure                                     |
| `dispatch`                   | tool calls to run this tick                                                                |
| `decode`                     | agents that sample this tick: active now, not dropped, not waiting for a keep              |
| `waits`                      | agents in `decode` that work in stretches their orchestrator keeps: each waits where its policy says one ends |
| `pressure`                   | the post-admission pressure, what produce-phase and dispatch decisions read                |
| `alive`                      | agents that could still need recovery this tick, the divisor of the cohort budget          |
| `remaining`                  | what is still waiting after this tick's admissions                                         |
| `mode`                       | the recovery mode this tick decided under; wind-down forces `cohort`                       |
| `roster`, `close`            | the agents the decisions were made over; and whether the pool closes after this tick       |

Pressure is sampled once. Admission spends against a ledger, and the post-admission value, `pressure`, is derived
by arithmetic, never by reading the store again mid-decision. That is why decisions inside a tick are
order-independent.

## What an agent is over time

```mermaid
flowchart TD
    I["idle<br/>not yet activated, or final"]
    A["active<br/>eligible to sample"]
    W["awaiting_tool<br/>a tool runs, a retry is parked,<br/>or a result waits for admission"]
    D["disposed<br/>branch reclaimed"]
    I -->|"spawn lands"| A
    A -->|"tool call"| W
    W -->|"result prefill lands"| A
    A -->|"returns, or recovery ends"| I
    W -->|"cancelled or abandoned"| I
    I -->|"prune, no children left"| D
    I -->|"the spine is fast-forwarded to its branch"| D
```

`AgentStatus` is exactly `idle | active | awaiting_tool | disposed`. Two things ride beside it and are not statuses:

- `extracting` is a one-way latch: the agent is writing its report under a token budget. An extracting agent
  finishes when its budget is spent or when pressure turns critical, whichever comes first.
- `final` is an operation that resolves the first time the agent is final: `idle` after it lived, or `disposed`.
  Waiting on an agent means `yield* agent.final`. It resolves only once recovery has finished or been declined.

**Finished is not freed.** An idle agent's branch may still supply the prefix its children fork from, or be kept on
purpose for later forks. Logical completion, outstanding native work and physical reclamation are three separate
moments. Two things move the third, and both run at observe: the prune pass frees a branch that is owed a prune, and
`PoolContext.fastForwardSpine` keeps a branch by fast-forwarding the spine to it. An agent still running when the
spine takes its branch returns what its turn had written and is then disposed.

**A speculative agent works on a fork of its own branch.** Spawned with `speculative`, it takes two sequences at
its seat: its branch and one fork of it. Everything the loop writes for it, its suffix included, lands on the fork,
in the same prefill cohort and the same commit as its siblings' writes; its branch is written only by fast-forward.
`PoolContext.keep` fast-forwards the branch to the fork and makes a new fork at once, so the two sequences stay two.
The policy's `shouldWait` is asked about each token the agent samples: when it answers true the token is left
unwritten, the agent is marked waiting and the schedule leaves it out of `decode` until its work is kept. A waiting
agent stays `active`, so every verdict still reaches it, and a wait is not progress to the stall-break. Nobody
waits while writing a recovery report, which is the pool's own turn, or once the orchestrator is done: one rule
says so (`keepsStretches`), and the schedule names the agents it holds for (`waits`). The spine takes what the branch holds: `fastForwardSpine` on a speculative
agent discards its fork first. One function frees an agent's branches, fork first, wherever the pool prunes one.

## Where work waits

Between ticks, work lives in one record, `Pending`: `items` (prefills awaiting admission, tool results among them),
`retries` (parked tool retries with a due time), `dispatches` (tool calls not yet run), `spawns` and `extends`
(requests whose callers are suspended until admission). Two rules hold over it: every entry belongs to an agent
that is still awaiting it, and every prefill a request will cause is counted in its admitted cost before anything
touches the store.

A request that work on a fork be kept, `fastForwardSpine` or `keep`, is not in that record. It asks for no cells, no sequence and no seat, so the
schedule has nothing to admit; it waits beside the tool completions and the loop carries it out at the next observe,
from its checks to the agent's end in one synchronous step. A hold carries both as it carries the pending record: they
stay where they are, on a cancel's tick too, and are taken in when the pool plays. The tick's one pressure sample is taken after it, so the
schedule reads the outcome as a fact: where the spine stands, the sequence that came back, an agent that is over.

## Recovery and the ladder

A drop decides its recovery at the drop. There is no later sweep: an idle agent is final. Recovery is another turn
on the same agent: a recovery prompt is queued, admitted like any item, and generated through the ordinary loop.
`serial` recovery runs one at a time; `cohort` recovery shares a token budget across everyone still alive, and
wind-down forces it.

A prefill that fails climbs the ladder by return code. A whole failure with `rc` 1 is deferred, up to three times.
A partial failure is a real failure: the branch is poisoned and the agent fails settled. Anything else counts toward
the backend tripwire. On the media rail, an invalid image is told back to the agent as text rather than failed. When
a poisoned agent has a replayable lineage, the ladder marks `heal` on it; the next observe forges the replacement as
a spawn, admitted or refused by fit like any other. Nobody waits for a heal.

## Tools

An **inline** tool runs on the coordinator's own operation, which is what a tool that needs the model context
requires. A **fan-out** tool runs in an Effection child task; its completion lands in a mailbox and wakes the loop,
which takes it in at the next observe. Cancelling an agent halts its fan-out task; the halt is the first thing the
executor does. A hold halts nothing: a tool already out runs on, and its completion waits in the mailbox until the
pool plays. Which agents have a tool out is the loop's own record, set at dispatch and cleared where the loop learns
the call is over: when it takes the completion in, or when it halts the task.

## Invariants, and the test that holds each

| invariant                                                                   | held by                                                         |
| --------------------------------------------------------------------------- | --------------------------------------------------------------- |
| a dropped agent gets nothing else from that schedule                        | `agent-cancel-with-queued-work`                                 |
| every fork the pool creates, the pool prunes                                | `spawn-batch-halt.test.ts`, `prune-pass-completes-before-close` |
| every prefill a request will cause is in its admitted cost                  | `heal-admitted-by-fit`, `extend-waits-for-headroom`             |
| queued work belongs to an agent still awaiting it                           | `discarded-agent-not-resurrected`                               |
| every drop decides its recovery at the drop                                 | `agent-cancel-no-sweep-recovery`                                |
| the prune pass is complete when it returns                                  | `prune-pass-reclaims-unpinned-parent`                           |
| the stall-break counts actionable progress only                             | `pressure-exit-via-stall-break`, `scheduler.test.ts`            |
| an extracting agent finishes at its budget or at critical                   | `recovery-never-stops-finishes-at-critical`                     |
| no bare `call()` or `until()` around a decode, no `yield*` inside `finally` | `native-await-invariant.test.ts`, `effection-contract.test.ts`  |
| a cancel halts the tool its agent has out, and nothing stays in flight      | `fanout-cancel-at-dispatch`, `pause`                            |
| a hold enacts a cancel and nothing else: what arrived in it waits for play  | `pause`, `spine-fast-forward`                                   |
| the spine takes a branch with no decode in flight, and never during a hold  | `spine-fast-forward`                                            |
| nothing is done for an agent after the spine has taken its branch           | `spine-fast-forward`                                            |
| an agent's record holds every delta its branch holds                        | `spine-fast-forward`, `heal-replacement-records-its-lineage`    |
| a speculative agent's branch is written only by fast-forward                | `speculative-agent`                                             |
| a step is one commit, whichever branch each agent's token lands on          | `speculative-agent`                                             |
| a speculative agent holds two sequences from its seat to its end            | `speculative-agent`                                             |
| a waiting agent is not stepped, is still decided for, and is not progress   | `speculative-agent`                                             |

The scenarios live in `test/invariants/scenarios`; each runs the real pool over an instrumented mock store and
checks predicates over the trace.

## Changing it

The scheduler decides; apply and execute enact. A new behaviour is a new lane in the `Schedule` or a new rule in
`schedule()`, not a flag threaded through the executor. Write the scenario first, from the lane-by-path matrix of
who can change what between decision and enactment, and make it fail before the change.

The schedule decides which work gets the context. What arrives from outside the loop and asks for none of it, a
tool's completion or a branch the spine is to keep, is taken in at observe instead, before the tick's state is
built, so that its outcome is in the one value the schedule reads.

Two qualifications keep the picture honest: the pending records hold live `Agent` references, and a policy's
callbacks may carry state, so the loop separates deciding from doing without being a pure state machine.

**The model to verify against the code:** one shared execution loop; many agent branches; queued work between
turns; logical completion before optional physical reclamation.
