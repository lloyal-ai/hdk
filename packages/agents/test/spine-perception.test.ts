/**
 * Closed multimodal turn intake on the spine and media-span eviction.
 *
 * The pool owns topology and branch/KV mechanics; it never learns live://, speech, or trigger policy.
 */
import { describe, it, expect, vi } from 'vitest';
import { call, sleep, spawn } from 'effection';
import type { Operation } from 'effection';
import { runPool, STOP } from './invariants/harness';
import type { PoolContext } from '../src/orchestrators';
import type { AgentPolicy } from '../src/AgentPolicy';
import { extractSpineCheckpoint } from '../src/replay';
import { I1_nativeStoreSingleFiber, I42_noLeakedBranches, formatResult } from './invariants/predicates';
import { Tool } from '../src/Tool';
import type { JsonSchema, ToolContext } from '../src/types';
import { asAttachment } from '@lloyal-labs/media';
import type { Attachment } from '@lloyal-labs/media';
import { callsOnce } from './helpers/lifecycle';

const policy: AgentPolicy = {
  onProduced: (_a, parsed) => parsed.toolCalls.length > 0
    ? { type: 'tool_call', tc: parsed.toolCalls[0] }
    : { type: 'idle', reason: 'free_text_stop' },
  hooks: [{ beforeAdmit: () => ({ type: 'drop' }) }],
  shouldExit: () => false,
  onRecovery: () => ({ type: 'skip' }),
};

const image = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3]);

