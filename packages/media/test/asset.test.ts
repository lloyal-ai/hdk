/**
 * What a root is, read from its manifest: the rules written once, fed here with the blobs a store holds and by a
 * page with the blobs it fetched, so both say the same thing of the same root.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { FileAttachmentStore } from '../src/file-store';
import { createContentIngress } from '../src/content-ingress';
import { ContentLost } from '../src/store';
import * as media from '../src/index';
import { pcmWav } from './fixtures/audio';

const fixture = (name: string): Uint8Array => new Uint8Array(readFileSync(join(__dirname, 'fixtures/video', name)));
const FRAMES = ['frame-00.png', 'frame-01.png', 'frame-02.png'].map(fixture);
const SAMPLING = { fps: 4, timestampIntervalMs: 5000, maxFrames: 64 };
const SAID = { provenance: { model: 'asr' }, segments: [{ startMs: 0, endMs: 600, text: 'one, two' }] };
const SIDECAR = {
  title: 'A paper', pageCount: 1, sections: [], figures: [], tables: [],
  pages: [{ page: 1, startLine: 1, endLine: 1, chars: 5, imageObjects: 0, pathObjects: 0, taggedTables: 0, taggedFigures: 0 }],
  derive: {
    profile: 'pdf.v1', pdfium: 'test', dpi: 72, maxSide: 1, maxPixels: 1, format: 'image/png', renderedPages: 0,
    maxFigures: 0, maxTextPages: 1, tagged: false, structCoverage: 0, truncated: false,
  },
};

const dirs: string[] = [];
function store(): FileAttachmentStore {
  const dir = mkdtempSync(join(tmpdir(), 'asset-media-'));
  dirs.push(dir);
  return new FileAttachmentStore(dir);
}
afterEach(() => dirs.splice(0).forEach(dir => rmSync(dir, { recursive: true, force: true })));

async function video(content: FileAttachmentStore, opts: { said?: boolean; kept?: boolean } = {}) {
  const ingress = createContentIngress(content);
  const frames = await Promise.all(FRAMES.map(async (bytes, i) => ({ root: await ingress.ingest(bytes), tMs: i * 250 })));
  const soundtrack = [
    { root: await ingress.ingest(pcmWav({ frames: 160 })), startMs: 0, endMs: 400 },
    { root: await ingress.ingest(pcmWav({ frames: 320 })), startMs: 400, endMs: 1000 },
  ];
  const source = opts.kept ? content.putBlob(fixture('red-square-moves.mp4'), 'application/octet-stream') : undefined;
  return media.composeVideo(content, {
    frames, sampling: SAMPLING, durationMs: 1000, soundtrack, ...(opts.said ? { transcript: SAID } : {}), ...(source ? { source } : {}),
  });
}

const json = (content: FileAttachmentStore, digest: string): unknown => JSON.parse(new TextDecoder().decode(content.get(digest)!));
/** The manifest as a page reads it, as JSON, with only the blobs it names. */
const manifestOf = (content: FileAttachmentStore, root: media.Attachment): media.AttachmentManifest =>
  json(content, root.digest) as media.AttachmentManifest;
/** What a root is, fed with exactly the blobs reading it says it needs, fetched from the store. */
function fetched(content: FileAttachmentStore, root: media.Attachment): media.Asset | null {
  const manifest = manifestOf(content, root);
  const needs = media.assetNeeds(manifest);
  const transcript = needs.transcript === null ? undefined : media.representationsOf(manifest)[needs.transcript];
  return media.assetFrom(manifest, needs.config ? json(content, manifest.config.digest) : undefined, transcript && json(content, transcript.digest));
}

