import type { SessionContext, MultimodalInput, AudioLimits } from './types';

/**
 * The media marker — one per media input in a prompt
 *
 * mtmd's literal placeholder: the native tokenizer splits the templated
 * prompt on this marker and replaces each occurrence with that input's
 * encoded rows. Injected as a `media_marker` content part (the chat
 * layer's native part type — never spliced into a content string).
 *
 * @category Agents
 */
export const MEDIA_MARKER = '<__media__>';

/** Defang a literal media marker in model-visible text. The native layer
 *  splits the rendered prompt on EVERY literal occurrence, so text that
 *  happens to contain the marker would desynchronize markers and bitmaps —
 *  more markers than inputs fails the prefill; an off-by-one mispairs them.
 *  Applied wherever text enters a multimodal prompt. */
const defangMarker = (text: string): string => text.split(MEDIA_MARKER).join('<media>');

/**
 * What a projector input is: bare bytes are an image.
 *
 * @category Agents
 */
export const mediaKind = (input: MultimodalInput): 'image' | 'audio' | 'video' => (input instanceof Uint8Array ? 'image' : input.kind);

/**
 * Chat content carrying one media marker per input
 *
 * The ONE place `media_marker` parts are emitted. Every ingress — a user turn,
 * a spine header, a tool result — renders its text through this, so the marker
 * grammar cannot drift between them.
 *
 * Returns the bare string when there are no inputs, so a caller can route text
 * and multimodal content through the same expression without branching.
 *
 * Structured parts, never string splicing: `media_marker` is the chat layer's
 * native part type, and the part-joiner owns newline hygiene around markers.
 *
 * @param text - The message text the markers follow
 * @param inputs - One marker is emitted per entry; bytes are not read here
 *
 * @category Agents
 */
export function mediaContent(
  text: string,
  inputs: readonly MultimodalInput[],
): string | Array<{ type: string; text: string }> {
  if (inputs.length === 0) return text;
  return [
    { type: 'text', text: defangMarker(text) },
    ...inputs.map(() => ({ type: 'media_marker', text: MEDIA_MARKER })),
  ];
}

/**
 * A multimodal turn delta — the string-stage counterpart of a token delta
 *
 * Token deltas end at `number[]` because JS owns tokenization on the text
 * path. On the multimodal path mtmd owns tokenization, so the delta stops
 * at the string stage: sep tokens + the templated prompt (markers embedded)
 * + the media bytes, ready for {@link Branch.prefillMultimodal}.
 *
 * @category Agents
 */
export interface MultimodalDelta {
  /** Turn separator tokens (decoded ahead of the prompt) */
  sep: number[];
  /** Templated prompt containing one {@link MEDIA_MARKER} per input */
  prompt: string;
  /** Owned media bytes in marker order. Bare byte arrays retain image semantics. */
  bitmaps: MultimodalInput[];
  /** Required for audio; used unchanged by measurement and prefill. */
  audioLimits?: AudioLimits;
}

/** Own both bytes and descriptors so caller mutations cannot change admitted content. */
export function snapshotMultimodalInput(input: MultimodalInput): MultimodalInput {
  if (input instanceof Uint8Array) return snapshotBytes(input);
  if (input.kind !== 'video') return { kind: input.kind, bytes: snapshotBytes(input.bytes) };
  return {
    kind: 'video',
    frames: input.frames.map(snapshotBytes),
    timestampsMs: [...input.timestampsMs],
    ...(input.timestampIntervalMs !== undefined ? { timestampIntervalMs: input.timestampIntervalMs } : {}),
    ...(input.notes ? { notes: input.notes.map(({ atMs, text }) => ({ atMs, text })) } : {}),
  };
}

/**
 * The one batch audio admission rule: every audio input needs valid bytes and
 * a positive aggregate byte budget, checked before any input is copied.
 */
export function assertAudioAdmission(inputs: readonly MultimodalInput[], audioLimits?: AudioLimits): void {
  const recordings: Uint8Array[] = [];
  for (const input of inputs) {
    if (input instanceof Uint8Array || input.kind !== 'audio') continue;
    if (!(input.bytes instanceof Uint8Array)) throw new TypeError('Media bytes must be a Uint8Array or Buffer');
    recordings.push(input.bytes);
  }
  if (recordings.length === 0) return;
  if (!audioLimits || !Number.isSafeInteger(audioLimits.maxBytes) || audioLimits.maxBytes <= 0) {
    throw new RangeError('Audio requires a positive safe-integer byte limit');
  }
  const bytes = recordings.reduce((sum, recording) => sum + recording.byteLength, 0);
  if (bytes > audioLimits.maxBytes) throw new RangeError('Audio exceeds the aggregate byte limit');
}

