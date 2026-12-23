/**
 * The sdk's PUBLISHED testing surface — a type-safe in-memory
 * SessionContext mock. Import it as `@lloyal-labs/sdk/dist/testing.js`:
 * scaffolded harnesses drive their behavioural suites over it, and the
 * in-repo suites (sdk, agents invariants) use the same entry.
 *
 * Implements the full {@link SessionContext} interface with a branch-tracking
 * state machine. All SDK classes ({@link Branch}, {@link BranchStore},
 * {@link Session}) work against this mock — only the native layer is
 * simulated.
 *
 * **What it provides:**
 * - Branch lifecycle: create, fork, prune with correct parent/child tracking
 * - Position tracking: advances on commit/prefill, forkHead set at fork time
 * - KV pressure: cellsUsed grows on commit/prefill and decrements on prune by
 *   the live cells the branch's ledger charges above fork/floor, matching
 *   `BranchStore::release`
 * - Chat formatting: simple stubs returning a format value > 1
 *   (passes the tool-calling support check in agent-pool.ts)
 * - Tokenization: deterministic ~1 token per 4 chars
 *
 * - Scripted turns: what a test's scripted "model" is writing on each branch
 *   ({@link ScriptedTurn}), carried as the branch's contents are
 *
 * **Extension points (override in subclass or on instance):**
 * - `_branchSample(handle)` — control what tokens the "model" produces
 * - `parseChatOutput(output, format, opts)` — control parsed tool calls / content
 * - `tokenToText(token)` — control token-to-text mapping
 *
 * @example Direct usage
 * ```typescript
 * const { ctx, store, root } = createMockSdk({ nCtx: 8192 });
 * const child = root.forkSync();
 * const { token, text, isStop } = child.produceSync();
 * ```
 *
 * @example Override _branchSample for programmable output
 * ```typescript
 * const { ctx } = createMockSdk();
 * const tokens = [1, 2, 3, 999]; // 999 = stop
 * let i = 0;
 * ctx._branchSample = () => tokens[i++] ?? 999;
 * ```
 *
 * @category Testing
 */
import type {
  SessionContext,
  SamplingParams,
  ChatFormat,
  FormattedChatResult,
  ChatParser,
  FormatChatOptions,
  ParseChatOutputResult,
  ParseChatOutputOptions,
  MultimodalPrefillResult,
  MultimodalInput,
  AudioLimits,
  BranchLedgerRecord,
} from './types.js';
import { Branch } from './Branch.js';
import { BranchStore } from './BranchStore.js';
import { Session } from './Session.js';
import { MEDIA_MARKER, mediaKind } from './deltas.js';

type MediaKind = ReturnType<typeof mediaKind>;
const isAudio = (input: MultimodalInput): boolean => mediaKind(input) === 'audio';

/** The kernel's refusal for a prompt whose markers do not match its media, or null. Same words as `MtmdSource`. */
function markerRefusal(prompt: string, inputs: readonly MultimodalInput[]): string | null {
  const markers = prompt.split(MEDIA_MARKER).length - 1;
  return markers === inputs.length ? null : `MtmdSource - media marker count (${markers}) does not match media count (${inputs.length})`;
}

/** The mock's one-cell-per-four-chars stand-in for tokenizer text cost. */
function mockTextCells(text: string): number {
  return Math.ceil(text.length / 4);
}

/** mtmd's timestamp text: "[<minutes>m<seconds>s]", in float32 like `timestamp_text`. */
function mockVideoTimestampText(ms: number): string {
  const elapsed = Math.fround(Math.fround(Math.fround(ms) / 1000));
  const minutes = Math.trunc(Math.fround(elapsed / 60));
  const seconds = Math.fround(elapsed - Math.fround(minutes * 60));
  return `[${minutes}m${seconds.toFixed(2)}s]`;
}

/** The kernel's refusal for a video it cannot lay out, or null. Same words as `MtmdSource`. */
function videoRefusal(input: MultimodalInput): string | null {
  if (input instanceof Uint8Array || input.kind !== 'video') return null;
  const t = input.timestampsMs;
  if (input.frames.length === 0) return 'MtmdSource - a video needs at least one frame';
  if (t.length !== input.frames.length) return 'MtmdSource - a video needs one timestamp per frame';
  if (t[0] < 0 || t.some((ms, i) => i > 0 && ms <= t[i - 1])) return 'MtmdSource - video timestamps must increase';
  return null;
}

/**
 * The turn a scripted "model" is writing on a branch: what the test scripts (`script`, which the mock never reads),
 * how many of its tokens have been committed (`written`), whether anything else has been prefilled onto the branch
 * since the turn last wrote (`prefilled`), and whether the branch has the turn from the branch it was forked from
 * and has not yet written to it (`inherited`).
 *
 * The mock carries it as it carries the branch's contents, so a script follows the branch as a model's text follows
 * its context: a fork starts with a copy of its parent's turn as it stands, when the parent holds it as its own (a
 * branch that has only inherited a turn hands none on, so a turn goes on along one line); a fast-forward hands the
 * child's to its parent, as the parent's own; a commit is the turn's own writing; and a prefill, on either rail, is
 * not. What a branch writes next is
 * the test's to decide from it: the next token of the turn, the turn after a call's result, or another turn
 * altogether.
 */
export interface ScriptedTurn<T = unknown> {
  script: T;
  written: number;
  prefilled: boolean;
  inherited: boolean;
}