describe('spine closed multimodal intake and media eviction', () => {
  it('appends a closed multimodal turn to the spine and records its media ledger', async () => {
    let moved = 0;
    let beforePosition = 0;
    let spinePosition = 0;
    const orchestrate = function* (ctx: PoolContext): Operation<void> {
      beforePosition = ctx.spine.position;
      moved = (yield* ctx.appendClosedTurnToSpine('frame at 0m1.00s', [{ input: image }])).moved;
      spinePosition = ctx.spine.position;
    };
    const run = await runPool({ scripts: [], policy, orchestrate, taskCount: 0 });
    expect(moved).toBeGreaterThan(0);
    expect(spinePosition - beforePosition).toBe(moved);
    expect(run.ctx.multimodalPrefills).toHaveLength(1);
    expect(run.ctx.multimodalPrefills[0].bitmapCounts).toEqual([1]);
    expect(run.traceEvents.some((e) => e.type === 'spine:closedTurn' && e.cells > 0 && e.positionAfter === spinePosition)).toBe(true);
    expect(run.ctx._branchLedger(run.rootHandle).some((r) => r.kind === 'media')).toBe(true);
  });

  it('defers intake while a live turn child holds the spine, then appends after it settles', async () => {
    const orchestrate = function* (ctx: PoolContext): Operation<void> {
      const agent = yield* ctx.spawn({ content: 'answer the reader', systemPrompt: 'You answer.' });
      yield* ctx.appendClosedTurnToSpine('frame during a turn', [{ input: image }]);
      yield* ctx.waitFor(agent);
    };
    const run = await runPool({
      scripts: [{ tokens: [1, 2, STOP] }],
      policy,
      orchestrate,
      taskCount: 1,
      trace: true,
    });
    const done = run.traceEvents.findIndex((e) => e.type === 'agent:done');
    const turn = run.traceEvents.findIndex((e) => e.type === 'agent:token');
    const intake = run.traceEvents.findIndex((e) => e.type === 'spine:closedTurn');
    expect(turn).toBeGreaterThanOrEqual(0);
    expect(done).toBeGreaterThanOrEqual(0);
    expect(intake).toBeGreaterThan(turn);
    expect(run.ctx.multimodalPrefills).toHaveLength(1);
  });

  it('records queue and prefill durations for deferred closed-turn intake', async () => {
    let now = 1_000;
    const spy = vi.spyOn(performance, 'now').mockImplementation(() => now);
    try {
      let prefillStarted = 0;
      let prefillEnded = 0;
      const orchestrate = function* (ctx: PoolContext): Operation<void> {
        const agent = yield* ctx.spawn({ content: 'answer the reader', systemPrompt: 'You answer.' });
        yield* ctx.appendClosedTurnToSpine('frame during a turn', [{ input: image }]);
        yield* ctx.waitFor(agent);
      };
      const run = await runPool({
        scripts: [{ tokens: [1, 2, STOP] }],
        policy,
        orchestrate,
        taskCount: 1,
        trace: true,
        instrument: (ctx) => {
          const originalCommit = ctx._storeCommit.bind(ctx);
          ctx._storeCommit = async (...args) => {
            if (now === 1_000) now = 1_500;
            return originalCommit(...args);
          };
          const original = ctx._storePrefillMultimodal.bind(ctx);
          ctx._storePrefillMultimodal = async (...args) => {
            prefillStarted = performance.now();
            now = 1_750;
            const result = await original(...args);
            prefillEnded = performance.now();
            return result;
          };
        },
      });
      const closed = run.traceEvents.find((e) => e.type === 'spine:closedTurn') as { queuedMs?: number; prefillMs?: number } | undefined;
      expect(prefillStarted).toBe(1_500);
      expect(prefillEnded).toBe(1_750);
      expect(closed?.queuedMs).toBe(500);
      expect(closed?.prefillMs).toBe(250);
    } finally {
      spy.mockRestore();
    }
  });

  it('appends a clean assistant turn only when the spine is still at the expected revision', async () => {
    let moved = 0;
    let before = 0;
    let after = 0;
    let stale: unknown;
    const orchestrate = function* (ctx: PoolContext): Operation<void> {
      before = ctx.spine.position;
      moved = yield* ctx.appendAssistantTurnToSpine('The light is on.', { expected: { position: ctx.spine.position, revision: ctx.spine.revision } });
      after = ctx.spine.position;
      const expected = { position: ctx.spine.position, revision: ctx.spine.revision };
      yield* ctx.extendSpine('question', 'answer');
      const position = ctx.spine.position;
      try { yield* ctx.appendAssistantTurnToSpine('too late', { expected }); }
      catch (error) { stale = error; }
      expect(ctx.spine.position).toBe(position);
    };
    const run = await runPool({ scripts: [], policy, orchestrate, taskCount: 0 });
    expect(moved).toBeGreaterThan(0);
    expect(after - before).toBe(moved);
    expect(stale).toBeInstanceOf(Error);
    expect((stale as Error).name).toBe('SpineCommitRefused');
    expect(run.traceEvents.some((e) => e.type === 'spine:assistantTurn' && e.content === 'The light is on.')).toBe(true);
    expect(run.traceEvents.some((e) => e.type === 'spine:commitRefused' && e.reason === 'spine_moved')).toBe(true);
  });

  it('does not commit an assistant turn when the caller is cancelled during prefill', async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let started!: () => void;
    const prefillStarted = new Promise<void>((resolve) => { started = resolve; });
    let before = 0;
    let after = 0;
    let armed = false;
    const run = await runPool({
      scripts: [], policy, taskCount: 0,
      instrument: (ctx) => {
        const original = ctx._storePrefill.bind(ctx);
        let held = false;
        ctx._storePrefill = async (handles, tokens) => {
          if (armed && !held) { held = true; started(); await gate; }
          return original(handles, tokens);
        };
      },
      orchestrate: function* (ctx: PoolContext): Operation<void> {
        before = ctx.spine.position;
        armed = true;
        const append = yield* spawn(function* () {
          try { yield* ctx.appendAssistantTurnToSpine('cancelled response'); } catch { /* canceled */ }
        });
        yield* call(() => prefillStarted);
        yield* append.halt();
        release();
        yield* sleep(5);
        after = ctx.spine.position;
      },
    });
    expect(run.error).toBeUndefined();
    expect(after).toBe(before);
    expect(run.traceEvents.some((e) => e.type === 'spine:assistantTurn')).toBe(false);
    expect(formatResult('I42', I42_noLeakedBranches(run))).toBe('I42: ok');
  });

  it('prunes the carrier and leaves the spine untouched when intake prefill fails', async () => {
    let message = '';
    let beforePosition = 0;
    let afterPosition = 0;
    const orchestrate = function* (ctx: PoolContext): Operation<void> {
      beforePosition = ctx.spine.position;
      try { yield* ctx.appendClosedTurnToSpine('failing frame', [{ input: image }]); }
      catch (err) { message = err instanceof Error ? err.message : String(err); }
      afterPosition = ctx.spine.position;
    };
    const run = await runPool({
      scripts: [], policy, orchestrate, taskCount: 0,
      instrument: (ctx) => { ctx.mockMultimodalError = () => ({ message: 'carrier failed', rc: 1 }); },
    });
    expect(message).toMatch(/carrier failed/);
    expect(afterPosition).toBe(beforePosition);
    expect(run.traceEvents.some((e) => e.type === 'spine:commitFailed')).toBe(true);
    expect(formatResult('I42', I42_noLeakedBranches(run))).toBe('I42: ok');
  });

  it.each(['missing', 'empty', 'partial'] as const)('rejects a %s native landed-media result before moving the spine', async defect => {
    let message = '';
    let before = 0;
    let after = 0;
    const entries = defect === 'partial' ? [{ input: image }, { input: image }] : [{ input: image }];
    const orchestrate = function* (ctx: PoolContext): Operation<void> {
      before = ctx.spine.position;
      try { yield* ctx.appendClosedTurnToSpine('bad spans', entries); }
      catch (err) { message = err instanceof Error ? err.message : String(err); }
      after = ctx.spine.position;
    };
    const run = await runPool({
      scripts: [], policy, orchestrate, taskCount: 0,
      instrument: (ctx) => {
        const original = ctx._storePrefillMultimodal.bind(ctx);
        ctx._storePrefillMultimodal = async (...args) => {
          const results = await original(...args);
          return results.map((result) => {
            if (defect === 'missing') {
              const copy: Record<string, unknown> = { ...result };
              delete copy.media;
              return copy as never;
            }
            if (defect === 'empty') return { ...result, media: [] };
            return { ...result, media: result.media.filter((span) => span.input === 0) };
          });
        };
      },
    });
    expect(message).toMatch(/landed media spans/);
    expect(after).toBe(before);
    expect(run.traceEvents.some((e) => e.type === 'spine:commitFailed')).toBe(true);
    expect(run.traceEvents.some((e) => e.type === 'spine:closedTurn')).toBe(false);
  });

  it('decodes a repeated media key once and records one placement for it', async () => {
    let outcome: { admittedKeys: readonly string[]; media: readonly { key: string; spans: readonly unknown[] }[] } | undefined;
    const orchestrate = function* (ctx: PoolContext): Operation<void> {
      outcome = yield* ctx.appendClosedTurnToSpine('same observation twice', [
        { input: image, mediaKey: 'obs-1' },
        { input: image, mediaKey: 'obs-1' },
      ]);
    };
    const run = await runPool({ scripts: [], policy, orchestrate, taskCount: 0 });
    expect(run.ctx.multimodalPrefills[0].bitmapCounts).toEqual([1]);
    expect(outcome?.admittedKeys).toEqual(['obs-1']);
    expect(outcome?.media).toHaveLength(1);
    expect(run.ctx._branchLedger(run.rootHandle).filter((r) => r.kind === 'media')).toHaveLength(1);
  });

  it('appends alreadyLiveContent when every keyed entry is already live', async () => {
    let moved = 0;
    const orchestrate = function* (ctx: PoolContext): Operation<void> {
      yield* ctx.appendClosedTurnToSpine('full note', [{ input: image, mediaKey: 'obs-1' }]);
      moved = (yield* ctx.appendClosedTurnToSpine('full note', [{ input: image, mediaKey: 'obs-1' }], { alreadyLiveContent: 'short note' })).moved;
    };
    const run = await runPool({ scripts: [], policy, orchestrate, taskCount: 0 });
    expect(run.ctx.multimodalPrefills).toHaveLength(1);
    const note = run.traceEvents.find((e) => e.type === 'spine:closedNote') as { userContent?: string } | undefined;
    expect(note?.userContent).toBe('short note');
    expect(moved).toBeGreaterThan(0);
  });

  it('caches a closed-turn plan while unrelated placement revisions change', async () => {
    const orchestrate = function* (ctx: PoolContext): Operation<void> {
      const first = yield* spawn(function* () { yield* ctx.appendClosedTurnToSpine('first', [{ input: image, mediaKey: 'obs-1' }]); });
      const second = yield* spawn(function* () { yield* ctx.appendClosedTurnToSpine('second', [{ input: image, mediaKey: 'obs-2' }]); });
      const third = yield* spawn(function* () { yield* ctx.appendClosedTurnToSpine('third', [{ input: image, mediaKey: 'obs-3' }]); });
      yield* first;
      yield* second;
      yield* third;
    };
    const run = await runPool({ scripts: [], policy, orchestrate, taskCount: 0 });
    const measurements = run.nativeCalls.filter((call) => call.op === 'cellsMultimodal');
    expect(measurements).toHaveLength(3);
    expect(run.ctx.multimodalPrefills).toHaveLength(3);
  });

  it('evicts an exact media span and reports cells freed, leaving the spine intact', async () => {
    let freed = 0;
    let positionBefore = 0;
    let positionAfter = 0;
    const orchestrate = function* (ctx: PoolContext): Operation<void> {
      yield* ctx.appendClosedTurnToSpine('a frame', [{ input: image }]);
      const media = ctx.spine.ledger.find((r) => r.kind === 'media')!;
      positionBefore = ctx.spine.position;
      freed = yield* ctx.evictMedia(media.p0, media.p0 + 1);
      positionAfter = ctx.spine.position;
    };
    const run = await runPool({ scripts: [], policy, orchestrate, taskCount: 0 });
    expect(freed).toBeGreaterThan(0);
    expect(positionAfter).toBe(positionBefore);
    expect(run.traceEvents.some((e) => e.type === 'spine:evict' && e.cells === freed)).toBe(true);
    expect(run.ctx._branchLedger(run.rootHandle).some((r) => r.kind === 'evicted')).toBe(true);
    expect(formatResult('I42', I42_noLeakedBranches(run))).toBe('I42: ok');
  });

  it('evicts media past a live sibling fork made before the media, as a pool wrapper spine does', async () => {
    let freed = 0;
    const orchestrate = function* (ctx: PoolContext): Operation<void> {
      const sibling = ctx.spine.forkSync();
      try {
        yield* ctx.appendClosedTurnToSpine('frame after sibling fork', [{ input: image }]);
        const media = ctx.spine.ledger.find((r) => r.kind === 'media')!;
        freed = yield* ctx.evictMedia(media.p0, media.p0 + 1);
      } finally {
        sibling.pruneSync();
      }
    };
    const run = await runPool({ scripts: [], policy, orchestrate, taskCount: 0 });
    expect(freed).toBeGreaterThan(0);
    expect(formatResult('I42', I42_noLeakedBranches(run))).toBe('I42: ok');
  });

  it('refuses a tail-evicting or invalid span through the native branch contract', async () => {
    let message = '';
    const orchestrate = function* (ctx: PoolContext): Operation<void> {
      yield* ctx.appendClosedTurnToSpine('a frame', [{ input: image }]);
      try { yield* ctx.evictMedia(0, 999_999); }
      catch (err) { message = err instanceof Error ? err.message : String(err); }
    };
    await runPool({ scripts: [], policy, orchestrate, taskCount: 0 });
    expect(message).toMatch(/range reaches the tail of the sequence|owned prefix/);
  });

  it('extractSpineCheckpoint refuses a trace containing closed-turn intake or eviction', () => {
    const events = [
      { traceId: 1, parentTraceId: null, ts: 0, type: 'prompt:format', promptText: 'seed', tokenCount: 1, messages: '[]', role: 'spine' },
      { traceId: 2, parentTraceId: null, ts: 1, type: 'spine:closedTurn', cells: 16, positionAfter: 4 },
    ] as never;
    expect(() => extractSpineCheckpoint(events)).toThrow(/media intake or eviction/);
  });

  it('refuses aggregate oversized queued audio before snapshotting or prefilling', async () => {
    let message = '';
    const orchestrate = function* (ctx: PoolContext): Operation<void> {
      try {
        yield* ctx.appendClosedTurnToSpine('oversized audio', [
          { input: { kind: 'audio', bytes: new Uint8Array(3) } },
          { input: { kind: 'audio', bytes: new Uint8Array(3) } },
        ], {
          audioLimits: { maxBytes: 5, maxSamples: 16_000 },
        });
      } catch (err) { message = err instanceof Error ? err.message : String(err); }
    };
    const run = await runPool({ scripts: [], policy, orchestrate, taskCount: 0 });
    expect(message).toMatch(/aggregate byte limit/);
    expect(run.ctx.multimodalPrefills).toHaveLength(0);
    expect(run.traceEvents.some((e) => e.type === 'spine:closedTurn')).toBe(false);
  });

  it('forwards bounded audio limits so audio inputs reach closed-turn admission', async () => {
    const audio = new Uint8Array([1, 2, 3, 4]);
    let moved = 0;
    const orchestrate = function* (ctx: PoolContext): Operation<void> {
      moved = (yield* ctx.appendClosedTurnToSpine('listen to this', [{ input: { kind: 'audio', bytes: audio } }], {
        audioLimits: { maxBytes: 1024, maxSamples: 16_000 },
      })).moved;
    };
    const run = await runPool({ scripts: [], policy, orchestrate, taskCount: 0 });
    expect(moved).toBeGreaterThan(0);
    expect(run.ctx.multimodalPrefills[0].audioLimits[0]).toEqual({ maxBytes: 1024, maxSamples: 16_000 });
  });

  it('stages closed-turn attachments atomically with the spine commit', async () => {
    const root = asAttachment({ mediaType: 'application/vnd.oci.image.manifest.v1+json', digest: `sha256:${'a'.repeat(64)}`, size: 1 })!;
    let seen: readonly Attachment[] = [];
    class Probe extends Tool<Record<string, never>> {
      readonly name = 'probe';
      readonly description = 'read available attachments';
      readonly parameters: JsonSchema = { type: 'object', properties: {} };
      *execute(_args: Record<string, never>, context?: ToolContext): Operation<unknown> {
        seen = context?.attachments ?? [];
        return { ok: true };
      }
    }
    const probePolicy = callsOnce('idle');
    const run = await runPool({
      scripts: [{ tokens: [STOP] }, { tokens: [1, STOP], toolCall: { name: 'probe', arguments: '{}' } }],
      policy: probePolicy,
      tools: new Map<string, Tool>([['probe', new Probe()]]),
      orchestrate: function* (ctx: PoolContext): Operation<void> {
        yield* ctx.appendClosedTurnToSpine('frame with attachments', [{ input: image, attachments: [root] }]);
        const agent = yield* ctx.spawn({ content: 'probe', systemPrompt: 'probe' });
        yield* ctx.waitFor(agent);
      },
    });
    expect(seen.map((a) => a.digest)).toEqual([root.digest]);
  });

  it('selects old media after earlier queued spine mutations and validates keep', async () => {
    let cleanup: { evicted: readonly { p0: number; p1: number; cells: number }[]; refused: readonly { p0: number; p1: number; reason: string }[] } | undefined;
    let invalid: unknown;
    const orchestrate = function* (ctx: PoolContext): Operation<void> {
      try { yield* ctx.evictOldMedia(-1); } catch (error) { invalid = error; }
      const append = yield* spawn(function* () { yield* ctx.appendClosedTurnToSpine('a frame', [{ input: image }]); });
      const evict = yield* spawn(function* () { cleanup = yield* ctx.evictOldMedia(0); });
      yield* append;
      yield* evict;
    };
    const run = await runPool({ scripts: [], policy, orchestrate, taskCount: 0 });
    expect(invalid).toBeInstanceOf(RangeError);
    expect(cleanup?.evicted.length).toBeGreaterThan(0);
    const closed = run.traceEvents.findIndex((e) => e.type === 'spine:closedTurn');
    const evicted = run.traceEvents.findIndex((e) => e.type === 'spine:evict');
    expect(closed).toBeGreaterThanOrEqual(0);
    expect(evicted).toBeGreaterThan(closed);
    expect(formatResult('I1', I1_nativeStoreSingleFiber(run))).toBe('I1: ok');
    expect(formatResult('I42', I42_noLeakedBranches(run))).toBe('I42: ok');
  });

  it('respects native maxPosition tail clipping for old-media eviction', async () => {
    let cleanup: { evicted: readonly { p0: number; p1: number; cells: number }[]; refused: readonly { p0: number; p1: number; reason: string }[] } | undefined;
    let lastOccupied = -1;
    let maxPositionAfter = -1;
    const orchestrate = function* (ctx: PoolContext): Operation<void> {
      yield* ctx.appendClosedTurnToSpine('tail at the end', [{ input: image }, { input: image }]);
      lastOccupied = ctx.spine.maxPosition;
      cleanup = yield* ctx.evictOldMedia(0);
      maxPositionAfter = ctx.spine.maxPosition;
    };
    const run = await runPool({
      scripts: [], policy, orchestrate, taskCount: 0,
      instrument: (ctx) => {
        const original = ctx.formatChatSync.bind(ctx);
        ctx.formatChatSync = ((msgs: string, opts?: Parameters<typeof ctx.formatChatSync>[1]) => {
          const formatted = original(msgs, opts);
          const marker = '<__media__>';
          const at = formatted.prompt.lastIndexOf(marker);
          return at < 0 ? formatted : { ...formatted, prompt: formatted.prompt.slice(0, at + marker.length) };
        }) as typeof ctx.formatChatSync;
      },
    });
    expect(cleanup).toBeDefined();
    expect(cleanup!.evicted.length).toBeGreaterThan(0);
    expect(cleanup!.evicted.every((e) => e.cells > 0)).toBe(true);
    expect(cleanup!.refused).toEqual([]);
    expect(lastOccupied).toBeGreaterThan(0);
    expect(maxPositionAfter).toBe(lastOccupied);
    expect(cleanup!.evicted.every((e) => e.p1 <= lastOccupied)).toBe(true);
    expect(formatResult('I42', I42_noLeakedBranches(run))).toBe('I42: ok');
  });

  it('does not stage attachments or commit media when a canceled caller was waiting on carrier prefill', async () => {
    const root = asAttachment({ mediaType: 'application/vnd.oci.image.manifest.v1+json', digest: `sha256:${'b'.repeat(64)}`, size: 1 })!;
    const attachments = [root];
    let seen: readonly Attachment[] = [];
    class Probe extends Tool<Record<string, never>> {
      readonly name = 'probe';
      readonly description = 'read available attachments';
      readonly parameters: JsonSchema = { type: 'object', properties: {} };
      *execute(_args: Record<string, never>, context?: ToolContext): Operation<unknown> {
        seen = context?.attachments ?? [];
        return { ok: true };
      }
    }
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let started!: () => void;
    const prefillStarted = new Promise<void>((resolve) => { started = resolve; });
    const run = await runPool({
      scripts: [{ tokens: [STOP] }, { tokens: [1, STOP], toolCall: { name: 'probe', arguments: '{}' } }],
      policy: callsOnce('idle'),
      tools: new Map<string, Tool>([['probe', new Probe()]]),
      instrument: (ctx) => {
        const orig = ctx._storePrefillMultimodal.bind(ctx);
        let held = false;
        ctx._storePrefillMultimodal = async (handles, sep, prompts, inputs, limits) => {
          if (!held) { held = true; started(); await gate; }
          return orig(handles, sep, prompts, inputs, limits);
        };
      },
      orchestrate: function* (ctx: PoolContext): Operation<void> {
        const append = yield* spawn(function* () {
          try { yield* ctx.appendClosedTurnToSpine('frame with attachments', [{ input: image, attachments }]); } catch { /* canceled */ }
        });
        yield* call(() => prefillStarted);
        attachments.length = 0;
        yield* append.halt();
        release();
        yield* sleep(5);
        const agent = yield* ctx.spawn({ content: 'probe', systemPrompt: 'probe' });
        yield* ctx.waitFor(agent);
      },
    });
    expect(run.error).toBeUndefined();
    expect(seen).toEqual([]);
    expect(run.ctx._branchLedger(run.rootHandle).some((r) => r.kind === 'media')).toBe(false);
  });

  it('copies attachment descriptors at enqueue so later mutations cannot change staged metadata', async () => {
    const root = asAttachment({ mediaType: 'application/vnd.oci.image.manifest.v1+json', digest: `sha256:${'d'.repeat(64)}`, size: 1, annotations: { role: 'frame' } })!;
    const originalDigest = root.digest;
    let seen: readonly Attachment[] = [];
    class Probe extends Tool<Record<string, never>> {
      readonly name = 'probe';
      readonly description = 'read available attachments';
      readonly parameters: JsonSchema = { type: 'object', properties: {} };
      *execute(_args: Record<string, never>, context?: ToolContext): Operation<unknown> {
        seen = context?.attachments ?? [];
        return { ok: true };
      }
    }
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let started!: () => void;
    const prefillStarted = new Promise<void>((resolve) => { started = resolve; });
    const run = await runPool({
      scripts: [{ tokens: [STOP] }, { tokens: [1, STOP], toolCall: { name: 'probe', arguments: '{}' } }],
      policy: callsOnce('idle'),
      tools: new Map<string, Tool>([['probe', new Probe()]]),
      instrument: (ctx) => {
        const orig = ctx._storePrefillMultimodal.bind(ctx);
        let held = false;
        ctx._storePrefillMultimodal = async (handles, sep, prompts, inputs, limits) => {
          if (!held) { held = true; started(); await gate; }
          return orig(handles, sep, prompts, inputs, limits);
        };
      },
      orchestrate: function* (ctx: PoolContext): Operation<void> {
        const append = yield* spawn(function* () {
          yield* ctx.appendClosedTurnToSpine('frame with attachments', [{ input: image, attachments: [root] }]);
        });
        yield* call(() => prefillStarted);
        root.digest = `sha256:${'e'.repeat(64)}`;
        root.annotations!.role = 'mutated';
        release();
        yield* append;
        const agent = yield* ctx.spawn({ content: 'probe', systemPrompt: 'probe' });
        yield* ctx.waitFor(agent);
      },
    });
    expect(run.error).toBeUndefined();
    expect(seen.map((a) => a.digest)).toEqual([originalDigest]);
    expect(seen[0]!.annotations).toEqual({ role: 'frame' });
  });

  it('dedupes a live keyed entry into a note-only turn and re-admits after eviction', async () => {
    const orchestrate = function* (ctx: PoolContext): Operation<void> {
      const first = yield* ctx.appendClosedTurnToSpine('keyed frame', [{ input: image, mediaKey: 'visual-1' }]);
      expect(first.moved).toBeGreaterThan(0);
      expect(first.alreadyLive).toBe(false);
      expect(first.admittedKeys).toEqual(['visual-1']);
      const beforeMedia = ctx.spine.ledger.filter((r) => r.kind === 'media').length;
      const duplicate = yield* ctx.appendClosedTurnToSpine('keyed frame', [{ input: image, mediaKey: 'visual-1' }]);
      expect(duplicate.moved).toBeGreaterThan(0);
      expect(duplicate.alreadyLive).toBe(true);
      expect(duplicate.admittedKeys).toEqual([]);
      expect(ctx.spine.ledger.filter((r) => r.kind === 'media')).toHaveLength(beforeMedia);
      const media = ctx.spine.ledger.find((r) => r.kind === 'media')!;
      yield* ctx.evictMedia(media.p0, media.p0 + 1);
      const again = yield* ctx.appendClosedTurnToSpine('keyed frame', [{ input: image, mediaKey: 'visual-1' }]);
      expect(again.moved).toBeGreaterThan(0);
      expect(again.alreadyLive).toBe(false);
      expect(again.admittedKeys).toEqual(['visual-1']);
    };
    const run = await runPool({ scripts: [], policy, orchestrate, taskCount: 0 });
    expect(formatResult('I1', I1_nativeStoreSingleFiber(run))).toBe('I1: ok');
    expect(formatResult('I42', I42_noLeakedBranches(run))).toBe('I42: ok');
  });

  it('admits only fresh entries of a mixed keyed turn and prices note-only turns on the token rail', async () => {
    const orchestrate = function* (ctx: PoolContext): Operation<void> {
      const first = yield* ctx.appendClosedTurnToSpine('first', [{ input: image, mediaKey: 'obs-1' }]);
      expect(first.admittedKeys).toEqual(['obs-1']);
      const before = ctx.spine.ledger.filter((r) => r.kind === 'media').length;
      const mixed = yield* ctx.appendClosedTurnToSpine('mixed', [
        { input: image, mediaKey: 'obs-1' },
        { input: image, mediaKey: 'obs-2' },
      ]);
      expect(mixed.alreadyLive).toBe(false);
      expect(mixed.admittedKeys).toEqual(['obs-2']);
      expect(ctx.spine.ledger.filter((r) => r.kind === 'media')).toHaveLength(before + 1);
      const prefillCount = ctx.spine.position;
      const duplicate = yield* ctx.appendClosedTurnToSpine('duplicate', [{ input: image, mediaKey: 'obs-2' }]);
      expect(duplicate.alreadyLive).toBe(true);
      expect(duplicate.admittedKeys).toEqual([]);
      expect(duplicate.moved).toBeGreaterThan(0);
      expect(ctx.spine.position).toBeGreaterThan(prefillCount);
      expect(ctx.spine.ledger.filter((r) => r.kind === 'media')).toHaveLength(before + 1);
    };
    const run = await runPool({ scripts: [], policy, orchestrate, taskCount: 0 });
    expect(run.ctx.multimodalPrefills).toHaveLength(2);
    expect(run.traceEvents.filter((e) => e.type === 'spine:closedTurn')).toHaveLength(2);
    expect(run.traceEvents.filter((e) => e.type === 'spine:closedNote')).toHaveLength(1);
    expect(run.traceEvents.filter((e) => e.type === 'spine:extend')).toHaveLength(0);
    expect(formatResult('I1', I1_nativeStoreSingleFiber(run))).toBe('I1: ok');
    expect(formatResult('I42', I42_noLeakedBranches(run))).toBe('I42: ok');
  });

  it('tracks each key against its own landed span across partial eviction', async () => {
    const orchestrate = function* (ctx: PoolContext): Operation<void> {
      const first = yield* ctx.appendClosedTurnToSpine('keyed pair', [
        { input: image, mediaKey: 'obs-1' },
        { input: image, mediaKey: 'obs-2' },
      ]);
      expect(first.alreadyLive).toBe(false);
      expect(first.admittedKeys).toEqual(['obs-1', 'obs-2']);
      expect(first.media.map((m) => m.key)).toEqual(['obs-1', 'obs-2']);
      const duplicate = yield* ctx.appendClosedTurnToSpine('keyed pair', [
        { input: image, mediaKey: 'obs-1' },
        { input: image, mediaKey: 'obs-2' },
      ]);
      expect(duplicate.alreadyLive).toBe(true);
      expect(duplicate.admittedKeys).toEqual([]);
      const [firstMedia, secondMedia] = ctx.spine.ledger.filter((r) => r.kind === 'media');
      yield* ctx.evictMedia(firstMedia!.p0, firstMedia!.p0 + 1);
      const again = yield* ctx.appendClosedTurnToSpine('keyed pair', [
        { input: image, mediaKey: 'obs-1' },
        { input: image, mediaKey: 'obs-2' },
      ]);
      expect(again.alreadyLive).toBe(false);
      expect(again.admittedKeys).toEqual(['obs-1']);
      const survivor = yield* ctx.appendClosedTurnToSpine('survivor', [{ input: image, mediaKey: 'obs-2' }]);
      expect(survivor.alreadyLive).toBe(true);
      expect(survivor.admittedKeys).toEqual([]);
      yield* ctx.evictMedia(secondMedia!.p0, secondMedia!.p1);
      const reAdmitted = yield* ctx.appendClosedTurnToSpine('re-admitted', [{ input: image, mediaKey: 'obs-2' }]);
      expect(reAdmitted.alreadyLive).toBe(false);
      expect(reAdmitted.admittedKeys).toEqual(['obs-2']);
    };
    const run = await runPool({ scripts: [], policy, orchestrate, taskCount: 0 });
    expect(run.error).toBeUndefined();
    const closed = run.traceEvents.filter((e) => e.type === 'spine:closedTurn');
    expect(closed[0]?.media?.map((m) => m.key)).toEqual(['obs-1', 'obs-2']);
    expect(formatResult('I1', I1_nativeStoreSingleFiber(run))).toBe('I1: ok');
    expect(formatResult('I42', I42_noLeakedBranches(run))).toBe('I42: ok');
  });

});