function snapshotBytes(bytes: Uint8Array): Uint8Array {
  if (!(bytes instanceof Uint8Array)) throw new TypeError('Media bytes must be a Uint8Array or Buffer');
  return new Uint8Array(bytes);
}

function multimodalDelta(sep: number[], prompt: string, inputs: readonly MultimodalInput[], audioLimits?: AudioLimits): MultimodalDelta {
  // Bound the owned copy here; decoded-sample admission remains native.
  assertAudioAdmission(inputs, audioLimits);
  return {
    sep, prompt, bitmaps: inputs.map(snapshotMultimodalInput),
    ...(audioLimits ? { audioLimits: { ...audioLimits } } : {}),
  };
}

export interface MultimodalDeltaOpts extends DeltaOpts {
  /** Aggregate audio admission budgets for this prompt. */
  audioLimits?: AudioLimits;
}

/** The multimodal user-turn delta extends both the multimodal and user-turn options. */
export interface UserMultimodalDeltaOpts extends MultimodalDeltaOpts, UserDeltaOpts {}

/**
 * Options common to all delta builders.
 *
 * `enableThinking` controls whether the chat template delimits `<think>`
 * blocks. Despite its name, the flag is about template parsing, not about
 * whether the model reasons: many models (Qwen3 family) emit thinking
 * tokens regardless. Setting it `true` gives the template's generation
 * prompt the `<think>\n` prefix those models expect, so their thoughts
 * are correctly delimited and `parseChatOutput` can extract them from
 * visible response. Setting it `false` tells the template to omit think
 * tokens — appropriate when the downstream agent is expected not to think.
 *
 * **Default: undefined** — the delta builder does NOT pass the flag to
 * `formatChatSync`, and the native template chooses (typically `true`).
 * Callers who want `false` must pass it explicitly.
 *
 * This preserves compatibility with thinking-capable models. Hardcoding
 * `false` at the delta-builder layer caused tool-result prefills to corrupt
 * the KV cache for Qwen3-style models: the template omitted the think
 * generation prompt, the model still emitted think tokens, and those
 * tokens leaked into raw output.
 *
 * @category Agents
 */
export interface DeltaOpts {
  enableThinking?: boolean;
}

/** Options shared by both user-turn delta builders. */
export interface UserDeltaOpts extends DeltaOpts {
  tools?: string;
  system?: string;
  /** Render a closed user turn: ignore system content, suppress the template's default system block, and omit the generation prompt. */
  closed?: boolean;
}

/** One user-turn rendering rule: message shape and format options for open or closed turns. */
function userTurnRequest(
  userContent: string | Array<{ type: string; text: string }>,
  systemContent: string,
  opts: UserDeltaOpts,
): { messagesJson: string; fmtOpts: Record<string, unknown>; generationPrompt: (fromTemplate: string) => string } {
  const fmtOpts: Record<string, unknown> = {};
  if (opts.tools) fmtOpts.tools = opts.tools;
  if (opts.enableThinking !== undefined) fmtOpts.enableThinking = opts.enableThinking;
  // A closed turn keeps the leading empty system message on purpose: templates
  // such as Qwen2.5 inject a default system block when the system message is
  // absent, while liblloyal strips an empty system prefix. Ignoring opts.system
  // and preserving that message suppresses the default without hardcoding a
  // model-specific format.
  const messages = [
    { role: 'system', content: opts.closed ? '' : systemContent },
    { role: 'user', content: userContent },
  ];
  if (opts.closed) fmtOpts.addGenerationPrompt = false;
  return {
    messagesJson: JSON.stringify(messages),
    fmtOpts,
    generationPrompt: (fromTemplate) => (opts.closed ? '' : fromTemplate),
  };
}

/**
 * Build a token delta for a user turn
 *
 * Composes `getTurnSeparator()` + `formatChatSync()` + `tokenizeSync()` into a
 * single token array suitable for `branch.prefill()`. Usable with any
 * branch — not tied to {@link Session}'s trunk.
 *
 * This is the canonical way to build a user-turn delta for warm prefill
 * in multi-turn conversations.
 *
 * @param ctx - Active session context
 * @param content - User message content
 * @param opts - Optional tools JSON for tool-aware formatting, an optional
 *   `system` message to lead the turn (default empty), + the thinking flag
 * @returns The tokens ready for `branch.prefill()`, and the `generationPrompt`
 *   this turn was shaped with — what its output must later be PARSED against.
 *   `enableThinking` changes that prompt, so a caller that parses the answer
 *   and derives the prompt separately describes a turn it did not build.
 *
 * @category Agents
 */