/** Internal branch state tracked by the mock */
interface BranchState {
  position: number;
  forkHead: number;
  /** The branch's creation position: cells below it were never booked (kernel `floor`). */
  floor: number;
  parentHandle: number;
  children: Set<number>;
  disposed: boolean;
  /** Persistent ledger records, oldest to newest (mock snapshot copy). */
  ledger: BranchLedgerRecord[];
  /** Highest live cell position the mock knows (tail guard for evict). */
  maxPosition: number;
  /** Counts the changes a fast-forward would move (the kernel's `revision`). */
  revision: number;
  /** The parent's revision when this branch was forked. */
  forkRevision: number;
  /** A failed prefill left the KV ahead of the books (the kernel's `poisoned`). */
  poisoned: boolean;
  /** The sampling parameters as the kernel caches them, to tell a real change from the same ones again. */
  sampling: string;
  /** The grammar order (the kernel's `grammar_sample_first`). */
  sampleFirst: boolean;
  /** The turn a scripted model is writing on it, if a test scripts one. */
  turn?: ScriptedTurn;
}

/** The kernel's cached parameters (`CachedSamplingParams`), its defaults filled in, as one comparable value. */
const samplingOf = (p: SamplingParams = {}): string => JSON.stringify([
  p.temperature ?? 0.8, p.topK ?? 40, p.topP ?? 0.95, p.minP ?? 0.05, p.seed ?? 0,
  p.penalties?.repeat ?? 1, p.penalties?.frequency ?? 0, p.penalties?.presence ?? 0, p.penalties?.lastN ?? 64,
]);

/** A chain samples, and so has a PRNG to reseed, when its temperature is above zero. */
const samples = (sampling: string): boolean => (JSON.parse(sampling) as number[])[0] > 0;

/** The kernel's rule for a failed decode (`decode::leaves_branch_intact`). */
const leavesBranchIntact = (rc: number, partial: boolean): boolean => (rc === 1 || rc === -1) && !partial;

export interface MockSessionContextOpts {
  /** Total KV cache capacity. Default: 16384 */
  nCtx?: number;
  /** The batch size the mock context reports; llama.cpp's default. @default 512 */
  nBatch?: number;
  /** Initial cells used. Default: 0 */
  cellsUsed?: number;
  /** Token ID treated as stop token. Default: 999 */
  stopToken?: number;
  /** Created with embeddings on, as `createContext({ embeddings: true })`: a multimodal input is then
   *  measured and encoded with the model's own special tokens, and the context pools. As the binding does, the
   *  measure counts those tokens for a branch prefill too, which places none: a branch is not prefilled on an
   *  embedding context. Default: false */
  embeddings?: boolean;
  /** Sequence leases, one per live branch (the root's included): what
   *  `BranchStore.available` counts down and a fork fails without. Default:
   *  unbudgeted — every fork succeeds and `available` stays large. */
  nSeqMax?: number;
}

/**
 * The kernel's rule for a batched call (`BranchStore::decode_each` /
 * `decode_scatter` → `require_distinct_handles`): a handle may appear at most
 * once per batch, because each item's start position is read when the batch
 * is built and advances only after dispatch — two items on one branch would
 * collide on position. The mock refuses the batch the kernel refuses.
 */
function requireDistinctHandles(handles: number[], who: string): void {
  const seen = new Map<number, number>();
  for (let i = 0; i < handles.length; i++) {
    const first = seen.get(handles[i]);
    if (first !== undefined) {
      throw new Error(`MockSessionContext.${who}: duplicate handle at indices ${first} and ${i} (sequential calls required for multiple runs per branch)`);
    }
    seen.set(handles[i], i);
  }
}

/** Deep copy of mock ledger records so forks keep an immutable prefix. */
function copyLedger(records: readonly BranchLedgerRecord[]): BranchLedgerRecord[] {
  return records.map((r) => ({ ...r, runs: r.runs.map((run) => ({ ...run })) }));
}

/** Shared numeric boundary guard for mock arguments: finite, integral and in range. */
function requireIntegerInRange(value: number, minimum: number, maximum: number, message: string): void {
  if (!Number.isInteger(value) || value < minimum || value > maximum) throw new Error(message);
}

function requireBranchHandle(handle: number, who: string): void {
  requireIntegerInRange(handle, 0, 0xffffffff, `${who}: handle must be a 32-bit unsigned integer`);
}

function requireBranchRange(p0: number, p1: number, who: string): void {
  const message = `${who}: positions must be finite 32-bit integers`;
  requireIntegerInRange(p0, -2147483648, 2147483647, message);
  requireIntegerInRange(p1, -2147483648, 2147483647, message);
}

export class MockSessionContext implements SessionContext {
  // ── KV pressure state (mutable — configure before test run) ───
  nCtx: number;
  cellsUsed: number;

  /** Token ID that isStopToken returns true for */
  readonly stopToken: number;
  /** The sequence budget, or undefined when unbudgeted. */
  readonly nSeqMax: number | undefined;

  // ── Branch state machine ──────────────────────────────────────
  /** @internal exposed for subclass access */
  protected _nextHandle = 1;
  /** @internal exposed for subclass access */
  protected _branches = new Map<number, BranchState>();

  // ── Properties ────────────────────────────────────────────────
  readonly vocabSize = 32000;
  readonly nBatch: number;
  readonly embeddings: boolean;
  readonly memorySize = 0;

  constructor(opts?: MockSessionContextOpts) {
    this.nCtx = opts?.nCtx ?? 16384;
    this.nBatch = opts?.nBatch ?? 512;
    this.embeddings = opts?.embeddings ?? false;
    this.cellsUsed = opts?.cellsUsed ?? 0;
    this.stopToken = opts?.stopToken ?? 999;
    this.nSeqMax = opts?.nSeqMax;
  }

  /** Live branches — each holds one sequence lease. */
  private _live(): number {
    let n = 0;
    for (const b of this._branches.values()) if (!b.disposed) n++;
    return n;
  }

  /** The binding's refusal when no sequence is vacant: one message for create and fork alike. */
  private _lease(what: string): void {
    if (this.nSeqMax !== undefined && this._live() >= this.nSeqMax) throw new Error(`Failed to ${what} branch`);
  }

