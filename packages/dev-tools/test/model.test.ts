/**
 * The pane model — the node-free fold the react and ink surfaces render.
 * Times are injected, so every behavior is clock-free and deterministic.
 */
import { describe, it, expect } from 'vitest';
import {
  createPaneModel,
  foldEvent as foldWith,
  isLive,
  lanePpl,
  pressurePercent,
  pressureStrip,
  sparkline,
  readConfigPath,
  configRows,
  configCommand,
  liveConfigKeys,
  changing,
  DEFAULT_FRAMING,
  PROVENANCE_RUNGS,
} from '../src/index';
import type { DevEvent, PaneModel, RunFraming } from '../src/index';

/** A harness's own framing, as an application declares it. The pane knows no product's events, so every law
 *  below that speaks of a run is told what opens one, what closes one, and what each phase is called. */
const RESEARCH: RunFraming = {
  phases: { 'preflight:start': 'recon', 'plan:start': 'planner', 'research:start': 'research', 'synthesize:start': 'synth' },
  open: ['preflight:start', 'query', 'plan:start'],
  close: ['complete', 'ui:error', 'ui:composer'],
  instruction: { event: 'query', field: 'query', attachments: 'attachments' },
};
const foldEvent = (m: PaneModel, ev: DevEvent, now: number): void => foldWith(m, ev, now, RESEARCH);

const ready = (_dev: boolean) => ({
  type: 'ready',
  facts: { surface: 'cli', model: { id: 'qwen3.5-4b', sizeBytes: 42 }, abilities: ['corpus'] },
});

describe('the dev gate', () => {
  it('config:loaded.dev is the gate — absent or false means NO pane, ever', () => {
    const m = createPaneModel();
    foldEvent(m, { type: 'config:loaded', config: {}, origin: {} }, 0);
    expect(m.dev).toBe(false);
    foldEvent(m, { type: 'config:loaded', config: {}, origin: {}, dev: true }, 1);
    expect(m.dev).toBe(true);
    // ready.facts is display-only and has no say in the gate.
    foldEvent(m, ready(true), 2);
    expect(m.facts?.surface).toBe('cli');
  });
});

describe('config + provenance', () => {
  it('config:loaded seeds config/origin; config:updated moves them TOGETHER with savedTo', () => {
    const m = createPaneModel();
    foldEvent(m, {
      type: 'config:loaded',
      config: { defaults: { effort: 'high' }, model: { llm: { context: 32768 } } },
      origin: { 'model.llm.context': 'yml', 'sources.outputDir': 'default' },
    }, 0);
    expect(readConfigPath(m.config, 'defaults.effort')).toBe('high');
    expect(readConfigPath(m.config, 'model.llm.context')).toBe(32768);
    expect(m.origin?.['model.llm.context']).toBe('yml');
    expect(m.lastSavedTo).toBeUndefined(); // no save yet — footer renders nothing

    foldEvent(m, {
      type: 'config:updated',
      config: { defaults: { effort: 'low' }, model: { llm: { context: 32768 } } },
      origin: { 'model.llm.context': 'yml', 'sources.outputDir': 'file' },
      savedTo: '/proj/harness.json',
    }, 1);
    expect(readConfigPath(m.config, 'defaults.effort')).toBe('low');
    expect(m.lastSavedTo).toBe('/proj/harness.json');
  });

  it('a served save reports savedTo null — the honest "this session only"', () => {
    const m = createPaneModel();
    foldEvent(m, { type: 'config:updated', config: {}, origin: {}, savedTo: null }, 0);
    expect(m.lastSavedTo).toBeNull();
  });

  it('the vocabulary is exactly the six real rungs', () => {
    expect(PROVENANCE_RUNGS.map((r) => r.rung)).toEqual([
      'cli', 'env', 'file', 'yml', 'session', 'default',
    ]);
  });
});

describe('an undeclared harness', () => {
  it('the default framing names no events: nothing opens a run, no lane wears a phase, no instruction is read', () => {
    expect(DEFAULT_FRAMING).toEqual({ phases: {}, open: [], close: [] });
    const m = createPaneModel();
    foldWith(m, { type: 'query', query: 'q' }, 0);
    foldWith(m, { type: 'plan:start' }, 1);
    foldWith(m, { type: 'agent:spawn', agentId: 2, parentAgentId: 1 }, 2);
    expect(m.runOpen).toBe(false);
    expect(m.spine).toBeNull();
    expect(m.lanes.get(2)!.role).toBeNull();
  });
});

