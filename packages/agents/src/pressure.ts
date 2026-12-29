import type { SessionContext } from '@lloyal-labs/sdk';
import type { PressureThresholds } from './types';
import { fits } from './admission';

/** What the store reports: `{ nCtx, cellsUsed, remaining }`, `remaining = nCtx - cellsUsed`. */
type KvReading = { nCtx: number; cellsUsed: number; remaining: number; nBatch?: number };

/** Resolve policy thresholds once: the defaults and the optional fields live here. */
export function resolvePressureThresholds(opts?: PressureThresholds): Required<PressureThresholds> {
  return {
    softLimit: opts?.softLimit ?? ContextPressure.DEFAULT_SOFT_LIMIT,
    hardLimit: opts?.hardLimit ?? ContextPressure.DEFAULT_HARD_LIMIT,
    foregroundReserve: opts?.foregroundReserve ?? 0,
  };
}

/**
 * Immutable KV budget snapshot — a VALUE the scheduler decides against.
 *
 * The pool samples it once per tick (`TickState.pressure`) and derives the
 * post-admission value arithmetically with {@link minus}; effect records read
 * the store again at landing time. Either way a snapshot never changes after
 * it is taken, so every decision made against one is order-independent.
 *
 * Created from `SessionContext._storeKvPressure()` which returns
 * `{ nCtx, cellsUsed, remaining }` where `remaining = nCtx - cellsUsed`.
 * `cellsUsed` tracks unique KV cells per branch — incremented on
 * `decode_each` / `decode_scatter`, decremented on release by
 * `position - fork_head` (unique cells above the fork point), reset on
 * bulk ops like `retainOnly` and `drain`.
 *
 * Two policy lines and one physical line partition `remaining`:
 *
 * ```
 * ┌──────────────────────────────────────────────────────┐
 * │                    nCtx                              │
 * │  ┌──────────┬───────────────────┬──────────────────┐ │
 * │  │cellsUsed │    headroom > 0   │    softLimit     │ │
 * │  │ (in use) │   (new work OK)   │    (reserved)    │ │
 * │  └──────────┴───────────────────┴──────────────────┘ │
 * │              ◄── remaining ──►  │                    │
 * │                                 │                    │
 * │  headroom = remaining - softLimit   (working: nudge)│
 * │  foregroundHeadroom = min(remaining - hardLimit,      │
 * │                 headroom + foregroundReserve)       │
 * │  critical = remaining < hardLimit   (working: kill) │
 * │  room     = remaining - floor       (a report's room)│
 * └──────────────────────────────────────────────────────┘
 * ```
 *
 * Working turns live above the two policy lines; a report lives above the
 * floor. The lines are the policy's; the floor is the context's.
 *
 * - **headroom > 0** — room for new work (tool results, generation)
 * - **headroom ≤ 0** — over budget. Admission defers tool results, the
 *   policy hard-cuts non-terminal tool calls. Terminal tools still pass.
 * - **critical** — remaining below hardLimit. A working turn is dropped
 *   before it samples again; its report is written from the room.
 * - **room** — what a recovery report may spend: everything above the
 *   decode workspace the next batch needs. A report is admitted, sized and
 *   finished against it; no policy line enters that arithmetic.
 *
 * @category Agents
 */
export class ContextPressure {
  /** Default softLimit: 1024 tokens reserved for downstream work */
  static readonly DEFAULT_SOFT_LIMIT = 1024;
  /**
   * Default hardLimit: 512 tokens — matches llama.cpp's default `n_batch`.
   * The pool validates at startup that `hardLimit >= nBatch`; the default
   * is sized to satisfy the invariant for the default llama.cpp context.
   * Recovery fits within the `hardLimit` reserve.
   */
  static readonly DEFAULT_HARD_LIMIT = 512;
  /**
   * The batch size assumed when the context does not report one (an older
   * binding, a reading taken without one): llama.cpp's default. The floor is
   * the context's own `nBatch` wherever it is known. Pool startup validates
   * `pressureThresholds.hardLimit >= floor`, so the kill line for working
   * turns never sits below the decode workspace the next batch needs.
   */
  static readonly ASSUMED_N_BATCH = 512;