  // ── Branch lifecycle ──────────────────────────────────────────

  _branchCreate(position: number, params?: SamplingParams, _nBatch?: number, _grammar?: string): number {
    this._lease('create');
    const handle = this._nextHandle++;
    this._branches.set(handle, {
      position,
      forkHead: 0,
      floor: position,
      parentHandle: 0,
      children: new Set(),
      disposed: false,
      ledger: [],
      maxPosition: position - 1,
      revision: 0,
      forkRevision: 0,
      poisoned: false,
      sampling: samplingOf(params),
      sampleFirst: false,
    });
    return handle;
  }

  /** A change to state a fast-forward moves: the kernel bumps `revision` for it. */
  private _changed(handle: number): void {
    const b = this._branches.get(handle);
    if (b && !b.disposed) b.revision++;
  }

  _branchFork(parentHandle: number): number {
    const parent = this._branches.get(parentHandle);
    if (!parent) throw new Error(`MockSessionContext._branchFork: unknown handle ${parentHandle}`);
    this._lease('fork');

    const handle = this._nextHandle++;
    parent.children.add(handle);
    this._branches.set(handle, {
      position: parent.position,
      forkHead: parent.position,
      floor: parent.floor,
      parentHandle,
      children: new Set(),
      disposed: false,
      ledger: copyLedger(parent.ledger),
      maxPosition: parent.maxPosition,
      revision: 0,
      forkRevision: parent.revision,
      poisoned: parent.poisoned,
      sampling: parent.sampling,
      sampleFirst: parent.sampleFirst,
      ...(parent.turn && !parent.turn.inherited ? { turn: { ...parent.turn, inherited: true } } : {}),
    });
    return handle;
  }

  /** Unlink a branch from its parent's child set without disposing it. */
  private _unlinkFromParent(handle: number): void {
    const b = this._branches.get(handle);
    if (!b || !b.parentHandle) return;
    const parent = this._branches.get(b.parentHandle);
    if (parent) parent.children.delete(handle);
  }

  /** One branch teardown: mark disposed and unlink it from its parent. */
  private _disposeBranch(handle: number): void {
    const b = this._branches.get(handle);
    if (!b || b.disposed) return;
    b.disposed = true;
    this._unlinkFromParent(handle);
  }

  _branchPrune(handle: number): void {
    const b = this._branches.get(handle);
    // A stale handle is INERT, mirroring the kernel: `reset_slot` bumps the
    // slot generation ("Prevent ABA") and `BranchStore::get` refuses a handle
    // whose generation no longer matches, so `prune()` returns early. Pruning
    // twice is therefore safe THERE, and this mock must not be stricter than
    // the thing it stands in for.
    if (!b || b.disposed) return;
    // Refund what this branch charged, derived from the same ledger cost
    // calculation evict uses (positions + media rows - evictions above fork).
    const unique = this._mockLedgerLiveCells(b, b.forkHead, b.position);
    this.cellsUsed = Math.max(0, this.cellsUsed - unique);
    this._disposeBranch(handle);
  }

  _branchPruneSubtree(handle: number): void {
    const b = this._branches.get(handle);
    if (!b) return;
    const kids = Array.from(b.children);
    for (const child of kids) {
      this._branchPruneSubtree(child);
    }
    this._branchPrune(handle);
  }

  /** The kernel's fast-forward: its refusals, in its order and words, then the move. */
  _branchFastForward(parentHandle: number, childHandle: number): void {
    const refuse = (why: string): never => { throw new Error(`_branchFastForward: fast_forward: ${why}`); };
    const a = this._branches.get(parentHandle);
    if (!a || a.disposed) refuse('invalid parent handle');
    const p = this._branches.get(childHandle);
    if (!p || p.disposed) refuse('invalid child handle');
    if (p!.parentHandle !== parentHandle) refuse('the child was not forked from this parent');
    if (this._branchChildren(childHandle).length > 0) refuse('the child has children of its own');
    if (p!.poisoned) refuse('the child is poisoned by a failed decode; prune it');
    if (p!.forkHead !== a!.position) refuse('the parent has decoded since the fork');
    if (p!.forkRevision !== a!.revision) refuse('the parent has changed since the fork');
    a!.position = p!.position;
    a!.ledger = copyLedger(p!.ledger);
    a!.maxPosition = p!.maxPosition;
    a!.sampling = p!.sampling;
    a!.sampleFirst = p!.sampleFirst;
    a!.turn = p!.turn ? { ...p!.turn, inherited: false } : undefined;
    a!.revision++;
    this._disposeBranch(childHandle);
  }

  /** Mirror the kernel's ledger cost for [p0, p1) on this mock branch. */
  private _mockLedgerLiveCells(b: BranchState, p0: number, p1: number): number {
    if (p1 <= p0) return 0;
    const media = b.ledger.filter((r) => r.kind === 'media');
    const evicted = b.ledger
      .filter((r) => r.kind === 'evicted' && r.p1 > r.p0)
      .map((r) => [r.p0, r.p1] as [number, number])
      .sort((x, y) => x[0] - y[0] || x[1] - y[1]);
    const merged: Array<[number, number]> = [];
    for (const [a, z] of evicted) {
      if (merged.length > 0 && a <= merged[merged.length - 1][1]) {
        merged[merged.length - 1][1] = Math.max(merged[merged.length - 1][1], z);
      } else {
        merged.push([a, z]);
      }
    }
    const costWithoutEvictions = (a: number, z: number): number => {
      const lo = Math.max(a, b.floor);
      const hi = z;
      if (hi <= lo) return 0;
      let cost = hi - lo;
      for (const rec of media) {
        const s = Math.max(lo, rec.p0);
        const e = Math.min(hi, rec.p1);
        if (e <= s || rec.runs.length === 0) continue;
        cost -= e - s;
        for (const run of rec.runs) {
          if (run.position >= s && run.position < e) cost += run.cells;
        }
      }
      return cost;
    };
    let total = costWithoutEvictions(p0, p1);
    for (const [a, z] of merged) {
      const s = Math.max(a, p0);
      const e = Math.min(z, p1);
      if (e <= s) continue;
      total = Math.max(0, total - costWithoutEvictions(s, e));
    }
    return total;
  }