describe('settings rows, derived from the application\'s config table', () => {
  const table = {
    'defaults.effort': { oneOf: ['low', 'high'], default: 'high' },
    'sources.outputDir': { path: true as const, default: 'reports' },
    'model.vision.id': { oneOf: ['none', 'qwen-vl'], applies: 'reload' as const },
    'model.llm.kvCache': { oneOf: ['f16', 'q8_0'], applies: 'boot' as const },
    verbose: { oneOf: ['on', 'off'] },
  };
  it('every key is a row, at the tier it declares; a key that says nothing applies to the session', () => {
    expect(configRows(table).map((r) => [r.key, r.applies])).toEqual([
      ['defaults.effort', 'session'], ['sources.outputDir', 'session'], ['model.vision.id', 'reload'], ['model.llm.kvCache', 'boot'], ['verbose', 'session'],
    ]);
  });
  it('a row offers a choice only where one can be made: it lists its values and it is not fixed at boot — at whatever depth the key sits', () => {
    const offered = Object.fromEntries(configRows(table).map((r) => [r.key, r.values]));
    expect(offered).toEqual({
      'defaults.effort': ['low', 'high'], 'sources.outputDir': null, 'model.vision.id': ['none', 'qwen-vl'], 'model.llm.kvCache': null, verbose: ['on', 'off'],
    });
  });
  it('a row carries what its key said of itself, and how to change it is said from the declaration alone', () => {
    const rows = configRows({
      'defaults.effort': { yml: 'defaults.effort', oneOf: ['low', 'high'], describe: 'How hard a run tries.' },
      'model.llm.gpu': { yml: 'model.llm.gpu', env: 'LLOYAL_GPU', oneOf: ['default', 'cuda'], applies: 'boot' as const },
      'model.llm.path': { applies: 'reload' as const },
    });
    expect(rows.map((r) => [r.describe, r.yml, r.env])).toEqual([
      ['How hard a run tries.', 'defaults.effort', undefined], [undefined, 'model.llm.gpu', 'LLOYAL_GPU'], [undefined, undefined, undefined],
    ]);
    expect(changing(rows[0])).toBe('Change it here: it applies to the next run and is remembered locally. The committed default is harness.yml → defaults.effort.');
    expect(changing(rows[1])).toBe('Fixed for this run. Set harness.yml → model.llm.gpu (or LLOYAL_GPU), then restart.');
    expect(changing(rows[2])).toBe('Saved now; the next start loads it.');
  });
  it('a choice is sent as rig\'s own command for its tier, with a real patch at the key\'s own depth', () => {
    const [effort, , vision, kv, verbose] = configRows(table);
    expect(configCommand(effort, 'low')).toEqual({ type: 'set_config', patch: { defaults: { effort: 'low' } } });
    expect(configCommand(vision, 'qwen-vl')).toEqual({ type: 'reload_runtime', patch: { model: { vision: { id: 'qwen-vl' } } } });
    expect(configCommand(verbose, 'on')).toEqual({ type: 'set_config', patch: { verbose: 'on' } });
    expect(configCommand(kv, 'q8_0')).toBeNull();
    expect(configCommand(effort, 'not-a-value')).toBeNull();
  });
});

describe('settings rows of a harness that handed the pane no table', () => {
  it('every path the live config carries is a row — a top-level scalar, a family leaf, a key of a block; rig\'s own keys are not', () => {
    const config = { version: 2, maxRows: 10, model: { llm: { id: 'qwen', gpu: 'default' }, vision: {} }, tags: ['a'], abilities: { corpus: { corpusPath: 'x' } } };
    expect(liveConfigKeys(config)).toEqual(['maxRows', 'model.llm.id', 'model.llm.gpu', 'tags']);
    expect(liveConfigKeys(null)).toEqual([]);
  });
});

describe('agent lanes', () => {
  it('spawn→produce→done is a span; tokenCount is CUMULATIVE (latest, never summed)', () => {
    const m = createPaneModel();
    foldEvent(m, { type: 'agent:spawn', agentId: 3, parentAgentId: 1 }, 100);
    foldEvent(m, { type: 'agent:produce', agentId: 3, text: 'a', tokenCount: 1 }, 110);
    foldEvent(m, { type: 'agent:produce', agentId: 3, text: 'b', tokenCount: 2 }, 120);
    foldEvent(m, { type: 'agent:done', agentId: 3 }, 200);
    const lane = m.lanes.get(3)!;
    expect(lane.parentAgentId).toBe(1);
    expect(lane.tokenCount).toBe(2);
    expect(lane.spawnedAt).toBe(100);
    expect(lane.doneAt).toBe(200);
    expect(lane.outcome).toBe('done');
  });

  it('recovered upgrades a done lane; failed carries the reason and closes an open span', () => {
    const m = createPaneModel();
    foldEvent(m, { type: 'agent:spawn', agentId: 3, parentAgentId: 1 }, 0);
    foldEvent(m, { type: 'agent:done', agentId: 3 }, 10);
    foldEvent(m, { type: 'agent:recovered', agentId: 3, result: 'r' }, 20);
    expect(m.lanes.get(3)!.outcome).toBe('recovered');

    foldEvent(m, { type: 'agent:spawn', agentId: 5, parentAgentId: 1 }, 30);
    foldEvent(m, { type: 'agent:failed', agentId: 5, reason: 'user_cancel' }, 40);
    const failed = m.lanes.get(5)!;
    expect(failed.outcome).toBe('failed');
    expect(failed.failReason).toBe('user_cancel');
    expect(failed.doneAt).toBe(40);
  });
});

describe('retrievals (Sources)', () => {
  it('a call/result pair settles the OLDEST unsettled call for that agent+tool', () => {
    const m = createPaneModel();
    foldEvent(m, { type: 'agent:spawn', agentId: 3, parentAgentId: 1 }, 0);
    foldEvent(m, { type: 'agent:tool_call', agentId: 3, tool: 'search', args: '{"query":"q"}' }, 10);
    expect(m.lanes.get(3)!.inflightTool).toBe('search');
    foldEvent(m, {
      type: 'agent:tool_result', agentId: 3, tool: 'search',
      result: '{"content":"…"}', contextAvailablePercent: 69,
    }, 500);
    const r = m.retrievals[0];
    expect(r.settledAt).toBe(500);
    expect(r.contextAvailablePercent).toBe(69);
    expect(m.lanes.get(3)!.inflightTool).toBeNull();
  });
});

