/**
 * The provider table: one row per name in the closed set, each written from the contract alone.
 */
import { describe, it, expect } from 'vitest';
import { SERVICES } from '../src/services';
import { providers } from '../src/providers';
import { modelSettings } from '../src/config';
import { TRANSCRIPTION_RUNNERS } from '../src/runtimes';
import type { ConfigKey } from '../src/config';

describe('the provider table', () => {
  it('has a row for every service, and every row binds, joins the trunk, or names the runtimes that bind it — one of the three', () => {
    expect(Object.keys(providers).sort()).toEqual([...SERVICES].sort());
    for (const name of SERVICES) {
      // One shape: every row declares at least one runtime, and every runtime binds — unless the row joins the
      // trunk, in which case the service contributes to the resident context instead of binding an instance.
      const row = providers[name] as { runtimes: Record<string, { bind?: unknown }>; trunk?: unknown };
      const joinsTrunk = typeof row.trunk === 'function';
      expect(Object.keys(row.runtimes).length, name).toBeGreaterThan(0);
      for (const [key, runtime] of Object.entries(row.runtimes)) {
        expect(typeof runtime.bind, `${name}/${key}`).toBe(joinsTrunk ? 'undefined' : 'function');
      }
    }
  });

  it('the vision row derives the projector the catalog pairs with the llm, and nothing under a path: llm or an unpaired id', () => {
    const { derive } = providers.vision.runtimes.llamacpp!;
    const { trunk } = providers.vision;
    expect(derive!({ llm: { id: 'qwen3.5-4b' } })).toEqual({ id: 'qwen3.5-4b-mmproj' });
    expect(derive!({ llm: { path: '/m.gguf' } })).toBeUndefined();
    expect(derive!({ llm: { id: 'not-in-the-catalog' } })).toBeUndefined();
    expect(derive!({ llm: {} })).toBeUndefined();
    expect(derive!({})).toBeUndefined();
    expect(trunk!('/models/vision/p.gguf', { minTokens: 64, maxTokens: 512 })).toEqual({ mmprojPath: '/models/vision/p.gguf', imageMinTokens: 64, imageMaxTokens: 512 });
  });

  it('every row names what it acquires, in a reader\'s words — the install\'s step label is made of it', () => {
    expect(Object.fromEntries(Object.entries(providers).map(([k, row]) => [k, row.name]))).toEqual({
      reranker: 'reranker', vision: 'vision projector', embedding: 'embedding model', transcription: 'transcription model',
      'transcription-turn-detection': 'turn detection model', speech: 'speech model', ocr: 'OCR model',
    });
  });

  it('the transcription row\'s runtimes are the declared list, so neither the choices nor the default can drift', () => {
    const table = providers.transcription.runtimes;
    expect(Object.keys(table)).toEqual([...TRANSCRIPTION_RUNNERS]);
  });

  it('the runner key\'s description names every runtime a block may choose, so a reader is never offered fewer than exist', () => {
    const described = ((modelSettings['model.transcription.runner'] as ConfigKey).describe ?? '').toLowerCase().replace(/[^a-z]/g, '');
    for (const runner of TRANSCRIPTION_RUNNERS) expect(described, runner).toContain(runner);
  });

  it('the transcription row names its runtimes; Cactus refuses tuning it would ignore, and llama.cpp requires a projector', () => {
    const runtimes = (providers.transcription as unknown as {
      runtimes: Record<string, {
        refuse?: (block: Record<string, unknown>) => string | undefined;
        needs?: (of: { env: NodeJS.ProcessEnv }) => string | undefined;
        archive?: string; companion?: unknown;
      }>;
    }).runtimes;
    expect(Object.keys(runtimes).sort()).toEqual(['cactus', 'llamacpp', 'sherpa']);
    expect(runtimes.cactus?.archive).toBe('cact');
    expect(runtimes.llamacpp?.companion).toBeDefined();
    // Refusal is about acquisition: a projector or a catalog id would fetch a file the engine never reads. Every
    // block carries the schema's tuning defaults, so those are not a signal of intent and are not refused.
    expect(runtimes.cactus?.refuse?.({ path: '/w.cact', context: 4096, maxTokens: 512 })).toBeUndefined();
    expect(runtimes.cactus?.refuse?.({ path: '/w.cact', context: 8192, maxTokens: 1024 })).toBeUndefined();
    expect(runtimes.cactus?.refuse?.({ path: '/w.cact', projector: { id: 'pair' } })).toMatch(/model\.transcription\.projector\.id/);
    expect(runtimes.cactus?.refuse?.({ path: '/w.cact', projector: { path: './p.gguf' } })).toMatch(/model\.transcription\.projector\.path/);
    // The same for a detector of speech: only a runtime that listens live reads one.
    expect(runtimes.cactus?.refuse?.({ path: '/w.cact', detector: { id: 'silero-vad' } })).toMatch(/does not listen live.*model\.transcription\.detector\.id.*runner: sherpa/);
    expect(runtimes.llamacpp?.refuse?.({ id: 'd', detector: { path: './d.tar.gz' } })).toMatch(/does not listen live.*model\.transcription\.detector\.path/);
    expect(runtimes.sherpa?.refuse?.({ id: 'p', detector: { id: 'silero-vad' } })).toBeUndefined();
    // A catalog id is read: it resolves a `.cact` into its own slot (models.ts), so it is not refused.
    expect(runtimes.cactus?.refuse?.({ id: 'whistle' })).toBeUndefined();
    expect(runtimes.cactus?.refuse?.({ path: '/w.cact' })).toBeUndefined();
    // llama.cpp reads a projector, so it refuses nothing about one.
    expect(runtimes.llamacpp?.refuse?.({ id: 'd', projector: { id: 'pair' } })).toBeUndefined();
    // A runtime the project does not ship says what this machine needs; one that ships says nothing.
    expect(runtimes.cactus?.needs?.({ env: {} })).toMatch(/LLOYAL_CACTUS_BIN/);
    // The sherpa addon is a peer too, and its override names what a gate could not find. Without the override, the
    // answer is whether this machine has the addon installed, which a test cannot assume either way.
    expect(runtimes.sherpa?.needs?.({ env: { LLOYAL_SHERPA_MODULE: '/nowhere/sherpa-onnx-node' } }))
      .toMatch(/LLOYAL_SHERPA_MODULE names \/nowhere/);
    expect(runtimes.llamacpp?.needs).toBeUndefined();
  });

  it('the speech row has one runtime, sherpa over a bundle, which says what this machine needs', () => {
    const runtimes = (providers.speech as unknown as {
      runtimes: Record<string, { archive?: string; companion?: unknown; needs?: (of: { env: NodeJS.ProcessEnv }) => string | undefined }>;
    }).runtimes;
    expect(Object.keys(runtimes)).toEqual(['sherpa']);
    expect(runtimes.sherpa?.archive).toBe('bundle');
    expect(runtimes.sherpa?.companion).toBeUndefined();
    expect(runtimes.sherpa?.needs?.({ env: { LLOYAL_SHERPA_MODULE: '/nowhere/sherpa-onnx-node' } }))
      .toMatch(/LLOYAL_SHERPA_MODULE names \/nowhere/);
    // One runtime, so no key chooses among them.
    expect(modelSettings['model.speech.runner' as keyof typeof modelSettings]).toBeUndefined();
  });

  it('the turn detection row has one runtime, ONNX over a bundle, which says what this machine needs', () => {
    const runtimes = (providers['transcription-turn-detection'] as unknown as {
      runtimes: Record<string, { archive?: string; companion?: unknown; needs?: (of: { env: NodeJS.ProcessEnv }) => string | undefined }>;
    }).runtimes;
    expect(Object.keys(runtimes)).toEqual(['onnx']);
    expect(runtimes.onnx?.archive).toBe('bundle');
    // A service of its own beside transcription: nothing pairs it, and it pairs nothing.
    expect(runtimes.onnx?.companion).toBeUndefined();
    expect(runtimes.onnx?.needs?.({ env: { LLOYAL_ONNX_MODULE: '/nowhere/onnxruntime-node' } }))
      .toMatch(/onnx: no-addon \(LLOYAL_ONNX_MODULE names \/nowhere\/onnxruntime-node, which does not resolve as onnxruntime-node\)/);
    expect(modelSettings['model.transcription-turn-detection.runner' as keyof typeof modelSettings]).toBeUndefined();
  });

  it('the OCR row has one ONNX runtime over a bundle, and needs the engine', () => {
    const runtimes = (providers.ocr as unknown as {
      runtimes: Record<string, { archive?: string; companion?: unknown; needs?: (of: { env: NodeJS.ProcessEnv }) => string | undefined }>;
    }).runtimes;
    expect(Object.keys(runtimes)).toEqual(['onnx']);
    expect(runtimes.onnx?.archive).toBe('bundle');
    expect(runtimes.onnx?.companion).toBeUndefined();
    expect(runtimes.onnx?.needs?.({ env: { LLOYAL_ONNX_MODULE: '/nowhere/onnxruntime-node' } }))
      .toMatch(/onnx: no-addon \(LLOYAL_ONNX_MODULE names \/nowhere\/onnxruntime-node/);
    expect(modelSettings['model.ocr.runner' as keyof typeof modelSettings]).toBeUndefined();
  });

  it('the embedding row binds, and reads its pooling from the block, else the catalog, else refuses — at plan time through `refuse`, and again at bind', () => {
    const row = providers.embedding.runtimes.llamacpp as unknown as { bind: (artifact: string, block: Record<string, unknown>) => unknown; refuse: (block: Record<string, unknown>) => string | undefined };
    expect(typeof row.bind).toBe('function');
    expect(row.refuse({ path: '/e.gguf', context: 2048 })).toMatch(/`model\.embedding\.pooling`/);
    expect(row.refuse({ id: 'not-in-the-catalog', context: 2048 })).toMatch(/`model\.embedding\.pooling`/);
    expect(row.refuse({ path: '/e.gguf', pooling: 'last' })).toBeUndefined();
    // A catalog id's pooling is the catalog's: a block that says otherwise is refused naming both — a wrong pooling
    // answers vectors that are merely wrong, so neither word silently wins. Saying the same is fine.
    expect(row.refuse({ id: 'nomic-embed-text-v1.5-q4', pooling: 'last' })).toMatch(/`model\.embedding\.pooling` says last, but the catalog pools nomic-embed-text-v1\.5-q4 by mean/);
    expect(row.refuse({ id: 'nomic-embed-text-v1.5-q4', pooling: 'mean' })).toBeUndefined();
    expect(() => row.bind('/e.gguf', { id: 'nomic-embed-text-v1.5-q4', pooling: 'last', context: 2048 })).toThrow(/the catalog pools/);
    expect(row.refuse({ id: 'nomic-embed-text-v1.5-q4' })).toBeUndefined();
    // The binding itself is mocked in embedder.test.ts; here the last-line refusal, for a block handed to bind directly.
    expect(() => row.bind('/e.gguf', { path: '/e.gguf', context: 2048 })).toThrow(/`model\.embedding\.pooling`/);
  });

  it('every service has its block in the model family: an id and a path to select by', () => {
    for (const name of SERVICES) {
      expect(modelSettings[`model.${name}.id` as keyof typeof modelSettings], name).toBeDefined();
      expect(modelSettings[`model.${name}.path` as keyof typeof modelSettings], name).toBeDefined();
    }
  });
});

describe('the reranker block\'s instruction', () => {
  const check = (modelSettings['model.reranker.instruction'] as ConfigKey).check!;
  it('is the scoring question with its canary, or the question alone', () => {
    expect(check({ text: 'Is it relevant?', smokeTest: 'none' })).toBe(true);
    expect(check({ text: 'Is it relevant?', smokeTest: { query: 'q', matching: 'yes', nonMatching: 'no', minGap: 1 } })).toBe(true);
  });
  it('refuses what the reranker would refuse at load: no text, a canary with a missing side, a negative or infinite gap', () => {
    expect(check({ smokeTest: 'none' })).toBe(false);
    expect(check('Is it relevant?')).toBe(false);
    expect(check({ text: 'q', smokeTest: { query: 'q', matching: 'yes', minGap: 1 } })).toBe(false);
    expect(check({ text: 'q', smokeTest: { query: 'q', matching: 'yes', nonMatching: 'no', minGap: -1 } })).toBe(false);
    expect(check({ text: 'q', smokeTest: { query: 'q', matching: 'yes', nonMatching: 'no', minGap: Infinity } })).toBe(false);
  });
});