  /** One layout for both a mock multimodal prefill's charge and its ledger records. */
  private _mockLayout(sep: number[], prompt: string, inputs: MultimodalInput[]): {
    tokensDecoded: number;
    positionAdvance: number;
    maxCellOffset: number;
    media: Array<{ p0: number; p1: number; runs: Array<{ position: number; cells: number }> }>;
  } {
    const parts = prompt.split(MEDIA_MARKER);
    // Each marker-separated fragment is tokenized on its own: rounding the
    // whole prompt once can leave a trailing fragment with no live cell after
    // a media run and make an interior eviction look like a tail eviction.
    const fragmentCells = parts.map(mockTextCells);
    const textCells = fragmentCells.reduce((sum, cells) => sum + cells, 0);
    const media: Array<{ p0: number; p1: number; runs: Array<{ position: number; cells: number }> }> = [];
    let cursor = sep.length;
    let maxCellOffset = sep.length > 0 ? sep.length - 1 : -1;
    let mediaCellsTotal = 0;
    for (let j = 0; j <= inputs.length; j++) {
      const fragment = fragmentCells[j] ?? 0;
      if (fragment > 0) {
        cursor += fragment;
        maxCellOffset = Math.max(maxCellOffset, cursor - 1);
      }
      if (j === inputs.length) break;
      for (const segment of this._mockMediaSegments(inputs[j])) {
        const p0 = cursor;
        if (segment.kind === 'rows') {
          const runs = segment.cells > segment.positions
            ? [{ position: p0, cells: segment.cells }]
            : [];
          media.push({ p0, p1: p0 + segment.positions, runs });
          if (runs.length > 0) {
            maxCellOffset = Math.max(maxCellOffset, p0);
          } else if (segment.positions > 0) {
            maxCellOffset = Math.max(maxCellOffset, p0 + segment.positions - 1);
          }
        } else if (segment.positions > 0) {
          maxCellOffset = Math.max(maxCellOffset, p0 + segment.positions - 1);
        }
        cursor += segment.positions;
        mediaCellsTotal += segment.cells;
      }
    }
    return {
      tokensDecoded: sep.length + textCells + mediaCellsTotal,
      positionAdvance: cursor,
      maxCellOffset,
      media,
    };
  }

  /** Record media ledger entries for a successful mock multimodal prefill from its layout. */
  private _recordMockMedia(b: BranchState, layout: ReturnType<MockSessionContext['_mockLayout']>): void {
    const base = b.position;
    for (const m of layout.media) {
      b.ledger.push({
        kind: 'media',
        p0: base + m.p0,
        p1: base + m.p1,
        runs: m.runs.map((run) => ({ position: base + run.position, cells: run.cells })),
      });
    }
  }

  _branchEvict(handle: number, p0: number, p1: number): void {
    requireBranchHandle(handle, '_branchEvict');
    requireBranchRange(p0, p1, '_branchEvict');
    const refuse = (why: string): never => { throw new Error(`_branchEvict: evict: ${why}`); };
    const b = this._branches.get(handle);
    if (!b || b.disposed) refuse('invalid branch handle');
    if (p0 < 0 || p1 <= p0) refuse('requires p0 >= 0 and p1 > p0');
    if (b!.poisoned) refuse('branch is poisoned by a failed decode; prune it');
    if (this.embeddings) refuse('whole-stream context has no ledger');
    if (p0 < Math.max(b!.forkHead, b!.floor)) refuse('range starts below the branch\'s owned prefix');
    for (const ch of this._branchChildren(handle)) {
      const child = this._branches.get(ch);
      if (child && child.forkHead > p0) refuse('a live child shares cells in the range');
    }
    if (p1 > b!.maxPosition) refuse('range reaches the tail of the sequence');
    const cost = this._mockLedgerLiveCells(b!, p0, p1);
    this.cellsUsed = Math.max(0, this.cellsUsed - cost);
    b!.ledger.push({ kind: 'evicted', p0, p1, runs: [] });
    b!.revision++;
  }

  _branchRevision(handle: number): number {
    const b = this._branches.get(handle);
    return b && !b.disposed ? b.revision : 0;
  }

  _branchLedger(handle: number): BranchLedgerRecord[] {
    const b = this._branches.get(handle);
    if (!b || b.disposed || this.embeddings) return [];
    return copyLedger(b.ledger);
  }

  _branchChildren(handle: number): number[] {
    const b = this._branches.get(handle);
    if (!b) return [];
    return Array.from(b.children).filter(h => {
      const child = this._branches.get(h);
      return child && !child.disposed;
    });
  }

  // ── Scripted turns ───────────────────────────────────────────

  /** The turn a scripted model is writing on a branch, as it stands, or none. */
  scriptedTurn<T = unknown>(handle: number): Readonly<ScriptedTurn<T>> | undefined {
    return this._branches.get(handle)?.turn as Readonly<ScriptedTurn<T>> | undefined;
  }

  /** Begin a turn on a branch: its script, with nothing of it written yet. */
  beginScriptedTurn<T>(handle: number, script: T): void {
    const b = this._branches.get(handle);
    if (!b) throw new Error(`MockSessionContext.beginScriptedTurn: unknown handle ${handle}`);
    b.turn = { script, written: 0, prefilled: false, inherited: false };
  }