describe('what a root is, read from its manifest and the blobs it names', () => {
  it('an image is an image, and reading one takes nothing beyond its manifest', async () => {
    const content = store();
    const root = await createContentIngress(content).ingest(FRAMES[0]);
    expect(media.assetNeeds(manifestOf(content, root))).toEqual({ config: false, transcript: null });
    expect(fetched(content, root)).toEqual({ kind: 'image' });
  });

  it('a video carries its timeline, what was said in it, and whether its original was kept', async () => {
    const content = store();
    const root = await video(content, { said: true, kept: true });
    const manifest = manifestOf(content, root);
    // The transcript follows the three frames and the two soundtrack windows.
    expect(media.assetNeeds(manifest)).toEqual({ config: true, transcript: 5 });
    expect(fetched(content, root)).toEqual({ kind: 'video', meta: json(content, manifest.config.digest), source: true, transcript: SAID });

    const plain = await video(content);
    expect(media.assetNeeds(manifestOf(content, plain))).toEqual({ config: true, transcript: null });
    expect(fetched(content, plain)).toEqual({ kind: 'video', meta: json(content, manifestOf(content, plain).config.digest), source: false });
  });

  it('a document carries its sidecar', () => {
    const content = store();
    const text = content.putBlob(new TextEncoder().encode('Hello'), 'text/markdown');
    const root = content.putAttachment({
      representations: [text],
      config: { mediaType: media.DOCUMENT_CONFIG_TYPE, bytes: new TextEncoder().encode(JSON.stringify(SIDECAR)) },
    });
    expect(media.assetNeeds(manifestOf(content, root))).toEqual({ config: true, transcript: null });
    expect(fetched(content, root)).toEqual({ kind: 'document', meta: SIDECAR, source: false });
  });

  it('a recording is none of the three', async () => {
    const content = store();
    const root = await createContentIngress(content).ingest(pcmWav());
    expect(fetched(content, root)).toBeNull();
  });

  it('a video or a document whose config does not read back is no asset; a transcript that does not is left out', () => {
    expect(media.assetFrom({ config: { mediaType: media.VIDEO_CONFIG_TYPE }, layers: [] }, { width: 'wide' })).toBeNull();
    expect(media.assetFrom({ config: { mediaType: media.DOCUMENT_CONFIG_TYPE }, layers: [] }, undefined)).toBeNull();
    expect(media.assetFrom({ config: { mediaType: 'application/x-unknown' }, layers: [] })).toBeNull();
  });
});

describe('readAsset: what a root in the store is, read by the same rules, every blob verified', () => {
  it('says what fetching the blobs by hand says, for every kind', async () => {
    const content = store();
    const ingress = createContentIngress(content);
    const roots = [await ingress.ingest(FRAMES[0]), await video(content, { said: true, kept: true }), await video(content), await ingress.ingest(pcmWav())];
    for (const root of roots) expect(media.readAsset(content, root)).toEqual(fetched(content, root));
  });

  it('a root the store does not hold is lost, not guessed at', () => {
    const content = store();
    const absent = { mediaType: media.MANIFEST_TYPE, digest: `sha256:${'a'.repeat(64)}`, size: 10 } as media.Attachment;
    expect(() => media.readAsset(content, absent)).toThrow(ContentLost);
  });

  it('a timeline or transcript the store committed that does not read back is refused, not taken for no kind', async () => {
    const content = store();
    const frame = await createContentIngress(content).ingest(FRAMES[0]);
    const [picture] = media.representationsOf(content.getManifest(frame.digest)!);
    const enc = (v: unknown) => new TextEncoder().encode(JSON.stringify(v));
    const badTimeline = content.putAttachment({ representations: [picture], config: { mediaType: media.VIDEO_CONFIG_TYPE, bytes: enc({ width: 'wide' }) } });
    expect(() => media.readAsset(content, badTimeline)).toThrow(/does not read back/);
    expect(() => media.readAsset(content, badTimeline)).not.toThrow(ContentLost);

    const good = await video(content);
    const timeline = json(content, content.getManifest(good.digest)!.config.digest);
    const badSaid = content.putAttachment({
      representations: [picture, content.putBlob(enc({ segments: 'none' }), media.TRANSCRIPT_MEDIA_TYPE)],
      config: { mediaType: media.VIDEO_CONFIG_TYPE, bytes: enc({ ...(timeline as object), frames: [{ tMs: 0, frame: 0 }], soundtrack: undefined }) },
    });
    expect(() => media.readAsset(content, badSaid)).toThrow(/transcript .* does not read back/);
  });
});