describe('run phases + the planner truth', () => {
  it('phase markers tag spawns with roles; the plan event outranks recovery_skipped', () => {
    const m = createPaneModel();
    foldEvent(m, { type: 'plan:start', query: 'q', mode: 'flat' }, 0);
    foldEvent(m, { type: 'query', query: 'q', warm: false }, 1);
    foldEvent(m, { type: 'agent:spawn', agentId: 2, parentAgentId: 1 }, 2);
    expect(m.lanes.get(2)!.role).toBe('planner');
    foldEvent(m, { type: 'agent:done', agentId: 2 }, 10);
    foldEvent(m, { type: 'plan', tasks: [] }, 11);
    foldEvent(m, { type: 'agent:failed', agentId: 2, reason: 'recovery_skipped' }, 12);
    const planner = m.lanes.get(2)!;
    // The plan ARRIVED — the pool's nothing-to-salvage mechanics must not
    // paint the planner as a run failure. The raw reason stays for detail.
    expect(planner.outcome).toBe('done');
    expect(planner.failReason).toBe('recovery_skipped');

    foldEvent(m, { type: 'research:start', agentCount: 2, mode: 'flat' }, 20);
    foldEvent(m, { type: 'agent:spawn', agentId: 3, parentAgentId: 1 }, 21);
    expect(m.lanes.get(3)!.role).toBe('research');
    foldEvent(m, { type: 'synthesize:start' }, 30);
    foldEvent(m, { type: 'agent:spawn', agentId: 9, parentAgentId: 1 }, 31);
    expect(m.lanes.get(9)!.role).toBe('synth');
  });

  it('a new run resets the run-scoped state and anchors the axis', () => {
    const m = createPaneModel();
    foldEvent(m, { type: 'agent:spawn', agentId: 2, parentAgentId: 1 }, 5);
    foldEvent(m, { type: 'agent:tick', cellsUsed: 1, nCtx: 10 }, 6);
    foldEvent(m, { type: 'query', query: 'next', warm: false }, 100);
    expect(m.lanes.size).toBe(0);
    expect(m.pressure.length).toBe(0);
    expect(m.runStartAt).toBe(100);
    // WIRE order: query then plan:start, back-to-back — must not double-reset.
    foldEvent(m, { type: 'agent:spawn', agentId: 4, parentAgentId: 1 }, 101);
    foldEvent(m, { type: 'plan:start', query: 'next', mode: 'flat' }, 101);
    expect(m.lanes.size).toBe(1);
  });
});

describe('pressure', () => {
  it('percent reads the latest tick; the strip downsamples against TIME, not index', () => {
    const m = createPaneModel();
    // Dense early ticks, sparse late ones — index-based bucketing would put
    // half the buckets in the first second; time-based puts them across the span.
    for (let i = 0; i < 100; i++) foldEvent(m, { type: 'agent:tick', cellsUsed: 100 + i, nCtx: 1000 }, i * 10);
    foldEvent(m, { type: 'agent:tick', cellsUsed: 900, nCtx: 1000 }, 100_000);
    expect(pressurePercent(m)).toBe(90);
    const strip = pressureStrip(m, 10);
    expect(strip.length).toBeLessThanOrEqual(10);
    // The dense first second collapses into ONE leading bucket.
    expect(strip[0].at).toBeLessThan(1000);
    expect(strip[strip.length - 1].pct).toBeCloseTo(90, 0);
    const spark = sparkline(m, 10);
    expect(spark.length).toBe(strip.length);
  });

  it('a stale tool_result cannot blank a newer in-flight marker; buckets<=0 is empty', () => {
    const m = createPaneModel();
    foldEvent(m, { type: 'agent:spawn', agentId: 3, parentAgentId: 1 }, 0);
    foldEvent(m, { type: 'agent:tool_call', agentId: 3, tool: 'search', args: '' }, 1);
    foldEvent(m, { type: 'agent:tool_call', agentId: 3, tool: 'fetch_page', args: '' }, 2);
    // A late result for the EARLIER tool settles its retrieval but must not
    // clear the newer in-flight marker.
    foldEvent(m, { type: 'agent:tool_result', agentId: 3, tool: 'search', result: '{}' }, 3);
    expect(m.lanes.get(3)!.inflightTool).toBe('fetch_page');
    foldEvent(m, { type: 'agent:tick', cellsUsed: 1, nCtx: 10 }, 4);
    expect(pressureStrip(m, 0)).toEqual([]);
    expect(pressureStrip(m, -3)).toEqual([]);
  });

  it('caps hold: the series and retrieval list never grow without bound', () => {
    const m = createPaneModel();
    for (let i = 0; i < 25_000; i++) foldEvent(m, { type: 'agent:tick', cellsUsed: i, nCtx: 0 }, i);
    expect(m.pressure.length).toBeLessThanOrEqual(20_000);
    foldEvent(m, { type: 'agent:spawn', agentId: 1, parentAgentId: 0 }, 0);
    for (let i = 0; i < 600; i++) foldEvent(m, { type: 'agent:tool_call', agentId: 1, tool: 't', args: '' }, i);
    expect(m.retrievals.length).toBeLessThanOrEqual(500);
  });
});

// ── the tee vocabulary: interventions, retrieval metadata, plan, clarify ──

function freshRun() {
  const m = createPaneModel();
  foldEvent(m, { type: 'config:loaded', dev: true, config: {}, origin: {} }, 0);
  foldEvent(m, { type: 'plan:start' }, 1000);
  foldEvent(m, { type: 'agent:spawn', agentId: 2, parentAgentId: 1 }, 1100);
  return m;
}

describe('interventions (agent:trace mirrors)', () => {
  it('a guard nudge folds as kind guard, a plain nudge as nudge, authReject as auth', () => {
    const m = freshRun();
    foldEvent(m, { type: 'agent:trace', agentId: 2, event: {
      type: 'pool:agentNudge', traceId: 1, parentTraceId: null, ts: 1,
      reason: 'nudge', message: 'already searched', tool: 'web_search', args: '"q"', guard: 'query_dedup',
    } }, 2000);
    foldEvent(m, { type: 'agent:trace', agentId: 2, event: {
      type: 'pool:agentNudge', traceId: 2, parentTraceId: null, ts: 2,
      reason: 'nudge', message: 'report now within 220 words',
    } }, 2100);
    foldEvent(m, { type: 'agent:trace', agentId: 2, event: {
      type: 'tool:authReject', traceId: 3, parentTraceId: null, ts: 3, attemptedTool: 'write_file',
    } }, 2200);
    expect(m.interventions.map((i) => i.kind)).toEqual(['guard', 'nudge', 'auth']);
    expect(m.interventions[0]).toMatchObject({ guard: 'query_dedup', tool: 'web_search' });
    expect(m.interventions[2].tool).toBe('write_file');
  });

  it('pool:agentDrop and branch:prune land on the lane', () => {
    const m = freshRun();
    foldEvent(m, { type: 'agent:trace', agentId: 2, event: {
      type: 'pool:agentDrop', traceId: 1, parentTraceId: null, ts: 1, reason: 'pressure_critical',
    } }, 2000);
    foldEvent(m, { type: 'agent:trace', agentId: 2, event: {
      type: 'branch:prune', traceId: 2, parentTraceId: null, ts: 2, branchHandle: 2, position: 900,
    } }, 2100);
    const lane = m.lanes.get(2)!;
    expect(lane.dropReason).toBe('pressure_critical');
    expect(lane.prunedAt).toBe(2100);
  });
});