  // ── Produce/commit protocol ───────────────────────────────────

  private _sampleToken: (handle: number) => number = () => this.stopToken;

  /**
   * Sample next token. Assign a function to control token production
   * (`ctx._branchSample = () => tokens[i++] ?? ctx.stopToken`); the default
   * always returns stopToken (immediate stop). Every sample counts as a change,
   * as the kernel's does: running the chain may advance its PRNG.
   */
  get _branchSample(): (handle: number) => number {
    return (handle) => { this._changed(handle); return this._sampleToken(handle); };
  }
  set _branchSample(sample: (handle: number) => number) { this._sampleToken = sample; }

  _branchAccept(handle: number, _token: number): void { this._changed(handle); }

  async _storeCommit(handles: number[], tokens: number[]): Promise<void> {
    requireDistinctHandles(handles, '_storeCommit');
    const failure = this.mockCommitError?.(handles, tokens) ?? null;
    if (failure !== null) {
      const { message, rc, partial = false } = typeof failure === 'string' ? { message: failure } : failure;
      // As the native rollback: a failure that left the batch intact (rc 1 or -1, or no
      // decode code) changes nothing; any other rc poisons every branch in the batch.
      const poisons = rc !== undefined && rc !== 1 && rc !== -1;
      for (const h of handles) {
        const b = this._branches.get(h);
        if (poisons && b && !b.disposed) { b.poisoned = true; b.revision++; }
      }
      throw Object.assign(new Error(message), rc !== undefined ? { rc, partial } : {});
    }
    for (const h of handles) {
      const b = this._branches.get(h);
      if (b && !b.disposed) {
        b.position++;
        b.maxPosition = Math.max(b.maxPosition, b.position - 1);
        b.revision++;
        this.cellsUsed++;
        if (b.turn) b.turn = { ...b.turn, written: b.turn.written + 1, prefilled: false, inherited: false };
      }
    }
  }

  async _storePrefill(handles: number[], tokenArrays: number[][]): Promise<void> {
    requireDistinctHandles(handles, '_storePrefill');
    for (let i = 0; i < handles.length; i++) {
      const b = this._branches.get(handles[i]);
      if (b && !b.disposed) {
        b.position += tokenArrays[i].length;
        if (tokenArrays[i].length > 0) b.maxPosition = Math.max(b.maxPosition, b.position - 1);
        b.revision++;
        this.cellsUsed += tokenArrays[i].length;
        if (b.turn && tokenArrays[i].length > 0) b.turn = { ...b.turn, prefilled: true };
      }
    }
  }

  /**
   * Multimodal prefill. Records every call so a test can assert that an
   * ingress routed here rather than down the token rail.
   *
   * Models the property that separates this rail from the token one: an image
   * occupies more KV cells than it advances position (under M-RoPE, cells =
   * rows while position advances by max(nx, ny)). `mockImageCells` and
   * `mockImagePositions` stand in for the projector's geometry, so a test can
   * assert cells and position independently instead of assuming they match.
   */
  readonly multimodalPrefills: Array<{
    handles: number[];
    sepTokens: number[][];
    prompts: string[];
    bitmapCounts: number[];
    inputKinds: Array<Array<MediaKind>>;
    audioLimits: Array<AudioLimits | undefined>;
    /** What the call reported back — the counts a caller must not re-derive. */
    results: MultimodalPrefillResult[];
  }> = [];

  /** Cells one mock image occupies. */
  mockImageCells = 16;
  /** Position advance one mock image costs — deliberately below mockImageCells. */
  mockImagePositions = 4;
  /** Audio advances one position per cell on the linear embedding rail. */
  mockAudioCells = 8;

  async _storePrefillMultimodal(
    handles: number[],
    sepTokens: number[][],
    prompts: string[],
    inputs: MultimodalInput[][],
    audioLimits: Array<AudioLimits | undefined> = [],
  ): Promise<MultimodalPrefillResult[]> {
    // The binding applies the kernel's rule to this rail too, before its worker
    // runs (`_storePrefillMultimodal` → `require_distinct_handles`).
    requireDistinctHandles(handles, '_storePrefillMultimodal');
    const out: MultimodalPrefillResult[] = [];
    this.multimodalPrefills.push({
      handles: [...handles],
      sepTokens: sepTokens.map((s) => [...s]),
      prompts: [...prompts],
      bitmapCounts: inputs.map(batch => batch.filter(input => !isAudio(input)).length),
      inputKinds: inputs.map(batch => batch.map(mediaKind)),
      audioLimits: handles.map((_, i) => audioLimits[i] ? { ...audioLimits[i]! } : undefined),
      results: out,
    });

    for (let i = 0; i < handles.length; i++) {
      // Per-entry failure, the property the native worker guarantees: a bad
      // image reports on ITS OWN result and the cohort keeps going.
      const failure = markerRefusal(prompts[i], inputs[i]) ?? inputs[i].map(videoRefusal).find(Boolean) ?? this.mockMultimodalError?.(prompts[i], inputs[i]) ?? null;
      if (failure) {
        const f = typeof failure === 'string' ? { message: failure } : failure;
        const failed = this._branches.get(handles[i]);
        // As the kernel's walk: a failure after something landed poisons, with or without a decode code.
        if (failed && !leavesBranchIntact(f.rc ?? 1, f.partial === true)) {
          failed.poisoned = true;
          failed.revision++;
        }
        out.push({
          tokensDecoded: 0, positionAdvance: 0, error: f.message,
          ...(f.rc !== undefined ? { rc: f.rc, partial: f.partial === true } : {}),
        });
        continue;
      }
      const layout = this._mockLayout(sepTokens[i], prompts[i], inputs[i]);
      const { tokensDecoded, positionAdvance } = layout;

      const b = this._branches.get(handles[i]);
      if (b && !b.disposed) {
        const base = b.position;
        this._recordMockMedia(b, layout);
        b.position += positionAdvance;
        if (layout.maxCellOffset >= 0) {
          b.maxPosition = Math.max(b.maxPosition, base + layout.maxCellOffset);
        }
        b.revision++;
        this.cellsUsed += tokensDecoded;
        if (b.turn && positionAdvance > 0) b.turn = { ...b.turn, prefilled: true };
      }
      out.push({ tokensDecoded, positionAdvance });
    }
    return out;
  }