export function buildUserDelta(
  ctx: SessionContext,
  content: string,
  opts: UserDeltaOpts = {}
): { tokens: number[]; generationPrompt: string } {
  const sep = ctx.getTurnSeparator();
  const request = userTurnRequest(content, opts.system ?? '', opts);
  const formatted = ctx.formatChatSync(request.messagesJson, request.fmtOpts);
  const delta = ctx.tokenizeSync(formatted.prompt, false);
  return {
    tokens: [...sep, ...delta],
    generationPrompt: request.generationPrompt(formatted.generationPrompt),
  };
}

/**
 * Build a multimodal delta for a user turn with media
 *
 * The multimodal counterpart of {@link buildUserDelta}: same composition,
 * same options, but the user content carries one `media_marker` part per
 * input and the delta stops at the string stage (mtmd owns tokenization —
 * tokenizing the prompt here would double-tokenize).
 *
 * @param ctx - Active session context (created with `mmprojPath`)
 * @param content - User message text
 * @param inputs - Typed media or legacy image bytes, one marker per input
 * @param opts - Chat formatting options and aggregate audio limits
 * @returns Delta ready for {@link Branch.prefillMultimodal}
 *
 * @category Agents
 */
export function buildUserDeltaMultimodal(
  ctx: SessionContext,
  content: string,
  inputs: readonly MultimodalInput[],
  opts: UserMultimodalDeltaOpts = {}
): MultimodalDelta {
  const sep = ctx.getTurnSeparator();
  // Defanged even with zero inputs: this delta always lands via the
  // multimodal prefill, whose native splitter sees the whole prompt —
  // system content included.
  const userContent = mediaContent(defangMarker(content), inputs);
  const { messagesJson, fmtOpts } = userTurnRequest(userContent, defangMarker(opts.system ?? ''), opts);
  const { prompt } = ctx.formatChatSync(messagesJson, fmtOpts);
  return multimodalDelta(sep, prompt, inputs, opts.audioLimits);
}

/**
 * Build a token delta for an assistant turn
 *
 * Composes `getTurnSeparator()` + `formatChatSync()` + `tokenizeSync()` into a
 * single token array suitable for `branch.prefill()`. The assistant-side
 * counterpart of {@link buildUserDelta}: writes only an assistant turn into
 * the conversation, no user message, no generation prompt suffix.
 *
 * Used when a half-turn pattern is needed — e.g. the consumer prefilled a
 * user turn earlier (so the planner could attend over it via KV), and now
 * needs to close the pair with the assistant's response without re-emitting
 * the user side.
 *
 * @param ctx - Active session context
 * @param content - Assistant message content
 * @param opts - Optional thinking flag; see {@link DeltaOpts}
 * @returns Token array ready for `branch.prefill()`
 *
 * @category Agents
 */
export function buildAssistantDelta(
  ctx: SessionContext,
  content: string,
  opts: DeltaOpts = {}
): number[] {
  const sep = ctx.getTurnSeparator();
  const fmtOpts: Record<string, unknown> = {};
  if (opts.enableThinking !== undefined) fmtOpts.enableThinking = opts.enableThinking;
  const { prompt } = ctx.formatChatSync(
    JSON.stringify([{ role: 'system', content: '' }, { role: 'assistant', content }]),
    fmtOpts
  );
  const delta = ctx.tokenizeSync(prompt, false);
  return [...sep, ...delta];
}

/**
 * Build a token delta for a complete user+assistant conversation turn
 *
 * Composes `getTurnSeparator()` + `formatChatSync()` + `tokenizeSync()` into a
 * single token array suitable for `branch.prefill()`. The canonical way to
 * extend any branch (trunk or spine) with a completed turn.
 *
 * Used by {@link Session.commitTurn} to persist query/response to the trunk,
 * and by `PoolContext.extendSpine` in the agent pool to chain per-task
 * findings onto the research spine.
 *
 * @param ctx - Active session context
 * @param userContent - User message content (the question/task)
 * @param assistantContent - Assistant response content (the answer/findings)
 * @param opts - Optional thinking flag; see {@link DeltaOpts}
 * @returns Token array ready for `branch.prefill()`
 *
 * @category Agents
 */
