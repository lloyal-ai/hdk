/**
 * The headings, links, heading ids and spoken text of a markdown body, read with
 * the grammar that renders it. `Markdown` draws prose through remark; what a view derives
 * from the same prose — an outline, citation chips, the id a heading is given —
 * comes from the same parser, so what the outline names is what the page shows,
 * by construction: a heading's `text` here is the string its rendered element
 * contains, inline markup and all resolved.
 *
 * Two grammars are used on purpose, split by concern. Headings and links
 * (`headingsOf`, `linksOf`) come from remark, memoized, and parsed in the two
 * pieces the streaming view renders — the finished blocks and the block under
 * the caret — so a fact read per token costs one block's parse. The
 * streaming boundary (`splitStreaming`) comes from marked's block lexer, which
 * runs on every token over the whole buffer and is fifteen times cheaper — and
 * a boundary it misjudges costs one extra parse of one block, never a wrong
 * document, so it need not agree with the renderer to the byte.
 *
 * Framework-free: a node script, the Ink view and the browser page read the
 * same headings and links.
 *
 * @packageDocumentation
 * @category UI
 */
import { isAttachmentUrl } from '@lloyal-labs/media';
import { lexer } from 'marked';
import { unified } from 'unified';
import type { PluggableList } from 'unified';
import remarkParse from 'remark-parse';
import remarkGfm from 'remark-gfm';
import remarkMath from 'remark-math';
import { toString } from 'mdast-util-to-string';
import type { Root, Content } from 'mdast';
import { attachmentLinks } from './attachment-links.js';

export interface Heading {
  /** 1–6, the `#` count. */
  depth: number;
  /** The heading as rendered: inline markup resolved to the text it wraps. */
  text: string;
  /** Where the heading starts in the body, in characters. */
  offset: number;
}

export interface Link {
  href: string;
  /** The link's text as rendered. */
  text: string;
  /** Where the link starts in the body, in characters. */
  offset: number;
}

export interface Anchor {
  /** The element id: `<prefix>-<slug>`, numbered from the second repeat (`-2`, `-3`, …). */
  anchor: string;
  text: string;
  depth: number;
}

/** The url schemes a link may carry: react-markdown's own rule (micromark's `sanitizeUri` without the encode
 *  step — https://github.com/remarkjs/react-markdown, `defaultUrlTransform`), restated here because that module
 *  imports React at scope and this one is framework-free. */
const SAFE_PROTOCOL = /^(https?|ircs?|mailto|xmpp)$/i;

/** The ONE url policy of a harness view: the content plane's scheme (`attachment://…`, as media reads it) is
 *  admitted, a relative url or a safe scheme passes, anything else (`javascript:`, `data:`) is stripped to `''`.
 *  `Markdown` renders through it and `linksOf` reports through it, so a citation built from a link carries the
 *  href the page carries. */
export function admitUrl(url: string): string {
  if (isAttachmentUrl(url)) return url;
  const colon = url.indexOf(':');
  const questionMark = url.indexOf('?');
  const numberSign = url.indexOf('#');
  const slash = url.indexOf('/');
  if (
    colon === -1 ||                                       // no protocol: relative
    (slash !== -1 && colon > slash) ||                    // the first colon is not a protocol's
    (questionMark !== -1 && colon > questionMark) ||
    (numberSign !== -1 && colon > numberSign) ||
    SAFE_PROTOCOL.test(url.slice(0, colon))
  ) return url;
  return '';
}

/** The ONE grammar a harness view's markdown is read with, in order: GitHub's flavour, math, and attachment
 *  addresses as links. `Markdown` renders with it and the facts here are read with it, so a `$…$` span is math
 *  in both, never emphasis, and an address the page links is a link `linksOf` reports. */
export const REMARK_PLUGINS: PluggableList = [remarkGfm, remarkMath, attachmentLinks];

const parser = unified().use(remarkParse).use(REMARK_PLUGINS);

/** Parsed texts, most recent last. A body is parsed in two pieces (see {@link nodesOf}), and a canvas reads the
 *  settled body, its exchanges and the sections in one pass, so a small memo would thrash; an unbounded one
 *  would pin every body a session ever showed. */
const parsed = new Map<string, Root>();
const KEEP = 32;

function rootOf(markdown: string): Root {
  const hit = parsed.get(markdown);
  if (hit) {
    parsed.delete(markdown);
    parsed.set(markdown, hit);
    return hit;
  }
  const root = parser.runSync(parser.parse(markdown), markdown) as Root;
  parsed.set(markdown, root);
  if (parsed.size > KEEP) parsed.delete(parsed.keys().next().value as string);
  return root;
}

function* walk(nodes: readonly Content[]): Generator<Content> {
  for (const node of nodes) {
    yield node;
    if ('children' in node && Array.isArray(node.children)) yield* walk(node.children as Content[]);
  }
}