  /** Fail selected cohort entries. Returns a message (optionally with the
   *  llama_decode rc and partial flag, as the native worker attaches them) to fail that entry,
   *  null to let it through — lets a test drive the one-bad-image-among-
   *  siblings case and the rc-classified self-healing ladder. */
  mockMultimodalError?: (
    prompt: string,
    inputs: MultimodalInput[],
  ) => string | { message: string; rc?: number; partial?: boolean } | null;

  /** Fail a batched commit. Returns a message (optionally with the llama_decode rc, as
   *  the native worker attaches it) to fail the whole batch, null to let it through.
   *  A failure with rc 1 or -1 restores every branch, as the native rollback does;
   *  any other rc poisons them. */
  mockCommitError?: (
    handles: number[],
    tokens: number[],
  ) => string | { message: string; rc?: number; partial?: boolean } | null;


  /** Frames fused per chunk in a video; 2 stands in for a Qwen-VL projector, 1 for one without temporal merge. */
  mockVideoFrameMerge = 2;

  /** Ordered media segments: image/audio are one rows segment; a video lays
   *  out its frames and timeline text in order, mirroring mtmd's video_layout
   *  (a timestamp crossing after the first frame at or past each interval takes
   *  notes whose atMs is at or before that frame; remaining notes close the
   *  video). Text breaks frame merging, and each frame chunk gets its own
   *  positions and runs instead of collapsing the input into one run. */
  private _mockMediaSegments(input: MultimodalInput): Array<{ kind: 'rows' | 'text'; cells: number; positions: number }> {
    if (isAudio(input)) {
      return [{ kind: 'rows', cells: this.mockAudioCells, positions: this.mockAudioCells }];
    }
    if (input instanceof Uint8Array || input.kind !== 'video') {
      return [{ kind: 'rows', cells: this.mockImageCells, positions: this.mockImagePositions }];
    }
    const segments: Array<{ kind: 'rows' | 'text'; cells: number; positions: number }> = [];
    // mtmd's video_layout always emits the "Video:" header before the frames.
    mockTextCells('Video:') > 0 && segments.push({ kind: 'text', cells: mockTextCells('Video:'), positions: mockTextCells('Video:') });
    const notes = [...(input.notes ?? [])].sort((a, b) => a.atMs - b.atMs);
    let nextNote = 0;
    const notesUntil = (stop: (note: { atMs: number }) => boolean): string => {
      let text = '';
      while (nextNote < notes.length && stop(notes[nextNote])) text += notes[nextNote++].text;
      return text;
    };
    const pushText = (text: string): void => {
      const cells = mockTextCells(text);
      if (cells > 0) segments.push({ kind: 'text', cells, positions: cells });
    };
    let pendingFrames = 0;
    const flushFrames = (): void => {
      while (pendingFrames > 0) {
        const frames = Math.min(pendingFrames, this.mockVideoFrameMerge);
        pendingFrames -= frames;
        segments.push({ kind: 'rows', cells: this.mockImageCells, positions: this.mockImagePositions });
      }
    };
    const interval = input.timestampIntervalMs ?? 5000;
    let nextTimestamp = interval > 0 && input.timestampsMs.length > 0 ? input.timestampsMs[0] : null;
    for (let i = 0; i < input.frames.length; i++) {
      pendingFrames++;
      const t = input.timestampsMs[i];
      if (nextTimestamp !== null && t >= nextTimestamp) {
        flushFrames();
        pushText(mockVideoTimestampText(t) + notesUntil((note) => note.atMs <= t));
        nextTimestamp = nextTimestamp > Number.MAX_SAFE_INTEGER - interval ? null : nextTimestamp + interval;
      }
    }
    flushFrames();
    pushText(notesUntil(() => true));
    return segments;
  }

  async _cellsMultimodal(
    sepTokens: number[],
    prompt: string,
    inputs: MultimodalInput[],
    _audioLimits?: AudioLimits,
  ): Promise<number> {
    // The kernel prices by laying the input out, so what prefill refuses cannot be priced either.
    const refusal = markerRefusal(prompt, inputs) ?? inputs.map(videoRefusal).find(Boolean);
    if (refusal) throw new Error(refusal);
    return this._mockLayout(sepTokens, prompt, inputs).tokensDecoded + (this.embeddings ? this.mockSpecialTokens : 0);
  }

  /** The model's own special tokens an embedding context frames an input with (BOS and EOS). */
  mockSpecialTokens = 2;

  /** Every multimodal input embedded, with what it cost, so a test can assert what an embedder sent. */
  readonly multimodalEncodes: Array<{ prompt: string; inputKinds: MediaKind[]; cells: number }> = [];

  /** As the binding: only an embedding context with a projector embeds media, refused before any work; an
   *  input larger than one dispatch rejects with nothing run, as the kernel's whole placement does. */
  encodeMultimodal(prompt: string, inputs: MultimodalInput[], audioLimits?: AudioLimits): Promise<void> {
    if (!this.embeddings || !(this.supportsVision() || this.supportsAudio())) {
      throw new Error('encodeMultimodal requires an embedding context with a projector; pass embeddings: true and mmprojPath to createContext');
    }
    const mismatch = markerRefusal(prompt, inputs);
    if (mismatch) throw new Error(mismatch);
    return (async () => {
      const cells = await this._cellsMultimodal([], prompt, inputs, audioLimits);
      if (cells > this.nBatch) {
        throw new Error(`decode::segments - a stream of ${cells} entries must go in one dispatch on this context, which holds ${this.nBatch}`);
      }
      this.multimodalEncodes.push({ prompt, inputKinds: inputs.map(mediaKind), cells });
    })();
  }