export function buildTurnDelta(
  ctx: SessionContext,
  userContent: string,
  assistantContent: string,
  opts: DeltaOpts = {},
): number[] {
  const sep = ctx.getTurnSeparator();
  const fmtOpts: Record<string, unknown> = {};
  if (opts.enableThinking !== undefined) fmtOpts.enableThinking = opts.enableThinking;
  const { prompt } = ctx.formatChatSync(
    JSON.stringify([
      { role: 'user', content: userContent },
      { role: 'assistant', content: assistantContent },
    ]),
    fmtOpts,
  );
  return [...sep, ...ctx.tokenizeSync(prompt, false)];
}

/**
 * Build a token delta for a tool result turn
 *
 * Composes `getTurnSeparator()` + `formatChatSync()` + `tokenizeSync()` into a
 * single token array suitable for `branch.prefill()`. Used by
 * {@link useAgentPool} to inject tool results back into agent context.
 *
 * For templates that require a user message (e.g. Qwen 3.5), the native layer
 * (`chat_in::format`) retries with a synthetic user and strips it, so the
 * caller always receives correctly formatted output.
 *
 * @param ctx - Active session context
 * @param resultStr - JSON-serialized tool result
 * @param callId - Tool call identifier from the model's parsed output
 * @param opts - Optional thinking flag; see {@link DeltaOpts}
 * @returns Token array ready for `branch.prefill()`
 *
 * @category Agents
 */
export function buildToolResultDelta(
  ctx: SessionContext,
  resultStr: string,
  callId: string,
  opts: DeltaOpts = {},
): number[] {
  const sep = ctx.getTurnSeparator();
  const fmtOpts: Record<string, unknown> = {};
  if (opts.enableThinking !== undefined) fmtOpts.enableThinking = opts.enableThinking;
  const { prompt, generationPrompt } = ctx.formatChatSync(
    JSON.stringify([
      { role: 'system', content: '' },
      { role: 'tool', content: resultStr, tool_call_id: callId },
    ]),
    fmtOpts,
  );
  const delta = ctx.tokenizeSync(prompt, false);
  // Append generation prompt (e.g. "<|im_start|>assistant\n<think>\n" for thinking models).
  // For non-thinking models this is "<|im_start|>assistant\n" which is already
  // included in prompt by formatChatSync. Tokenizing it again would double it,
  // so only append when it's NOT already a suffix of prompt.
  let genTokens: number[] = [];
  if (generationPrompt && !prompt.endsWith(generationPrompt)) {
    genTokens = ctx.tokenizeSync(generationPrompt, false);
  }
  return [...sep, ...delta, ...genTokens];
}

/**
 * Build a multimodal delta for a tool result carrying media
 *
 * The multimodal counterpart of {@link buildToolResultDelta}: a tool that
 * returns media (a rasterized document page, a rendered chart) has its result
 * text rendered with one marker per input, and the delta stops at the string
 * stage because mtmd owns tokenization.
 *
 * The generation prompt is concatenated onto the prompt STRING rather than
 * tokenized and appended as {@link buildToolResultDelta} does. On the token
 * path the caller owns tokenization and can append ids; here mtmd tokenizes
 * the whole prompt, so anything appended after the fact would never reach it.
 *
 * @param ctx - Active session context (created with `mmprojPath`)
 * @param resultStr - JSON-serialized tool result, with the media stripped out
 * @param callId - Tool call identifier from the model's parsed output
 * @param inputs - Typed media or legacy image bytes, one marker per input
 * @param opts - Thinking flag and aggregate audio limits
 * @returns Delta ready for {@link Branch.prefillMultimodal}
 *
 * @category Agents
 */
export function buildToolResultDeltaMultimodal(
  ctx: SessionContext,
  resultStr: string,
  callId: string,
  inputs: readonly MultimodalInput[],
  opts: MultimodalDeltaOpts = {},
): MultimodalDelta {
  const sep = ctx.getTurnSeparator();
  const fmtOpts: Record<string, unknown> = {};
  if (opts.enableThinking !== undefined) fmtOpts.enableThinking = opts.enableThinking;
  const { prompt, generationPrompt } = ctx.formatChatSync(
    JSON.stringify([
      { role: 'system', content: '' },
      { role: 'tool', content: mediaContent(defangMarker(resultStr), inputs), tool_call_id: callId },
    ]),
    fmtOpts,
  );
  const withGen =
    generationPrompt && !prompt.endsWith(generationPrompt)
      ? prompt + generationPrompt
      : prompt;
  return multimodalDelta(sep, withGen, inputs, opts.audioLimits);
}