/** Every node of a body with where it starts, parsed the way the streaming view renders it: the finished
 *  blocks as one piece, kept while they stand, and the block under the caret as another, parsed fresh. A fact
 *  read per token — the outline of a section as it streams — then costs one block's parse, not the body's;
 *  and a settled body costs its parse once. The pieces are {@link splitStreaming}'s, so a body it refuses to
 *  split (a reference definition, display math) is one piece, and no block is ever read across the seam. The
 *  offsets count into the body with its line endings normalised to `\n`, as the split normalises them. */
function* nodesOf(markdown: string): Generator<{ node: Content; offset: number }> {
  const { head, tail } = splitStreaming(markdown);
  for (const node of walk(rootOf(head).children)) yield { node, offset: node.position?.start.offset ?? 0 };
  for (const node of walk(rootOf(tail).children)) yield { node, offset: head.length + (node.position?.start.offset ?? 0) };
}

/** Every heading in document order. */
export function headingsOf(markdown: string): Heading[] {
  const out: Heading[] = [];
  for (const { node, offset } of nodesOf(markdown)) {
    if (node.type === 'heading') out.push({ depth: node.depth, text: toString(node), offset });
  }
  return out;
}

/** Every link in document order, as the renderer draws them: inline links, the bare urls GFM links, and
 *  reference-style links resolved through their definitions — the FIRST definition of an identifier, as
 *  CommonMark resolves it (an unresolved reference renders as text and is not a link). Each href has passed
 *  {@link admitUrl}, so a link whose scheme the renderer strips is reported with the same empty href. */
export function linksOf(markdown: string): Link[] {
  const definitions = new Map<string, string>();
  for (const { node } of nodesOf(markdown)) {
    if (node.type === 'definition' && !definitions.has(node.identifier)) definitions.set(node.identifier, node.url);
  }
  const out: Link[] = [];
  for (const { node, offset } of nodesOf(markdown)) {
    if (node.type === 'link') out.push({ href: admitUrl(node.url), text: toString(node), offset });
    else if (node.type === 'linkReference') {
      const href = definitions.get(node.identifier);
      if (href !== undefined) out.push({ href: admitUrl(href), text: toString(node), offset });
    }
  }
  return out;
}

/** One thing a reading says, and the silence left after it. */
export interface SpokenPassage {
  text: string;
  /** Silence after the words, in milliseconds. */
  pauseAfterMs: number;
}

/** What stands on a page with no reading of its own, which a reading points to where it stands. */
export type SpokenCue = 'code' | 'table' | 'figure' | 'equation';

export interface SpokenOptions {
  /** The links a view shows as something other than words (a citation chip, say), which are not read. */
  omitLink?: (text: string) => boolean;
  /** A view's own words for pointing to what has no reading. */
  cues?: Partial<Record<SpokenCue, string>>;
}

/** How a reading points to what has no reading, unless a view gives its own words. */
const CUES: Record<SpokenCue, string> = {
  code: 'See the code below.',
  table: 'See the table below.',
  figure: 'See the figure below.',
  equation: 'See the equation below.',
};

/** How long a reading rests, in milliseconds: after a block, after a heading, and where a section ends. */
const REST_MS = { block: 500, heading: 700, section: 1000 } as const;

/** Everything one reading is made with. */
interface Reading {
  omitLink: (text: string) => boolean;
  cues: Record<SpokenCue, string>;
}

type NodeOf<T extends Content['type']> = Extract<Content, { type: T }>;
/** One answer for each kind of node that has one. */
type ByKind<Answer> = { [T in Content['type']]?: (node: NodeOf<T>, reading: Reading) => Answer };
const byKind = <Answer>(table: ByKind<Answer>, node: Content): ((node: Content, reading: Reading) => Answer) | undefined =>
  table[node.type] as ((node: Content, reading: Reading) => Answer) | undefined;

/** A link is said by its text, unless the caller leaves it out or it is an address standing bare. */
const linked = (node: NodeOf<'link'> | NodeOf<'linkReference'>, { omitLink }: Reading): string => {
  const text = toString(node);
  const bare = node.type === 'link' && (text === node.url || admitUrl(text) === node.url);
  return bare || omitLink(text) ? '' : text;
};

/** What is said of a node inside a block, by its kind. A kind not named is said by what it wraps: emphasis reads
 *  as its words, and an image, inline math and raw html, which wrap nothing, read as nothing. */
const SAID: ByKind<string> = {
  text: (node) => node.value,
  inlineCode: (node) => node.value,
  break: () => ' ',
  link: linked,
  linkReference: linked,
};

function said(node: Content, reading: Reading): string {
  const say = byKind(SAID, node);
  if (say) return say(node, reading);
  return 'children' in node ? (node.children as Content[]).map((child) => said(child, reading)).join('') : '';
}

/** One block's text as it is said: single spaces, and no space left before the punctuation a removed link stood
 *  in front of. */
const tidied = (text: string): string => text.replace(/\s+/g, ' ').replace(/ ([.,;:!?])/g, '$1').trim();

const pictured = (node: Content): boolean => [...walk([node])].some((within) => within.type === 'image' || within.type === 'imageReference');

/** Silence with no words: it lengthens the rest after whatever was said before it. */
const rest = (pauseAfterMs: number): SpokenPassage => ({ text: '', pauseAfterMs });