  /** Whether the mock stands in for a vision-capable projector. */
  mockSupportsVision = true;
  supportsVision(): boolean { return this.mockSupportsVision; }
  /** Zero stands in for a projector without audio support. */
  mockAudioSampleRate = 0;
  supportsAudio(): boolean { return this.mockAudioSampleRate > 0; }
  audioSampleRate(): number { return this.mockAudioSampleRate; }

  _storeMergeLogits(dstHandle: number, _srcHandles: number[], _alpha: number): void {
    this._changed(dstHandle);
  }

  // ── Branch state accessors ────────────────────────────────────

  _branchGetPosition(handle: number): number {
    return this._branches.get(handle)?.position ?? 0;
  }

  _branchGetPerplexity(_handle: number): number { return 1.0; }
  _branchGetSamplingPerplexity(_handle: number): number { return 1.0; }
  _branchModelEntropy(_handle: number, _base?: string): number { return 0.5; }
  _branchModelSurprisal(_handle: number, _token: number, _base?: string): number { return 1.0; }
  _branchGetLogits(_handle: number): Float32Array { return new Float32Array(1); }

  /**
   * The two logits `Rerank` reads per leaf (`logit(yes)`, `logit(no)`), consumed
   * in call order so a test can shape a smoke-test gap.
   *
   * Default: first read scores +3.0, second −1.0 → a gap of 4.0. That lets a
   * test assert a `minGap` BELOW it passes and one ABOVE it fails, which is the
   * only way to prove a custom `minGap` is actually threaded rather than
   * defaulted.
   */
  logitsSequence: Array<[number, number]> = [[3.0, 0.0], [0.0, 1.0]];
  private _logitsAtCall = 0;

  _branchLogitsAt(_handle: number, _indices: Int32Array): Float32Array {
    const v = this.logitsSequence[this._logitsAtCall % this.logitsSequence.length];
    this._logitsAtCall++;
    return new Float32Array(v);
  }

  /** Every `formatChat` payload, so a test can assert what reached the prompt. */
  formatChatCalls: string[] = [];
  _branchSetLogits(handle: number, _logits: Float32Array): void { this._changed(handle); }

  _branchForkHead(handle: number): number {
    return this._branches.get(handle)?.forkHead ?? 0;
  }

  _branchParent(handle: number): number {
    return this._branches.get(handle)?.parentHandle ?? 0;
  }

  _branchIsLeaf(handle: number): boolean {
    return this._branchChildren(handle).length === 0;
  }

  _branchIsActive(handle: number): boolean {
    const b = this._branches.get(handle);
    return b ? !b.disposed : false;
  }

  // ── KV pressure ───────────────────────────────────────────────

  _storeKvPressure(): { nCtx: number; cellsUsed: number; remaining: number } {
    return {
      nCtx: this.nCtx,
      cellsUsed: this.cellsUsed,
      remaining: this.nCtx - this.cellsUsed,
    };
  }

  _storeRetainOnly(handle: number): void {
    const winner = this._branches.get(handle);
    if (!winner || winner.disposed) throw new Error('retainOnly: invalid winner handle');
    for (const [h, b] of this._branches) {
      if (h === handle || b.disposed) continue;
      this._disposeBranch(h);
    }
    this._unlinkFromParent(handle);
    winner.parentHandle = 0;
    winner.forkHead = 0;
    winner.children.clear();
    winner.revision++;
    this.cellsUsed = this._mockLedgerLiveCells(winner, winner.floor, winner.position);
  }
  /** Vacant sequences: the budget less the live branches; unbudgeted ⇒ effectively unbounded. */
  _storeAvailable(): number { return this.nSeqMax === undefined ? Number.MAX_SAFE_INTEGER : Math.max(0, this.nSeqMax - this._live()); }

  // ── Sampler / grammar: no tokens change, but each counts as a change exactly when the kernel's does ──

  _branchSamplerChainReseed(handle: number, _seed: number): void {
    const b = this._branches.get(handle);
    if (b && samples(b.sampling)) this._changed(handle);
  }
  _branchSetSamplerParams(handle: number, params: SamplingParams): void {
    const b = this._branches.get(handle);
    const next = samplingOf(params);
    if (!b || next === b.sampling) return;   // the kernel memoizes the same parameters
    b.sampling = next;
    this._changed(handle);
  }
  _branchSetGrammar(handle: number, _grammar: string): void { this._changed(handle); }
  _branchSetGrammarLazy(handle: number, _grammar: string, _patterns: string[], _tokens: number[]): void { this._changed(handle); }
  _branchSetGrammarOrder(handle: number, sampleFirst: boolean): void {
    const b = this._branches.get(handle);
    if (!b || b.sampleFirst === sampleFirst) return;
    b.sampleFirst = sampleFirst;
    this._changed(handle);
  }
  _branchSetLogitBias(handle: number, _biases: Array<{ token: number; bias: number }>): void { this._changed(handle); }
  _branchClearLogitBias(handle: number): void { this._changed(handle); }
  _branchSteer(_handle: number, _biases: Array<{ token: number; bias: number }>): void {}
  _branchClearSteer(_handle: number): void {}

  // ── Token utilities ───────────────────────────────────────────