describe('retrieval metadata (the admission funnel, live)', () => {
  it('tool:dispatch keys the call; rerank:end + exploit attach by callId', () => {
    const m = freshRun();
    foldEvent(m, { type: 'agent:tool_call', agentId: 2, tool: 'fetch_page', args: '{"url":"u","query":"q"}' }, 2000);
    foldEvent(m, { type: 'agent:trace', agentId: 2, event: {
      type: 'tool:dispatch', traceId: 1, parentTraceId: null, ts: 1,
      agentId: 2, tool: 'fetch_page', toolIndex: 0, toolkitSize: 1,
      args: {}, callId: 'call_7', explore: false, percentAvailable: 38,
    } }, 2001);
    foldEvent(m, { type: 'agent:trace', agentId: 2, callId: 'call_7', event: {
      type: 'entailment:content:exploit', traceId: 2, parentTraceId: 1, ts: 2,
      tool: 'fetch_page', pressure: { percentAvailable: 38 },
      chunks: [{ heading: 'A', toolQueryScore: 0.6, combinedScore: 0.9 }],
    } }, 2002);
    foldEvent(m, { type: 'agent:trace', agentId: 2, callId: 'call_7', event: {
      type: 'rerank:end', traceId: 3, parentTraceId: 1, ts: 3,
      topResults: [{ file: 'u', heading: 'A', score: 0.9, textPreview: 'p' }],
      selectedPassageCount: 1, totalChars: 100, durationMs: 5,
      topK: 5, tokenBudget: 2048, admittedTokens: 700, totalScored: 12,
    } }, 2003);
    foldEvent(m, { type: 'agent:tool_result', agentId: 2, tool: 'fetch_page', result: '{"content":"…"}' }, 2004);

    const r = m.retrievals[0];
    expect(r.callId).toBe('call_7');
    expect(r.explore).toBe(false);
    expect(r.admission).toMatchObject({ topK: 5, tokenBudget: 2048, admittedTokens: 700, totalScored: 12 });
    expect(r.exploitChunks).toEqual([{ heading: 'A', toolQueryScore: 0.6, combinedScore: 0.9 }]);
    expect(r.settledAt).toBe(2004);
  });
});

describe('plan structure + clarify continuation', () => {
  it('a research plan captures ordered task descriptions', () => {
    const m = freshRun();
    foldEvent(m, { type: 'plan', intent: 'research', tasks: [{ description: 'T1' }, { description: 'T2' }], clarifyQuestions: [] }, 3000);
    expect(m.plan).toEqual({ intent: 'research', tasks: ['T1', 'T2'] });
    expect(m.lanes.get(2)!.outcome).toBe('done');
  });

  it('a clarify plan parks the planner on the user; the next cycle CONTINUES the run', () => {
    const m = freshRun();
    foldEvent(m, { type: 'plan', intent: 'clarify', tasks: [], clarifyQuestions: ['Which sense?'] }, 3000);
    const lane = m.lanes.get(2)!;
    expect(lane.clarify).toEqual({ questions: ['Which sense?'], askedAt: 3000, answeredAt: null });
    expect(lane.outcome).toBe('running');
    // The user answers minutes later — the continuation's paired markers
    // (WIRE order: query then plan:start) must BOTH leave the run intact.
    foldEvent(m, { type: 'query', text: 'the answer' }, 120_000);
    foldEvent(m, { type: 'plan:start' }, 120_040);
    expect(m.lanes.size).toBe(1);
    expect(lane.clarify!.answeredAt).toBe(120_000);
    expect(m.runStartAt).toBe(1000);
  });
});

describe('reports', () => {
  it('agent:return delivers; agent:recovered marks extraction', () => {
    const m = freshRun();
    foldEvent(m, { type: 'agent:return', agentId: 2, result: 'findings' }, 4000);
    expect(m.lanes.get(2)!).toMatchObject({ report: 'findings', reportSource: 'voluntary' });
    foldEvent(m, { type: 'agent:spawn', agentId: 3, parentAgentId: 1 }, 4100);
    foldEvent(m, { type: 'agent:recovered', agentId: 3, result: 'salvaged' }, 4200);
    expect(m.lanes.get(3)!).toMatchObject({ report: 'salvaged', reportSource: 'recovery', outcome: 'recovered' });
  });
});

describe('parked retries (agent:tool_retry)', () => {
  it('a transient failure parks the call — never bare in-flight', () => {
    const m = freshRun();
    foldEvent(m, { type: 'agent:tool_call', agentId: 2, tool: 'web_search', args: '{"query":"q"}' }, 2000);
    foldEvent(m, { type: 'agent:tool_retry', agentId: 2, tool: 'web_search', retryAfterMs: 90000, attempt: 1 }, 5200);
    expect(m.retrievals[0].retry).toEqual({ at: 5200, afterMs: 90000, attempt: 1 });
    // the eventual settle closes the SAME call
    foldEvent(m, { type: 'agent:tool_result', agentId: 2, tool: 'web_search', result: '{"error":"failed"}' }, 101_000);
    expect(m.retrievals[0].settledAt).toBe(101_000);
  });
});