/**
 * KV cells a multimodal delta will consume, measured before it decodes
 *
 * The admission cost. `decode_segments` is not atomic, so a caller that
 * discovers the overflow midway has poisoned the branch and must prune it;
 * one that refuses up front has spent nothing. Text can be measured by
 * tokenizing it — the token path gets its count for free from
 * `prefillTokens.length` — but an image cannot, because the caller holds bytes
 * and the row count depends on the projector's geometry. Without this, media
 * is the one input that reaches KV ungated.
 *
 * Deliberately NOT computed inside the delta builders: they are pure
 * `formatChatSync` composition, and this does native work (bitmap decode plus
 * tokenization). Measuring where a cost is actually needed keeps that work off
 * every caller that only wants to build a delta.
 *
 * Cells, not positions or tokens: a KV budget is spent in cells, and under
 * M-RoPE an image costs far more cells than it advances position. The number
 * is directly comparable with `ContextPressure.headroom` and with the
 * `tokensDecoded` the prefill reports back.
 *
 * On an embedding context, measure an input with {@link embedCells}, which
 * also measures text alone on a model with no projector.
 *
 * @param ctx - Active session context (created with `mmprojPath`)
 * @param delta - Built by any of the multimodal delta builders
 * @returns Cells the prefill, or the embed, would take: separator, text and projected media rows
 *
 * @category Agents
 */
export async function deltaCells(
  ctx: SessionContext,
  delta: MultimodalDelta,
): Promise<number> {
  return ctx._cellsMultimodal(delta.sep, delta.prompt, delta.bitmaps, delta.audioLimits);
}

/** The text around an input's media, one run between each two pieces, so a marker split across two text parts is
 *  still read as one. */
const textRuns = (parts: readonly (string | MultimodalInput)[]): string[] => parts.reduce<string[]>(
  (runs, part) => (typeof part === 'string' ? [...runs.slice(0, -1), runs[runs.length - 1] + part] : [...runs, '']),
  [''],
);

/**
 * Build the delta for one embedding input
 *
 * An embedding reads one input whole, with no chat template and no turn
 * separator: its parts in order, text as written and one {@link MEDIA_MARKER}
 * where each piece of media stands. Only a prompt with media is split on
 * markers, so its text is defanged; text alone is tokenized as written. The
 * media is owned as every multimodal delta owns it, and sound is bounded by
 * `audioLimits` as it is there.
 *
 * @param parts - Text and media, in the order they are read
 * @param opts - Aggregate audio limits, required when a part is sound
 * @returns The delta {@link embedCells} measures and {@link embedDelta} embeds
 *
 * @category Agents
 */
export function buildEmbedDelta(
  parts: readonly (string | MultimodalInput)[],
  opts: { audioLimits?: AudioLimits } = {},
): MultimodalDelta {
  const inputs = parts.filter((part): part is MultimodalInput => typeof part !== 'string');
  const runs = textRuns(parts);
  const written = inputs.length > 0 ? runs.map(defangMarker) : runs;
  return multimodalDelta([], written.join(MEDIA_MARKER), inputs, opts.audioLimits);
}

/**
 * What an embedding input costs, measured with nothing run: text alone by its
 * tokens, the model's own special tokens included, and an input with media as
 * the projector lays it out ({@link deltaCells}). An embedding context must hold
 * that much in one dispatch.
 *
 * @category Agents
 */
export async function embedCells(ctx: SessionContext, delta: MultimodalDelta): Promise<number> {
  return delta.bitmaps.length === 0 ? (await ctx.tokenize(delta.prompt, true)).length : deltaCells(ctx, delta);
}

/**
 * Embed one input on an embedding context: the context cleared, the input
 * encoded whole (text alone through its tokens, with media in one dispatch),
 * and its pooled vector read, L2-normalized, as a copy the caller owns.
 *
 * Several native calls as one unit: a caller must not dispose the context, or
 * start another embed on it, until this has settled.
 *
 * @category Agents
 */
export async function embedDelta(ctx: SessionContext, delta: MultimodalDelta): Promise<Float32Array> {
  await ctx.kvCacheClear();
  if (delta.bitmaps.length === 0) await ctx.encode(await ctx.tokenize(delta.prompt, true));
  else await ctx.encodeMultimodal(delta.prompt, delta.bitmaps, delta.audioLimits);
  return new Float32Array(ctx.getEmbeddings(true));
}