  isStopToken(token: number): boolean { return token === this.stopToken; }
  tokenToText(token: number): string { return `t${token}`; }
  tokenToBytes(token: number): Uint8Array { return new TextEncoder().encode(this.tokenToText(token)); }
  getEogToken(): number { return this.stopToken; }
  getTurnSeparator(): number[] { return [0]; }

  // ── Tokenization ──────────────────────────────────────────────

  /** Every `tokenize` payload, so a test can assert how a prompt was segmented. */
  tokenizeCalls: string[] = [];

  tokenizeSync(text: string, _addSpecial?: boolean): number[] {
    this.tokenizeCalls.push(text);
    const len = Math.max(1, Math.ceil(text.length / 4));
    return Array.from({ length: len }, (_, i) => i + 1);
  }

  async tokenize(text: string, addSpecial?: boolean): Promise<number[]> {
    return this.tokenizeSync(text, addSpecial);
  }

  async detokenize(_tokens: number[]): Promise<string> {
    return 'detokenized';
  }

  // ── Chat formatting ───────────────────────────────────────────

  formatChatSync(msgs: string, _opts?: FormatChatOptions | string): FormattedChatResult {
    this.formatChatCalls.push(msgs);
    return {
      prompt: `<formatted>${msgs}</formatted>`,
      format: 2 as ChatFormat, // >1 to pass tool-calling support check
      reasoningFormat: 0,
      generationPrompt: '',
      parser: {} as ChatParser,
      grammar: '',
      grammarLazy: false,
      grammarTriggers: [],
      stopTokens: [],
      preservedTokens: [],
      // The scripted model is not a thinking one: its turns are whatever a scenario wrote, and `parseChatOutput`
      // hands them back as content. A scenario that needs reasoning tags overrides this.
      supportsThinking: false,
      thinkingStartTag: '',
      thinkingEndTags: [],
    };
  }

  async formatChat(msgs: string, opts?: FormatChatOptions | string): Promise<FormattedChatResult> {
    return this.formatChatSync(msgs, opts);
  }

  parseChatOutput(output: string, _format: ChatFormat, _opts?: ParseChatOutputOptions): ParseChatOutputResult {
    return {
      content: output || '',
      reasoningContent: '',
      toolCalls: [],
    };
  }

  async jsonSchemaToGrammar(_schema: string): Promise<string> { return '{}'; }
  jsonSchemaToGrammarSync(_schema: string): string { return '{}'; }
  async validateChatTemplate(_template: string): Promise<boolean> { return true; }

  // ── Embeddings (stubs) ────────────────────────────────────────

  async encode(_tokens: number[]): Promise<void> {}
  getEmbeddings(_normalize?: boolean): Float32Array { return new Float32Array(0); }
  getEmbeddingDimension(): number { return 0; }
  hasPooling(): boolean { return this.embeddings; }

  // ── KV cache operations (stubs) ───────────────────────────────

  kvCacheSize(_seqId?: number): number { return 0; }
  kvSeqPosMax(_seqId: number): number { return 0; }
  async kvCacheRemove(_seqId: number, _start: number, _end: number): Promise<void> {}
  async kvCacheClear(): Promise<void> {}
  kvSeqCopy(_src: number, _dst: number, _p0?: number, _p1?: number): void {}
  kvSeqKeep(_seqId: number): void {}
  async kvCacheSave(_seqId?: number): Promise<Buffer> { return Buffer.alloc(0); }
  async kvCacheLoad(_seqId: number, _state: Buffer): Promise<void> {}
  async kvCacheWriteFile(_seqId: number, _path: string, _tokens: number[]): Promise<number> { return 0; }
  async kvCacheReadFile(_seqId: number, _path: string): Promise<{ tokens: number[]; bytesRead: number }> {
    return { tokens: [], bytesRead: 0 };
  }
  async clearAndReseed(_sinks: number[], _tail: number[]): Promise<void> {}

  // ── Lifecycle ─────────────────────────────────────────────────

  /** Times `dispose()` was called, so ownership can be asserted. */
  disposeCount = 0;
  private freed?: Promise<void>;

  /** The binding's promise: one, resolved once freed, and the mock holds no work in flight, so at once. It does
   *  not refuse later calls; a test of what follows a dispose fakes the binding's refusal itself. */
  dispose(): Promise<void> {
    this.disposeCount++;
    return (this.freed ??= Promise.resolve());
  }

  // ── Scoring (stub) ────────────────────────────────────────────

  async _scoreGroup(_tokenArrays: number[][]): Promise<Float32Array[]> { return []; }

  // Unused by Branch but required by the interface
  _branchPrefill(_handle: number, _tokens: number[]): Promise<void> {
    return Promise.resolve();
  }
}

/**
 * Pre-wired SDK test environment.
 *
 * Returns real {@link Branch}, {@link BranchStore}, and {@link Session}
 * backed by a {@link MockSessionContext}. Override methods on `ctx` to
 * control behavior (e.g. `ctx._branchSample`, `ctx.parseChatOutput`).
 *
 * @example
 * ```typescript
 * const { ctx, store, session, root } = createMockSdk({ nCtx: 8192 });
 * const child = root.forkSync();
 * // override what "model" produces
 * let i = 0;
 * const tokens = [1, 2, 3, ctx.stopToken];
 * ctx._branchSample = () => tokens[i++] ?? ctx.stopToken;
 * ```
 *
 * @category Testing
 */
export interface MockSdk {
  ctx: MockSessionContext;
  store: BranchStore;
  session: Session;
  /** Root branch at position 0, ready for forking */
  root: Branch;
}

export function createMockSdk(opts?: MockSessionContextOpts): MockSdk {
  const ctx = new MockSessionContext(opts);
  const store = new BranchStore(ctx);
  const session = new Session({ ctx, store });
  const root = Branch.create(ctx, 0);
  return { ctx, store, session, root };
}