describe('abilities:state (the Settings nav + form source)', () => {
  it('descriptors fold with redacted config; installed ≠ configured', () => {
    const m = createPaneModel();
    foldEvent(m, { type: 'config:loaded', dev: true, config: { abilities: {} }, origin: {} }, 0);
    foldEvent(m, { type: 'abilities:state', abilities: [
      { name: 'web', title: 'Web research', description: 'search + fetch',
        configSchema: { properties: { tavilyKey: { type: 'string', 'x-secret': true } } },
        config: {}, enabled: true },
      { name: 'corpus', configSchema: { properties: { corpusPath: { type: 'string' } } },
        config: { corpusPath: true }, enabled: true },
    ] }, 100);
    expect(m.abilities!.map((a) => a.name)).toEqual(['web', 'corpus']);
    // web is INSTALLED but unconfigured — exactly the ability you need the
    // form for; the old configured-keys nav could never show it.
    expect(m.abilities![0].config).toEqual({});
    expect(m.abilities![1].config.corpusPath).toBe(true);
  });
});

describe('epistemics', () => {
  it('samples are time-anchored and skipped when the wire omits them', () => {
    const m = freshRun();
    foldEvent(m, { type: 'agent:produce', agentId: 2, text: 'x', tokenCount: 1, entropy: 2.1, surprisal: 0.4 }, 2000);
    foldEvent(m, { type: 'agent:produce', agentId: 2, text: 'y', tokenCount: 2 }, 2001);
    const lane = m.lanes.get(2)!;
    expect(lane.epistemics).toEqual([{ at: 2000, h: 2.1, s: 0.4 }]);
    expect(lane.tokenCount).toBe(2);
    expect(lanePpl(lane)).toBeCloseTo(Math.exp(0.4), 6);
  });

  it('decimation halves the array but keeps full-run coverage and exact ppl', () => {
    const m = freshRun();
    for (let i = 0; i < 4096; i++) {
      foldEvent(m, { type: 'agent:produce', agentId: 2, text: 'x', tokenCount: i + 1, entropy: 1, surprisal: 0.5 }, 2000 + i);
    }
    const lane = m.lanes.get(2)!;
    expect(lane.epistemics.length).toBe(2048);
    // pairs averaged in place — the earliest sample time survives (as a pair mean)
    expect(lane.epistemics[0].at).toBe(2000.5);
    expect(lane.epistemics[lane.epistemics.length - 1].at).toBe(2000 + 4094.5);
    // the accumulator is never decimated
    expect(lane.nllCount).toBe(4096);
    expect(lanePpl(lane)).toBeCloseTo(Math.exp(0.5), 6);
  });
});

describe('pause', () => {
  it('run:paused freezes the model marker; run:resumed clears it; still live', () => {
    const m = freshRun();
    foldEvent(m, { type: 'run:paused' }, 5000);
    expect(m.pausedAt).toBe(5000);
    expect(isLive(m)).toBe(true); // paused is a live state — the run is owed an answer
    foldEvent(m, { type: 'run:resumed', pausedMs: 4000 }, 9000);
    expect(m.pausedAt).toBe(null);
  });
});

describe('run liveness', () => {
  it('the phase gap (all lanes done, no answer yet) is still LIVE', () => {
    const m = freshRun();
    foldEvent(m, { type: 'agent:done', agentId: 2 }, 5000);
    expect([...m.lanes.values()].every((l) => l.doneAt !== null)).toBe(true);
    expect(isLive(m)).toBe(true); // the run is owed an answer
    foldEvent(m, { type: 'answer', text: 'done' }, 9000);
    expect(isLive(m)).toBe(false);
    expect(m.runEndedAt).toBe(9000);
  });
});

describe('compiled prompt', () => {
  it('the prompt:format mirror attaches to its lane by agentId', () => {
    const m = freshRun();
    foldEvent(m, {
      type: 'agent:trace', agentId: 2,
      event: { type: 'prompt:format', agentId: 2, promptText: 'SYSTEM...', tokenCount: 812, role: 'agentSuffix' },
    }, 2000);
    expect(m.lanes.get(2)!.prompt).toEqual({ text: 'SYSTEM...', tokenCount: 812 });
  });
});

describe('host resources', () => {
  it('samples accumulate bounded and clear on a new run', () => {
    const m = freshRun();
    foldEvent(m, { type: 'host:resources', cpuPct: 12, rssMb: 4200, sysMemUsedMb: 21000, sysMemTotalMb: 65536 }, 2000);
    foldEvent(m, { type: 'host:resources', cpuPct: 30, rssMb: 4300 }, 4000);
    expect(m.host).toEqual([
      { at: 2000, cpu: 12, rssMb: 4200, memUsedMb: 21000, memTotalMb: 65536 },
      { at: 4000, cpu: 30, rssMb: 4300, memUsedMb: null, memTotalMb: 0 },
    ]);
    // malformed sample is skipped, never a NaN point
    foldEvent(m, { type: 'host:resources', cpuPct: 'x' }, 5000);
    expect(m.host.length).toBe(2);
    // a fresh run clears the series with the pressure series
    foldEvent(m, { type: 'plan:start' }, 60_000);
    foldEvent(m, { type: 'query', text: 'next' }, 60_010);
    expect(m.host).toEqual([]);
  });
});

