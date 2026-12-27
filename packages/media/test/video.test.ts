/**
 * A video is one attachment: its sampled frames as representations (each an
 * admitted image root's descriptor, reused), an optional transcript beside
 * them, a typed timeline as config, and the original as its source. The host
 * composes it from references; a caller never authors the manifest.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import sharp from 'sharp';
import { FileAttachmentStore } from '../src/file-store';
import { createContentIngress } from '../src/content-ingress';
import { materialize } from '../src/ingress';
import { ContentLost } from '../src/store';
import * as media from '../src/index';
import { pcmWav } from './fixtures/audio';

const fixture = (name: string): Uint8Array => new Uint8Array(readFileSync(join(__dirname, 'fixtures/video', name)));
const FRAMES = ['frame-00.png', 'frame-01.png', 'frame-02.png'].map(fixture);
const MP4 = fixture('red-square-moves.mp4');
const SAMPLING = { fps: 4, timestampIntervalMs: 5000, maxFrames: 64 };

const dirs: string[] = [];
function store(): FileAttachmentStore {
  const dir = mkdtempSync(join(tmpdir(), 'video-media-'));
  dirs.push(dir);
  return new FileAttachmentStore(dir);
}
afterEach(() => dirs.splice(0).forEach(dir => rmSync(dir, { recursive: true, force: true })));

async function frameRoots(content: FileAttachmentStore, frames = FRAMES) {
  const ingress = createContentIngress(content);
  return Promise.all(frames.map(async (bytes, i) => ({ root: await ingress.ingest(bytes), tMs: i * 250 })));
}

const transcript: media.Transcript = {
  provenance: { model: 'qwen3-asr-0.6b' },
  segments: [{ startMs: 0, endMs: 750, text: 'one, two, three', language: 'en' }],
};

describe('video containers at the single-payload ingress', () => {
  it('sniffs mp4, mov and webm by their container signatures', () => {
    expect(media.sniffMediaType(MP4)).toBe('video/mp4');
    const mov = MP4.slice(); mov.set(new TextEncoder().encode('ftypqt  '), 4);
    expect(media.sniffMediaType(mov)).toBe('video/quicktime');
    expect(media.sniffMediaType(new Uint8Array([0x1a, 0x45, 0xdf, 0xa3, 1, 2, 3, 4]))).toBe('video/webm');
    expect(media.VIDEO_CONTAINER_TYPES).toEqual(['video/mp4', 'video/quicktime', 'video/webm']);
  });

  it('leaves HEIF and AVIF stills on the image path, though they share the ISO BMFF box', async () => {
    const still = (brand: string) => { const head = MP4.slice(0, 32); head.set(new TextEncoder().encode(`ftyp${brand}`), 4); return head; };
    expect(['heic', 'heix', 'hevc', 'mif1', 'msf1', 'avif', 'avis'].map(b => media.sniffMediaType(still(b))))
      .toEqual(['image/heic', 'image/heic', 'image/heic-sequence', 'image/heif', 'image/heif-sequence', 'image/avif', 'image/avif']);

    const avif = new Uint8Array(await sharp({ create: { width: 64, height: 48, channels: 3, background: '#c00' } }).avif().toBuffer());
    const content = store();
    const root = await createContentIngress(content).ingest(avif);
    expect(media.representationsOf(content.getManifest(root.digest)!)[0].mediaType).toBe('image/jpeg');
  });

  it('refuses raw video bytes, naming where video is decoded, and stores nothing', async () => {
    const content = store();
    await expect(createContentIngress(content).ingest(MP4)).rejects.toThrow(/video is decoded on the page/);
    expect(readdirSync(dirs[0])).toEqual([]);
  });
});

describe('composeVideo', () => {
  it('composes frames, transcript, timeline and source into one manifest, reusing the frame blobs', async () => {
    const content = store();
    const frames = await frameRoots(content);
    // Pushed as opaque bytes; the composition types it from its own signature.
    const source = content.putBlob(MP4, 'application/octet-stream');
    const root = await media.composeVideo(content, { frames, sampling: SAMPLING, durationMs: 4000, transcript, source });

    const manifest = content.getManifest(root.digest)!;
    expect(manifest.config.mediaType).toBe(media.VIDEO_CONFIG_TYPE);
    const reps = media.representationsOf(manifest);
    const frameReps = frames.map(f => media.representationsOf(content.getManifest(f.root.digest)!)[0]);
    expect(reps.slice(0, 3).map(r => r.digest)).toEqual(frameReps.map(r => r.digest));
    expect(reps[3].mediaType).toBe(media.TRANSCRIPT_MEDIA_TYPE);
    expect(media.sourceOf(manifest)).toMatchObject({ digest: source.digest, mediaType: 'video/mp4', size: MP4.byteLength });

    const meta = media.asVideoMeta(JSON.parse(new TextDecoder().decode(content.get(manifest.config.digest)!)))!;
    expect(meta).toMatchObject({ width: 320, height: 240, durationMs: 4000, poster: 0, sampling: SAMPLING });
    expect(meta.frames).toEqual([{ tMs: 0, frame: 0 }, { tMs: 250, frame: 1 }, { tMs: 500, frame: 2 }]);
  });

  it('a live capture composes without a source or a transcript', async () => {
    const content = store();
    const root = await media.composeVideo(content, { frames: await frameRoots(content), sampling: SAMPLING, durationMs: 750 });
    const manifest = content.getManifest(root.digest)!;
    expect(media.sourceOf(manifest)).toBeUndefined();
    expect(media.representationsOf(manifest)).toHaveLength(3);
  });

  it('refuses what cannot be one video', async () => {
    const content = store();
    const frames = await frameRoots(content);
    const other = await createContentIngress(content).ingest(
      new Uint8Array(await sharp({ create: { width: 64, height: 48, channels: 3, background: '#fff' } }).png().toBuffer()));
    const audio = await createContentIngress(content).ingest(pcmWav());
    const compose = (parts: Partial<Parameters<typeof media.composeVideo>[1]>) =>
      media.composeVideo(content, { frames, sampling: SAMPLING, durationMs: 4000, ...parts });

    await expect(compose({ frames: [] })).rejects.toThrow(/at least one frame/);
    await expect(compose({ frames: [...frames, { root: other, tMs: 900 }] })).rejects.toThrow(/share one size/);
    await expect(compose({ frames: [frames[0], { ...frames[2], tMs: 0 }] })).rejects.toThrow(/times must increase/);
    await expect(compose({ durationMs: 400 })).rejects.toThrow(/within the clip/);
    // The cap it records is a cap it keeps: more frames than the sampling allows is refused, not stored.
    await expect(compose({ sampling: { ...SAMPLING, maxFrames: 2 } })).rejects.toThrow(/at most 2 frames/);
    await expect(compose({ frames: [{ root: audio, tMs: 0 }] })).rejects.toThrow(/not an image/);
    await expect(compose({ source: { mediaType: 'video/mp4', digest: `sha256:${'0'.repeat(64)}`, size: 1 } })).rejects.toThrow(/source/);
    const notVideo = content.putBlob(new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]), 'video/mp4');
    await expect(compose({ source: notVideo })).rejects.toThrow(/source/);
    await expect(compose({ transcript: { provenance: {}, segments: [{ startMs: 500, endMs: 100, text: 'x' }] } })).rejects.toThrow(/transcript/);
    // A segment past the clip's end would be a caption, and a note to the model, with no moment to sit at.
    await expect(compose({ transcript: { provenance: {}, segments: [{ startMs: 3000, endMs: 9000, text: 'x' }] } })).rejects.toThrow(/transcript segment 0 must fall within the clip/);
  });
});

describe('composeVideo keeps the soundtrack for models', () => {
  async function soundtrack(content: FileAttachmentStore) {
    const ingress = createContentIngress(content);
    return [
      { root: await ingress.ingest(pcmWav({ frames: 160 })), startMs: 0, endMs: 2000 },
      { root: await ingress.ingest(pcmWav({ frames: 320 })), startMs: 2000, endMs: 4000 },
    ];
  }

  it('lists each soundtrack window on the timeline, reusing the recordings\' blobs', async () => {
    const content = store();
    const windows = await soundtrack(content);
    const root = await media.composeVideo(content, { frames: await frameRoots(content), sampling: SAMPLING, durationMs: 4000, transcript, soundtrack: windows });

    const manifest = content.getManifest(root.digest)!;
    const reps = media.representationsOf(manifest);
    const meta = media.asVideoMeta(JSON.parse(new TextDecoder().decode(content.get(manifest.config.digest)!)))!;
    expect(meta.soundtrack).toEqual([{ startMs: 0, endMs: 2000, audio: 3 }, { startMs: 2000, endMs: 4000, audio: 4 }]);
    expect(meta.soundtrack!.map(w => reps[w.audio].digest))
      .toEqual(windows.map(w => media.representationsOf(content.getManifest(w.root.digest)!)[0].digest));
    expect(reps.map(r => r.mediaType).slice(3)).toEqual([media.AUDIO_MEDIA_TYPE, media.AUDIO_MEDIA_TYPE, media.TRANSCRIPT_MEDIA_TYPE]);
  });

  it('finds the audio of a span from the manifest alone', async () => {
    const content = store();
    const root = await media.composeVideo(content, { frames: await frameRoots(content), sampling: SAMPLING, durationMs: 4000, soundtrack: await soundtrack(content) });
    const manifest = content.getManifest(root.digest)!;
    const meta = media.asVideoMeta(JSON.parse(new TextDecoder().decode(content.get(manifest.config.digest)!)))!;
    const heard = (fromMs: number, toMs: number) => meta.soundtrack!.filter(w => w.startMs < toMs && w.endMs > fromMs).map(w => w.audio);
    expect(heard(1500, 2500)).toEqual([3, 4]);
    expect(heard(2500, 3000)).toEqual([4]);
    expect(media.representationsOf(manifest)[4].mediaType).toBe(media.AUDIO_MEDIA_TYPE);
  });

  it('the model still sees frames and notes: a recording is never read as a frame', async () => {
    const content = store();
    const root = await media.composeVideo(content, { frames: await frameRoots(content), sampling: SAMPLING, durationMs: 4000, transcript, soundtrack: await soundtrack(content) });
    const video = media.resolveVideo(content, root);
    expect(video.frames).toHaveLength(3);
    expect(video.notes).toEqual([{ atMs: 750, text: ' Speech: "one, two, three"' }]);
    expect(materialize(content, [root]).inputs).toHaveLength(1);
  });

  it('a consumer that hears is given the soundtrack after the frames, each window admitted as a recording', async () => {
    const content = store();
    const windows = await soundtrack(content);
    const root = await media.composeVideo(content, { frames: await frameRoots(content), sampling: SAMPLING, durationMs: 4000, transcript, soundtrack: windows });
    const recorded = windows.map(w => media.resolveAudio(content, w.root).bytes);
    const heard = materialize(content, [root], { audio: media.audioAdmission() }).inputs;
    expect(heard.map(i => (i instanceof Uint8Array ? 'image' : i.kind))).toEqual(['video', 'audio', 'audio']);
    expect(heard.slice(1)).toEqual(recorded.map(bytes => ({ kind: 'audio', bytes })));
    // A window of the video carries the soundtrack it overlaps, and no more.
    const early = media.videoWindow(content, root, { fromMs: 0, toMs: 1000 });
    expect(materialize(content, [early], { audio: media.audioAdmission() }).inputs.slice(1)).toEqual([{ kind: 'audio', bytes: recorded[0] }]);
    expect(() => materialize(content, [root], { audio: media.audioAdmission({ maxBytes: 8 }) })).toThrow(/byte limit/);
  });

  it('refuses a window that is not a recording, runs past the clip, or is out of order', async () => {
    const content = store();
    const frames = await frameRoots(content);
    const windows = await soundtrack(content);
    const compose = (soundtrack: Parameters<typeof media.composeVideo>[1]['soundtrack']) =>
      media.composeVideo(content, { frames, sampling: SAMPLING, durationMs: 4000, soundtrack });
    await expect(compose([{ root: frames[0].root, startMs: 0, endMs: 500 }])).rejects.toThrow(/soundtrack window 0 is not a recording/);
    await expect(compose([{ ...windows[0], endMs: 9000 }])).rejects.toThrow(/Soundtrack window 0 runs past the end of the clip/);
    await expect(compose([windows[1], windows[0]])).rejects.toThrow(/Soundtrack windows must follow one another/);
  });

  it('asVideoMeta refuses a soundtrack that is off the timeline', () => {
    const meta = { width: 320, height: 240, durationMs: 1000, poster: 0, sampling: SAMPLING, frames: [{ tMs: 0, frame: 0 }] };
    expect(media.asVideoMeta({ ...meta, soundtrack: [{ startMs: 0, endMs: 1000, audio: 1 }] })).not.toBeNull();
    expect(media.asVideoMeta({ ...meta, soundtrack: [{ startMs: 0, endMs: 2000, audio: 1 }] })).toBeNull();
    expect(media.asVideoMeta({ ...meta, soundtrack: [{ startMs: 500, endMs: 100, audio: 1 }] })).toBeNull();
    expect(media.asVideoMeta({ ...meta, soundtrack: [{ startMs: 0, endMs: 1000 }] })).toBeNull();
  });
});

describe('materialize and resolveVideo', () => {
  it('a video is ONE typed input: frames on a timeline, its transcript as notes', async () => {
    const content = store();
    const root = await media.composeVideo(content, { frames: await frameRoots(content), sampling: SAMPLING, durationMs: 4000, transcript });
    const [input] = materialize(content, [root]).inputs;
    expect(input).toMatchObject({ kind: 'video', timestampsMs: [0, 250, 500], timestampIntervalMs: 5000 });
    const video = input as media.VideoInput;
    expect(video.frames).toHaveLength(3);
    expect(video.notes).toEqual([{ atMs: 750, text: ' Speech: "one, two, three"' }]);
    expect(media.resolveVideo(content, root)).toEqual(video);
  });

  it('places speech heard before a late picture at the first frame, where the model first sees the clip', async () => {
    // On the file's clock a picture can start after its sound; a note before the first frame has no frame to follow.
    const content = store();
    const late = (await frameRoots(content)).map((f) => ({ ...f, tMs: f.tMs + 6000 }));
    const spoken = { provenance: {}, segments: [{ startMs: 0, endMs: 5000, text: 'before' }, { startMs: 5000, endMs: 7000, text: 'during' }] };
    const root = await media.composeVideo(content, { frames: late, sampling: SAMPLING, durationMs: 7000, transcript: spoken });
    expect(media.resolveVideo(content, root).notes).toEqual([
      { atMs: 6000, text: ' Speech: "before"' },
      { atMs: 7000, text: ' Speech: "during"' },
    ]);
  });

  it('keeps marker order across images, videos and documents: one input per projected root', async () => {
    const content = store();
    const image = await createContentIngress(content).ingest(FRAMES[0]);
    const video = await media.composeVideo(content, { frames: await frameRoots(content), sampling: SAMPLING, durationMs: 4000 });
    const audio = await createContentIngress(content).ingest(pcmWav());
    const inputs = materialize(content, [image, audio, video, image]).inputs;
    expect(inputs.map(i => i instanceof Uint8Array ? 'image' : i.kind)).toEqual(['image', 'video', 'image']);
  });

  it('a stored transcript that drifted from its digest refuses replay', async () => {
    const content = store();
    const root = await media.composeVideo(content, { frames: await frameRoots(content), sampling: SAMPLING, durationMs: 4000, transcript });
    const manifest = content.getManifest(root.digest)!;
    const rep = media.representationsOf(manifest).find(r => r.mediaType === media.TRANSCRIPT_MEDIA_TYPE)!;
    const file = join(dirs[0], 'blobs', 'sha256', rep.digest.slice(7));
    rmSync(file);
    expect(() => materialize(content, [root])).toThrow(/transcript/);
  });
});

describe('guards', () => {
  it('asTranscript and asVideoMeta refuse what is not their shape', () => {
    expect(media.asTranscript(transcript)).toEqual(transcript);
    expect(media.asTranscript({ provenance: {}, segments: [{ startMs: 0, endMs: 1 }] })).toBeNull();
    expect(media.asVideoMeta({ width: 1 })).toBeNull();
  });

  it('asVideoMeta refuses a stored timeline the model could not take: frames out of order, or past the clip', () => {
    const meta = { width: 320, height: 240, durationMs: 1000, poster: 0, sampling: SAMPLING, frames: [{ tMs: 0, frame: 0 }, { tMs: 500, frame: 1 }] };
    expect(media.asVideoMeta(meta)).not.toBeNull();
    expect(media.asVideoMeta({ ...meta, frames: [{ tMs: 500, frame: 0 }, { tMs: 0, frame: 1 }] })).toBeNull();
    expect(media.asVideoMeta({ ...meta, frames: [{ tMs: 0, frame: 0 }, { tMs: 0, frame: 1 }] })).toBeNull();
    expect(media.asVideoMeta({ ...meta, frames: [{ tMs: 0, frame: 0 }, { tMs: 1500, frame: 1 }] })).toBeNull();
  });

  it('composes no timeline that would not read back: a rate JSON cannot hold is refused', async () => {
    const content = store();
    const frames = await frameRoots(content);
    await expect(media.composeVideo(content, { frames, sampling: { ...SAMPLING, fps: Infinity }, durationMs: 4000 }))
      .rejects.toThrow(/timeline is not well formed/);
  });
});

describe('resolveVideo — a video that is gone is ContentLost; a root that is not a video is refused as such', () => {
  it('a root whose manifest is not in the store', async () => {
    const content = store();
    const root = await media.composeVideo(content, { frames: await frameRoots(content), sampling: SAMPLING, durationMs: 4000 });
    expect(() => media.resolveVideo(content, { ...root, digest: 'sha256:' + 'f'.repeat(64) })).toThrow(ContentLost);
  });

  it('an image root is not a video, and not lost content', async () => {
    const content = store();
    const [frame] = await frameRoots(content);
    const thrown = (() => { try { media.resolveVideo(content, frame.root); return null; } catch (e) { return e; } })();
    expect(thrown).toBeInstanceOf(Error);
    expect((thrown as Error).message).toMatch(/not a video/);
    expect(thrown).not.toBeInstanceOf(ContentLost);
  });
});

describe('videoWindow — a span of a stored video, as a video of its own', () => {
  async function stored(content: FileAttachmentStore) {
    const ingress = createContentIngress(content);
    const soundtrack = [
      { root: await ingress.ingest(pcmWav({ frames: 160 })), startMs: 0, endMs: 400 },
      { root: await ingress.ingest(pcmWav({ frames: 320 })), startMs: 400, endMs: 1000 },
    ];
    const spoken = { provenance: { model: 'asr' }, segments: [{ startMs: 0, endMs: 300, text: 'early' }, { startMs: 300, endMs: 900, text: 'later' }] };
    const source = content.putBlob(MP4, 'application/octet-stream');
    const root = await media.composeVideo(content, { frames: await frameRoots(content), sampling: SAMPLING, durationMs: 1000, transcript: spoken, soundtrack, source });
    return { root, manifest: content.getManifest(root.digest)! };
  }
  const metaOf = (content: FileAttachmentStore, root: media.Attachment) =>
    media.asVideoMeta(JSON.parse(new TextDecoder().decode(content.get(content.getManifest(root.digest)!.config.digest)!)))!;

  it('keeps the frames, soundtrack and speech in the span at the video\'s own times, reusing their blobs', async () => {
    const content = store();
    const { root, manifest } = await stored(content);
    const reps = media.representationsOf(manifest);
    const window = media.videoWindow(content, root, { fromMs: 250, toMs: 750 });

    const meta = metaOf(content, window);
    const windowReps = media.representationsOf(content.getManifest(window.digest)!);
    expect(meta.frames.map(f => f.tMs)).toEqual([250, 500]);
    expect(meta.frames.map(f => windowReps[f.frame].digest)).toEqual([reps[1].digest, reps[2].digest]);
    expect(meta.soundtrack!.map(w => [w.startMs, w.endMs, windowReps[w.audio].digest])).toEqual([[0, 400, reps[3].digest], [400, 1000, reps[4].digest]]);
    expect(media.sourceOf(content.getManifest(window.digest)!)?.digest).toBe(media.sourceOf(manifest)!.digest);
    expect(media.resolveVideo(content, window)).toMatchObject({
      timestampsMs: [250, 500],
      notes: [{ atMs: 300, text: ' Speech: "early"' }, { atMs: 900, text: ' Speech: "later"' }],
    });
  });

  it('a later span leaves out what came before it', async () => {
    const content = store();
    const { root } = await stored(content);
    const window = media.videoWindow(content, root, { fromMs: 500, toMs: 1000 });
    const meta = metaOf(content, window);
    expect(meta.frames.map(f => f.tMs)).toEqual([500]);
    expect(meta.soundtrack!.map(w => w.startMs)).toEqual([400]);
    expect(media.resolveVideo(content, window).notes).toEqual([{ atMs: 900, text: ' Speech: "later"' }]);
  });

  it('a span holds its start and not its end, so spans laid end to end hold every frame once', async () => {
    const content = store();
    const { root } = await stored(content);
    const framesIn = (fromMs: number, toMs: number) => metaOf(content, media.videoWindow(content, root, { fromMs, toMs })).frames.map(f => f.tMs);
    expect(framesIn(250, 500)).toEqual([250]);
    expect([...framesIn(0, 500), ...framesIn(500, 1000)]).toEqual([0, 250, 500]);
    expect(() => media.videoWindow(content, root, { fromMs: 400, toMs: 500 })).toThrow(/no frame of this video falls between 400 and 500 ms/);
  });

  it('a span given no end runs to the end of the video', async () => {
    const content = store();
    const { root } = await stored(content);
    expect(metaOf(content, media.videoWindow(content, root, { fromMs: 250 })).frames.map(f => f.tMs)).toEqual([250, 500]);
    expect(() => media.videoWindow(content, root, { fromMs: 600 })).toThrow(/no frame of this video falls from 600 ms to its end/);
  });

  it('a span it cannot cut is a RangeError, so a caller tells a span out of range from a store that failed', async () => {
    const content = store();
    const { root } = await stored(content);
    expect(() => media.videoWindow(content, root, { fromMs: 400, toMs: 500 })).toThrow(RangeError);
    expect(() => media.videoWindow(content, root, { fromMs: 500, toMs: 250 })).toThrow(RangeError);
    expect(() => media.videoWindow(content, root, { fromMs: 0.5, toMs: 250 })).toThrow(RangeError);
  });

  it('refuses a span with no frame in it, one that ends before it starts, and a root that is not a video', async () => {
    const content = store();
    const { root } = await stored(content);
    expect(() => media.videoWindow(content, root, { fromMs: 600, toMs: 900 })).toThrow(/no frame of this video falls between 600 and 900 ms/);
    expect(() => media.videoWindow(content, root, { fromMs: 500, toMs: 250 })).toThrow(/ends before it starts/);
    const [frame] = await frameRoots(content);
    expect(() => media.videoWindow(content, frame.root, { fromMs: 0, toMs: 500 })).toThrow(/not a video/);
  });
});

describe('the time-mark interval a video is recorded with', () => {
  async function spread(content: FileAttachmentStore, n: number, durationMs: number, sampling = SAMPLING) {
    const roots = await frameRoots(content);
    const frames = Array.from({ length: n }, (_, i) => ({ root: roots[i % roots.length].root, tMs: Math.floor((i * durationMs) / n) }));
    return media.composeVideo(content, { frames, sampling, durationMs });
  }
  const recorded = (content: FileAttachmentStore, root: media.Attachment) =>
    media.asVideoMeta(JSON.parse(new TextDecoder().decode(content.get(content.getManifest(root.digest)!.config.digest)!)))!.sampling.timestampIntervalMs;

  it('past 5 min 20 s, marks fall at least two frames apart, so frames still fuse in pairs', async () => {
    const content = store();
    const root = await spread(content, 64, 360_000);
    expect(recorded(content, root)).toBeGreaterThanOrEqual(2 * 5625);
    expect(media.resolveVideo(content, root).timestampIntervalMs).toBe(recorded(content, root));
    expect(recorded(content, media.videoWindow(content, root, { fromMs: 90_000, toMs: 180_000 }))).toBe(recorded(content, root));
  });

  it('a clip whose frames are close keeps the sampling\'s own interval: the layout stays llama.cpp\'s', async () => {
    const content = store();
    expect(recorded(content, await spread(content, 16, 4000))).toBe(SAMPLING.timestampIntervalMs);
  });

  it('a clip sampled without marks stays without them', async () => {
    const content = store();
    expect(recorded(content, await spread(content, 3, 27_000, { ...SAMPLING, timestampIntervalMs: 0 }))).toBe(0);
  });

  it('markInterval is the one rule: twice the widest gap between the frames, or the sampling\'s own when that is longer', () => {
    expect(media.markInterval([0, 250, 500], SAMPLING)).toBe(5000);
    expect(media.markInterval([0, 6000, 13000], SAMPLING)).toBe(14000);
    expect(media.markInterval([0], SAMPLING)).toBe(5000);
    expect(media.markInterval([0, 9000], { ...SAMPLING, timestampIntervalMs: 0 })).toBe(0);
  });
});

describe('durationRefusal — the one limit on a clip\'s length, said the same by the page and the host', () => {
  it('takes a clip up to the limit and refuses one past it, in words', () => {
    expect(media.durationRefusal(600_000, 600_000)).toBeUndefined();
    expect(media.durationRefusal(3_600_000, 600_000)).toBe('This video runs 60 min; this harness takes videos up to 10 min.');
    expect(media.durationRefusal(754_000, 600_000)).toBe('This video runs 12 min 34 s; this harness takes videos up to 10 min.');
    expect(media.durationRefusal(1250, 1000)).toBe('This video runs 1.3 s; this harness takes videos up to 1 s.');
  });

  it('takes a clip of any length when the harness sets no limit', () => {
    expect(media.durationRefusal(3 * 3_600_000)).toBeUndefined();
  });
});

describe('video frame-group and input validation', () => {
  it('refuses frame groups that are not one whole-millisecond time per root', () => {
    expect(media.frameGroupRefusal(0, [])).toMatch(/one time per root/);
    expect(media.frameGroupRefusal(2, [0])).toMatch(/one time per root/);
    expect(media.frameGroupRefusal(1, [0, 1])).toMatch(/one time per root/);
    expect(media.frameGroupRefusal(2, [0, 0])).toMatch(/times must increase/);
    expect(media.frameGroupRefusal(2, [0.5, 1])).toMatch(/times must increase/);
    expect(media.frameGroupRefusal(2, new Array(2))).toMatch(/times must increase/);
    const sparse = [0, , 1] as unknown as number[];
    expect(media.frameGroupRefusal(3, sparse)).toMatch(/times must increase/);
    expect(media.frameGroupRefusal(2, [0, 1])).toBeUndefined();
    expect(media.frameGroupRefusal(2, [0, 1], 2)).toMatch(/changedAt/);
    expect(media.frameGroupRefusal(2, [0, 1], 0)).toBeUndefined();
  });

  it('validates origin, interval and rebased note times before constructing a video input', () => {
    const frames = [new Uint8Array([1]), new Uint8Array([2])];
    expect(() => media.videoInput(frames, [100, 200], { originMs: -1 })).toThrow(RangeError);
    expect(() => media.videoInput(frames, [100, 200], { originMs: 0.5 })).toThrow(RangeError);
    expect(() => media.videoInput(frames, [100, 200], { originMs: Number.NaN })).toThrow(RangeError);
    expect(() => media.videoInput(frames, [100, 200], { timestampIntervalMs: -1 })).toThrow(RangeError);
    expect(() => media.videoInput(frames, [100, 200], { timestampIntervalMs: 1.5 })).toThrow(RangeError);
    const sparseFrames = [new Uint8Array([1]), , new Uint8Array([2])] as unknown as Uint8Array[];
    expect(() => media.videoInput(sparseFrames, [100, 200, 300])).toThrow(/every frame/);
    expect(() => media.videoInput(frames, [100, 200], { notes: [{ atMs: 50, text: 'before origin' }], originMs: 100 })).toThrow(RangeError);
    expect(() => media.videoInput(frames, [100, 200], { notes: [{ atMs: 100.5, text: 'fractional' }], originMs: 100 })).toThrow(RangeError);
    expect(media.videoInput(frames, [100, 200], { originMs: 100, notes: [{ atMs: 100, text: 'at origin' }] })).toMatchObject({
      timestampsMs: [0, 100],
      notes: [{ atMs: 0, text: 'at origin' }],
    });
  });

  it('rejects a video manifest even when it carries one image representation', async () => {
    const content = store();
    const [frame] = await frameRoots(content);
    const video = await media.composeVideo(content, {
      frames: [{ root: frame!.root, tMs: 0 }],
      sampling: SAMPLING,
      durationMs: 500,
    });
    expect(media.frameRootRefusal(content, video)).toMatch(/not an image root/);
    expect(() => media.materializeImages(content, [video])).toThrow(/not an image root/);
    expect(media.materializeImages(content, [frame!.root])).toEqual([FRAMES[0]]);
  });
});