  /** Total KV cache capacity, in CELLS. 0 when no context limit.
   *
   *  Not positions — the two diverge on the embedding rail. Under M-RoPE an
   *  image occupies far more cells than it advances position (measured on
   *  Qwen3.5: 564 cells for 32 positions, ~18x), so budgeting from a branch's
   *  position would under-count an image by that factor. Every number on this
   *  class is cells, and `cellsUsed` is what the cache actually reports. */
  readonly nCtx: number;
  /** The decode workspace the next batch needs: the context's batch size. */
  readonly nBatch: number;
  /** KV cells currently in use: grows on every prefill and commit, shrinks
   *  when a branch is released (the prune pass, a discarded fork, teardown). */
  readonly cellsUsed: number;
  /**
   * KV slots remaining (`nCtx - cellsUsed`).
   * Infinity when nCtx ≤ 0 (no context limit).
   */
  readonly remaining: number;
  /** Remaining KV floor — tokens reserved for downstream work */
  get softLimit(): number { return this.thresholds.softLimit; }
  /** Crash-prevention floor — agents killed when remaining drops below */
  get hardLimit(): number { return this.thresholds.hardLimit; }
  /** See {@link PressureThresholds.foregroundReserve}. */
  get foregroundReserve(): number { return this.thresholds.foregroundReserve; }
  private readonly thresholds: Required<PressureThresholds>;

  /** Sample the store now (`ctx`), or freeze a reading that was already taken. */
  constructor(source: SessionContext | KvReading, opts?: PressureThresholds) {
    const p: KvReading = typeof (source as SessionContext)._storeKvPressure === 'function'
      ? (source as SessionContext)._storeKvPressure()
      : (source as KvReading);
    this.nCtx = p.nCtx;
    this.nBatch = (source as SessionContext).nBatch ?? p.nBatch ?? ContextPressure.ASSUMED_N_BATCH;
    this.cellsUsed = p.cellsUsed;
    this.remaining = p.nCtx <= 0 ? Infinity : p.remaining;
    this.thresholds = resolvePressureThresholds(opts);
  }

  /**
   * The snapshot after `cells` more cells are spent. The scheduler derives the
   * post-admission value from its own ledger instead of reading the store
   * again mid-decision; the thresholds ride along. The ledger only spends —
   * refunds come from the store at the next sample, never from arithmetic
   * here — and `remaining` clamps at zero the way the kernel's `KvPressure`
   * does, so a derived snapshot keeps every invariant a sampled one has.
   */
  minus(cells: number): ContextPressure {
    if (!(cells >= 0)) throw new Error(`ContextPressure.minus: cells must be non-negative, got ${cells}`);
    const cellsUsed = this.cellsUsed + cells;
    return new ContextPressure(
      { nCtx: this.nCtx, cellsUsed, remaining: Math.max(0, this.nCtx - cellsUsed), nBatch: this.nBatch },
      this.thresholds,
    );
  }

  /**
   * Tokens available for new work: `remaining - softLimit`.
   * Positive means room to accept tool results or continue generating.
   * Negative means over budget — admission defers, the policy hard-cuts.
   */
  get headroom(): number { return this.remaining - this.softLimit; }

  /** Cells a foreground spine mutation may spend: ordinary headroom plus the foreground reserve,
   *  capped by the hard floor. */
  get foregroundHeadroom(): number {
    return Math.min(this.remaining - this.hardLimit, this.headroom + this.foregroundReserve);
  }

  /** `remaining < hardLimit` — a working turn must not sample again. */
  get critical(): boolean { return this.remaining < this.hardLimit; }

  /** The decode workspace the next batch needs: the one physical line. */
  get floor(): number { return this.nBatch; }

  /**
   * Cells a recovery report may spend: `remaining - floor`. The hard reserve
   * is the report's to write into; only the floor is not. Infinity without a
   * context limit; negative once the cache is below the floor.
   */
  get room(): number { return this.remaining - this.floor; }

  /** Can `tokenCount` tokens fit while staying above softLimit? */
  canFit(tokenCount: number): boolean { return fits(tokenCount, this.headroom); }

  /**
   * KV available as 0–100 integer. Single source of truth for the
   * percentage shown to agents (`contextAvailablePercent`), recorded
   * on tool history (`contextAfterPercent`), and used by
   * `policy.shouldExplore()`.
   */
  get percentAvailable(): number {
    return this.nCtx > 0
      ? Math.max(0, Math.round((this.remaining / this.nCtx) * 100))
      : 100;
  }
}

/** An unlimited context reads `remaining`/`headroom` as Infinity, which JSON
 *  cannot carry — the trace declares those fields nullable. */
export function finiteOrNull(x: number): number | null {
  return Number.isFinite(x) ? x : null;
}

/** The four-field pressure record several trace events carry. */
export function pressureRecord(p: ContextPressure): {
  remaining: number | null; cellsUsed: number; nCtx: number; headroom: number | null;
} {
  return {
    remaining: finiteOrNull(p.remaining), cellsUsed: p.cellsUsed,
    nCtx: p.nCtx, headroom: finiteOrNull(p.headroom),
  };
}