describe('retrieval metadata attribution', () => {
  it('callId matches WITHIN the agent — call_0 exists in every agent', () => {
    const m = freshRun();
    foldEvent(m, { type: 'agent:spawn', agentId: 3, parentAgentId: 1 }, 1200);
    // Both agents dispatch their own call_0.
    for (const [agent, tool] of [[2, 'web_search'], [3, 'fetch_page']] as const) {
      foldEvent(m, { type: 'agent:tool_call', agentId: agent, tool, args: '{}' }, 2000);
      foldEvent(m, { type: 'agent:trace', agentId: agent, event: {
        type: 'tool:dispatch', traceId: agent, parentTraceId: null, ts: 1,
        agentId: agent, tool, toolIndex: 0, toolkitSize: 2, args: {}, callId: 'call_0', explore: true, percentAvailable: 90,
      } }, 2001);
    }
    // Agent 3's rerank must land on agent 3's call — never agent 2's.
    foldEvent(m, { type: 'agent:trace', agentId: 3, callId: 'call_0', event: {
      type: 'rerank:end', traceId: 9, parentTraceId: 3, ts: 2,
      topResults: [], selectedPassageCount: 5, totalChars: 1, durationMs: 1, totalScored: 22,
    } }, 2002);
    expect(m.retrievals.find((r) => r.agentId === 2)!.admission).toBeNull();
    expect(m.retrievals.find((r) => r.agentId === 3)!.admission).not.toBeNull();
  });
});

describe('trunk (warmDelta mirrors)', () => {
  it('folds a warmDelta prefill into the trunk; a run reset keeps it; other roles ignored', () => {
    const m = createPaneModel();
    foldEvent(m, { type: 'agent:trace', agentId: 3, event: {
      traceId: 1, parentTraceId: null, ts: 0, type: 'branch:prefill',
      branchHandle: 3, cells: 42, role: 'warmDelta', speaker: 'user', content: 'what is this?',
      attachments: [{ digest: 'd', mediaType: 'image/png', size: 1 }],
    } }, 100);
    expect(m.trunk).toHaveLength(1);
    expect(m.trunk[0]).toMatchObject({ speaker: 'user', content: 'what is this?', cells: 42, attachments: [{ digest: 'd', mediaType: 'image/png' }] });
    // A new run resets lanes — never the trunk: the next run rides it.
    foldEvent(m, { type: 'query' }, 200);
    expect(m.trunk).toHaveLength(1);
    // Non-warm roles are not trunk turns.
    foldEvent(m, { type: 'agent:trace', agentId: 4, event: {
      traceId: 2, parentTraceId: null, ts: 0, type: 'branch:prefill',
      branchHandle: 4, cells: 5, role: 'toolResult',
    } }, 300);
    expect(m.trunk).toHaveLength(1);
  });

  it('a committed exchange carries its halves structurally', () => {
    const m = createPaneModel();
    foldEvent(m, { type: 'agent:trace', agentId: 1, event: {
      traceId: 5, parentTraceId: null, ts: 0, type: 'branch:prefill',
      branchHandle: 1, cells: 90, role: 'warmDelta', speaker: 'turn',
      content: 'Q?\n\nA.', query: 'Q?', response: 'A.',
    } }, 50);
    expect(m.trunk[0]).toMatchObject({ speaker: 'turn', query: 'Q?', response: 'A.', cells: 90 });
  });

  it('a released trunk leaves the feed; an unrelated prune does not touch it', () => {
    const m = createPaneModel();
    for (const [id, q] of [[1, 'Q1'], [2, 'Q2']] as const) {
      foldEvent(m, { type: 'agent:trace', agentId: 7, event: {
        traceId: id, parentTraceId: null, ts: 0, type: 'branch:prefill',
        branchHandle: 7, cells: 10, role: 'warmDelta', speaker: 'turn',
        content: `${q}\n\nA`, query: q, response: 'A',
      } }, id * 100);
    }
    expect(m.trunk).toHaveLength(2);
    // An agent branch's prune is not the trunk's business.
    foldEvent(m, { type: 'agent:trace', agentId: 3, event: {
      traceId: 3, parentTraceId: null, ts: 0, type: 'branch:prune', branchHandle: 3, position: 500,
    } }, 300);
    expect(m.trunk).toHaveLength(2);
    // The trunk's own release: its turns left the KV, so they leave the feed.
    foldEvent(m, { type: 'agent:trace', agentId: 7, event: {
      traceId: 4, parentTraceId: null, ts: 0, type: 'branch:prune', branchHandle: 7, position: 22,
    } }, 400);
    expect(m.trunk).toHaveLength(0);
    // The next generation starts clean.
    foldEvent(m, { type: 'agent:trace', agentId: 9, event: {
      traceId: 5, parentTraceId: null, ts: 0, type: 'branch:prefill',
      branchHandle: 9, cells: 8, role: 'warmDelta', speaker: 'turn',
      content: 'Q3\n\nA3', query: 'Q3', response: 'A3',
    } }, 500);
    expect(m.trunk).toHaveLength(1);
    expect(m.trunk[0].query).toBe('Q3');
  });

  it("a response folds the run wall time and the agents' spend", () => {
    const m = createPaneModel();
    foldEvent(m, { type: 'query' }, 1000);
    foldEvent(m, { type: 'agent:spawn', agentId: 9 }, 1100);
    foldEvent(m, { type: 'agent:produce', agentId: 9, tokenCount: 500 }, 1200);
    foldEvent(m, { type: 'agent:trace', agentId: 3, event: {
      traceId: 9, parentTraceId: null, ts: 0, type: 'branch:prefill',
      branchHandle: 3, cells: 120, role: 'warmDelta', speaker: 'assistant', content: 'done',
    } }, 29_000);
    expect(m.trunk[0]).toMatchObject({ wallMs: 28_000, agentTokens: 500 });
    // The query side carries no run stats.
    foldEvent(m, { type: 'agent:trace', agentId: 3, event: {
      traceId: 10, parentTraceId: null, ts: 0, type: 'branch:prefill',
      branchHandle: 3, cells: 30, role: 'warmDelta', speaker: 'user', content: 'next?',
    } }, 30_000);
    expect(m.trunk[1].wallMs).toBeUndefined();
  });
});