/** What a block made of blocks reads as: what it holds, in order. */
const held = (node: { children: readonly unknown[] }, reading: Reading): Iterable<SpokenPassage> => narrated(node.children as Content[], reading);

/** How each kind of block is read. A kind not named (raw html, a definition) has no reading and no place in one. */
const NARRATED: ByKind<Iterable<SpokenPassage>> = {
  heading: (node, reading) => [rest(REST_MS.section), { text: tidied(said(node, reading)), pauseAfterMs: REST_MS.heading }],
  paragraph: (node, reading) => [{ text: tidied(said(node, reading)) || (pictured(node) ? reading.cues.figure : ''), pauseAfterMs: REST_MS.block }],
  list: held,
  listItem: held,
  blockquote: held,
  code: (_, { cues }) => [{ text: cues.code, pauseAfterMs: REST_MS.block }],
  table: (_, { cues }) => [{ text: cues.table, pauseAfterMs: REST_MS.block }],
  math: (_, { cues }) => [{ text: cues.equation, pauseAfterMs: REST_MS.block }],
  thematicBreak: () => [rest(REST_MS.section)],
};

function* narrated(nodes: readonly Content[], reading: Reading): Generator<SpokenPassage> {
  for (const node of nodes) yield* byKind(NARRATED, node)?.(node, reading) ?? [];
}

/**
 * What a body reads as aloud, in document order, following its structure: a passage for each heading, paragraph
 * and item, with the silence that sets it apart from the next, longer after a heading and longest where a section
 * ends. Words are said without their markup. What has no reading (code, a table, a figure, an equation) is pointed
 * to where it stands.
 */
export function spokenOf(markdown: string, { omitLink = () => false, cues = {} }: SpokenOptions = {}): SpokenPassage[] {
  const out: SpokenPassage[] = [];
  for (const { text, pauseAfterMs } of narrated(rootOf(markdown).children, { omitLink, cues: { ...CUES, ...cues } })) {
    const before = out.at(-1);
    if (text !== '') out.push({ text, pauseAfterMs });
    else if (before) before.pauseAfterMs = Math.max(before.pauseAfterMs, pauseAfterMs);
  }
  return out;
}

const slugify = (text: string): string =>
  text.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 60) || 'h';

/** The id each heading is given under `prefix`, in document order — the ONE derivation, so an outline that
 *  names an anchor and the prose that carries it cannot disagree. A repeated heading is numbered from its
 *  second appearance, and the number is taken against the ids already given out, not the slug's count: `A`,
 *  `A`, `A-2` become `a`, `a-2`, `a-2-2`, never two `a-2`s. A renderer assigns these to its heading elements
 *  in the same order. */
export function anchorsOf(headings: readonly Heading[], prefix: string): Anchor[] {
  const given = new Set<string>();
  return headings.map((h) => {
    const base = `${prefix}-${slugify(h.text)}`;
    let anchor = base;
    for (let n = 2; given.has(anchor); n++) anchor = `${base}-${n}`;
    given.add(anchor);
    return { anchor, text: h.text, depth: h.depth };
  });
}

/** Where streaming prose stops being finished. Everything up to the last block CommonMark recognises is
 *  complete, parsed once and kept while it stands; the last block is the one still being written, parsed per
 *  token. The boundaries are marked's — a spec-tested block tokenizer, used here only to find where the last
 *  block starts: a loose list is one block, a fence owns its blank lines. A block boundary this misjudges
 *  would cost one extra parse of one block, never a wrong document — except for two constructs marked does not
 *  see the way the renderer does, where the split is refused and the whole buffer is the tail:
 *  - a reference definition (anywhere, a blockquote included) resolves links in EARLIER blocks, so a head
 *    rendered without it would show those references as text;
 *  - a display equation (`$$…$$`) may span a blank line, which marked reads as a block boundary; cut there,
 *    the renderer would draw an equation, a paragraph and an empty equation — and nothing short of the
 *    renderer's grammar can say where one opens (a `$$` in inline code is not a delimiter; `$$$$` is).
 *  A document that carries either is rendered whole: the split is refused for the document's whole life, and
 *  the cost of that is paid only by documents with display math or reference definitions. */
export function splitStreaming(markdown: string): { head: string; tail: string } {
  // marked reports raw text with line endings normalised; normalise first so head + tail is the text parsed.
  const text = markdown.replace(/\r\n?/g, '\n');
  const tokens = lexer(text);
  if (tokens.length < 2 || text.includes('$$') || hasDefinition(tokens)) return { head: '', tail: text };
  const cut = text.length - tokens[tokens.length - 1].raw.length;
  return { head: text.slice(0, cut), tail: text.slice(cut) };
}

/** A reference definition at any depth of marked's token tree — a blockquote or list nests its own. */
function hasDefinition(tokens: readonly { type: string; tokens?: unknown[]; items?: unknown[] }[]): boolean {
  for (const t of tokens) {
    if (t.type === 'def') return true;
    if (t.tokens && hasDefinition(t.tokens as typeof tokens)) return true;
    if (t.items && hasDefinition(t.items as typeof tokens)) return true;
  }
  return false;
}