describe('the spine row', () => {
  it('folds the declared instruction verbatim + runtime header; resets per run', () => {
    const m = createPaneModel();
    foldEvent(m, { type: 'query', query: 'why?', attachments: [{ digest: 'sha256:aa', mediaType: 'x', size: 1 }] }, 100);
    expect(m.spine).toMatchObject({ query: 'why?', attachments: [{ digest: 'sha256:aa' }], spineCells: 0 });
    foldEvent(m, { type: 'agent:trace', agentId: -1, event: {
      traceId: 1, parentTraceId: null, ts: 0, type: 'prompt:format', role: 'spine',
      promptText: 'SYS+TOOLS', tokenCount: 782,
      messages: JSON.stringify([{ role: 'system', content: 'Be brief.' }]),
      tools: JSON.stringify([{ type: 'function', function: { name: 'web_search', description: 'Search the web.' } }]),
    } }, 150);
    foldEvent(m, { type: 'agent:trace', agentId: -1, event: {
      traceId: 2, parentTraceId: null, ts: 0, type: 'branch:prefill',
      branchHandle: 65537, cells: 782, role: 'spineHeader',
    } }, 200);
    foldEvent(m, { type: 'agent:trace', agentId: -1, event: {
      traceId: 3, parentTraceId: null, ts: 0, type: 'branch:prefill',
      branchHandle: 65538, cells: 2, role: 'spineHeader',
    } }, 250);
    expect(m.spine).toMatchObject({
      headerText: 'SYS+TOOLS', headerTokens: 782, spineCells: 784, spineAt: 200,
      growth: [{ at: 200, tokens: 782 }, { at: 250, tokens: 2 }],
      tools: [{ name: 'web_search', description: 'Search the web.' }],
      systemText: 'Be brief.',
    });
    // Cold vs warm from the run's own record — first spine's fork position.
    foldEvent(m, { type: 'agent:trace', agentId: -1, event: {
      traceId: 4, parentTraceId: null, ts: 0, type: 'branch:create',
      branchHandle: 65537, parentHandle: 7, position: 1094, role: 'spine',
    } }, 260);
    expect(m.spine).toMatchObject({ inherited: 1094 });
    // A new run replaces the spine wholesale.
    foldEvent(m, { type: 'query', query: 'again?' }, 900);
    expect(m.spine).toMatchObject({ query: 'again?', spineCells: 0, headerText: null });
  });

  it('a re-emitted instruction never reseeds the run', () => {
    const m = createPaneModel();
    foldEvent(m, { type: 'query', query: 'first' }, 100);
    foldEvent(m, { type: 'agent:trace', agentId: -1, event: {
      traceId: 2, parentTraceId: null, ts: 0, type: 'branch:prefill',
      branchHandle: 1, cells: 700, role: 'spineHeader',
    } }, 200);
    // a re-plan re-emits `query` WITHOUT opening a new run… but `query` is an
    // open marker, so simulate the mid-run re-emit via the guard directly:
    // query already set → the event must not touch the spine.
    m.runOpen = true; m.lastOpenIdx = 0;
    foldEvent(m, { type: 'plan', intent: 'research', tasks: [] }, 250);
    expect(m.spine).toMatchObject({ query: 'first', spineCells: 700 });
  });

  it('a fork snapshots what it inherited — spine growth, trunk warmth, parent state', () => {
    const m = createPaneModel();
    foldEvent(m, { type: 'query', query: 'q' }, 10);
    // planner-style pre-spine spawn: no attribution, no inherited
    foldEvent(m, { type: 'agent:spawn', agentId: 2, parentAgentId: 1 }, 20);
    expect(m.lanes.get(2)!.inherited).toBeUndefined();
    // warm spine seeds: trunk 900 + header 782, then extends by 118
    foldEvent(m, { type: 'agent:trace', agentId: -1, event: {
      traceId: 1, parentTraceId: null, ts: 0, type: 'branch:create',
      branchHandle: 9, parentHandle: 7, position: 900, role: 'spine',
    } }, 30);
    foldEvent(m, { type: 'agent:trace', agentId: -1, event: {
      traceId: 2, parentTraceId: null, ts: 0, type: 'branch:prefill',
      branchHandle: 9, cells: 782, role: 'spineHeader',
    } }, 40);
    foldEvent(m, { type: 'agent:spawn', agentId: 3, parentAgentId: 1 }, 50);
    expect(m.lanes.get(3)!.inherited).toBe(900 + 782);
    foldEvent(m, { type: 'agent:trace', agentId: -1, event: {
      traceId: 3, parentTraceId: null, ts: 0, type: 'branch:prefill',
      branchHandle: 9, cells: 118, role: 'spineHeader',
    } }, 60);
    foldEvent(m, { type: 'agent:spawn', agentId: 4, parentAgentId: 1 }, 70);
    expect(m.lanes.get(4)!.inherited).toBe(900 + 782 + 118);
    // recursive fork: parent's inheritance + what it had produced by then
    foldEvent(m, { type: 'agent:produce', agentId: 3, tokenCount: 250 }, 80);
    foldEvent(m, { type: 'agent:spawn', agentId: 5, parentAgentId: 3 }, 90);
    expect(m.lanes.get(5)!.inherited).toBe(900 + 782 + 250);
  });

  it('a chain: spine:extend grows the spine and later forks inherit it', () => {
    // Numbers from a real Investigate trace: seed 784, step-1 commit 1761.
    const m = createPaneModel();
    foldEvent(m, { type: 'query', query: 'q' }, 10);
    foldEvent(m, { type: 'agent:trace', agentId: -1, event: {
      traceId: 1, parentTraceId: null, ts: 0, type: 'branch:create',
      branchHandle: 65537, parentHandle: null, position: 0, role: 'spine',
    } }, 20);
    foldEvent(m, { type: 'agent:trace', agentId: -1, event: {
      traceId: 2, parentTraceId: null, ts: 0, type: 'branch:prefill',
      branchHandle: 65537, cells: 784, role: 'spineHeader',
    } }, 30);
    foldEvent(m, { type: 'agent:spawn', agentId: 3, parentAgentId: 65537 }, 40);
    expect(m.lanes.get(3)!.inherited).toBe(784);
    // step 1 settles — its contribution is committed onto the spine
    foldEvent(m, { type: 'agent:trace', agentId: -1, event: {
      traceId: 3, parentTraceId: null, ts: 0, type: 'spine:extend',
      deltaTokens: 1761, positionAfter: 2545,
    } }, 50);
    expect(m.spine!.growth.map((g) => g.tokens)).toEqual([784, 1761]);
    expect(m.spine!.spineCells).toBe(784 + 1761);
    foldEvent(m, { type: 'agent:spawn', agentId: 65539, parentAgentId: 65537 }, 60);
    expect(m.lanes.get(65539)!.inherited).toBe(784 + 1761);
    // step 3 after another extension: the first extension now nets a save
    foldEvent(m, { type: 'agent:trace', agentId: -1, event: {
      traceId: 4, parentTraceId: null, ts: 0, type: 'spine:extend',
      deltaTokens: 500, positionAfter: 3045,
    } }, 70);
    foldEvent(m, { type: 'agent:spawn', agentId: 65540, parentAgentId: 65537 }, 80);
    expect(m.lanes.get(65540)!.inherited).toBe(784 + 1761 + 500);
    // tokens saved = cache-read convention: every fork-inherited token
    // counts; the spine's own build is the cache write, never netted out.
    const saved = [...m.lanes.values()].reduce((n, l) => n + (l.inherited ?? 0), 0);
    expect(saved).toBe(784 + (784 + 1761) + (784 + 1761 + 500));
  });

  it('a closed note grows the spine and later forks inherit it', () => {
    const m = createPaneModel();
    foldEvent(m, { type: 'query', query: 'q' }, 10);
    foldEvent(m, { type: 'agent:trace', agentId: -1, event: {
      traceId: 1, parentTraceId: null, ts: 0, type: 'branch:create',
      branchHandle: 65537, parentHandle: null, position: 0, role: 'spine',
    } }, 20);
    foldEvent(m, { type: 'agent:trace', agentId: -1, event: {
      traceId: 2, parentTraceId: null, ts: 0, type: 'branch:prefill',
      branchHandle: 65537, cells: 784, role: 'spineHeader',
    } }, 30);
    foldEvent(m, { type: 'agent:spawn', agentId: 3, parentAgentId: 65537 }, 40);
    foldEvent(m, { type: 'agent:trace', agentId: -1, event: {
      traceId: 3, parentTraceId: null, ts: 0, type: 'spine:closedNote',
      userContent: 'note', deltaTokens: 321, positionAfter: 1105,
    } }, 50);
    expect(m.spine!.growth.map((g) => g.tokens)).toEqual([784, 321]);
    expect(m.spine!.spineCells).toBe(784 + 321);
    foldEvent(m, { type: 'agent:spawn', agentId: 4, parentAgentId: 65537 }, 60);
    expect(m.lanes.get(4)!.inherited).toBe(784 + 321);
  });

  it('a kept branch: spine:fastForward grows the spine by what it took and later forks inherit it', () => {
    const m = createPaneModel();
    foldEvent(m, { type: 'query', query: 'q' }, 10);
    foldEvent(m, { type: 'agent:trace', agentId: -1, event: {
      traceId: 1, parentTraceId: null, ts: 0, type: 'branch:create',
      branchHandle: 65537, parentHandle: null, position: 0, role: 'spine',
    } }, 20);
    foldEvent(m, { type: 'agent:trace', agentId: -1, event: {
      traceId: 2, parentTraceId: null, ts: 0, type: 'branch:prefill',
      branchHandle: 65537, cells: 784, role: 'spineHeader',
    } }, 30);
    foldEvent(m, { type: 'agent:spawn', agentId: 3, parentAgentId: 65537 }, 40);
    foldEvent(m, { type: 'agent:done', agentId: 3 }, 50);
    // The spine is fast-forwarded to agent 3's branch: nothing is decoded, and the spine stands 310 further on.
    foldEvent(m, { type: 'agent:trace', agentId: 3, event: {
      traceId: 3, parentTraceId: null, ts: 0, type: 'spine:fastForward',
      agentId: 3, positionBefore: 784, positionAfter: 1094, prompt: 'p', enableThinking: false, records: [],
    } }, 60);
    expect(m.spine!.growth.map((g) => g.tokens)).toEqual([784, 310]);
    expect(m.spine!.spineCells).toBe(784 + 310);
    // The lane's branch stayed resident until the spine took it; it was never pruned.
    expect(m.lanes.get(3)!.keptAt).toBe(60);
    expect(m.lanes.get(3)!.prunedAt).toBeNull();
    foldEvent(m, { type: 'agent:spawn', agentId: 65539, parentAgentId: 65537 }, 70);
    expect(m.lanes.get(65539)!.inherited).toBe(784 + 310);
  });

  it('a DAG spawn carries its dependency edges onto the lane', () => {
    const m = createPaneModel();
    foldEvent(m, { type: 'query', query: 'q' }, 10);
    foldEvent(m, { type: 'agent:spawn', agentId: 2, parentAgentId: 1 }, 20);
    foldEvent(m, { type: 'agent:spawn', agentId: 3, parentAgentId: 1, after: [2] }, 30);
    expect(m.lanes.get(2)!.after).toBeUndefined();
    expect(m.lanes.get(3)!.after).toEqual([2]);
  });

    it('an undeclared harness still gets a runtime-only spine', () => {
    const m = createPaneModel();
    const bare = { phases: {}, open: ['sheet:task'], close: ['done'] };
    foldWith(m, { type: 'sheet:task', instruction: 'sum col B' }, 50, bare);
    expect(m.spine).toBeNull();
    foldWith(m, { type: 'agent:trace', agentId: -1, event: {
      traceId: 9, parentTraceId: null, ts: 0, type: 'branch:prefill',
      branchHandle: 7, cells: 300, role: 'spineHeader',
    } }, 80, bare);
    expect(m.spine).toMatchObject({ query: null, spineCells: 300 });
  });
});
