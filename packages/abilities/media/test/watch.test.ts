import { describe, it, expect } from 'vitest';
import { TOOL_ATTACHMENTS_KEY } from '@lloyal-labs/lloyal-agents';
import { attachmentId, momentAddress, readAsset } from '@lloyal-labs/media';
import type { Attachment, AttachmentStore } from '@lloyal-labs/media';
import { WatchTool } from '../src/tools/watch';
import { agentWith, call, makeFixture } from './helpers/fixture';

type Watched = Record<string, unknown> & { error?: string; note?: string; cite?: string; frames?: number; said?: boolean; from?: number; to?: number };
const watch = new WatchTool();
/** The frames' times in what a watch handed over. */
const framesIn = (store: AttachmentStore, r: Watched): number[] => {
  const [root] = r[TOOL_ATTACHMENTS_KEY] as Attachment[];
  const asset = readAsset(store, root);
  return asset?.kind === 'video' ? asset.meta.frames.map((f) => f.tMs) : [];
};

describe('watch', () => {
  it('watches the whole video when no span is given: the shared video itself, cited at its start', async () => {
    const { store, video } = await makeFixture();
    const r = await call<Watched>(watch, store, { video: attachmentId(video) }, [video]);
    expect(r[TOOL_ATTACHMENTS_KEY]).toEqual([video]);
    expect(r).toMatchObject({ id: attachmentId(video), from: 0, to: 1, frames: 4, said: true, cite: momentAddress(video, 0) });
  });

  it('a span holds the frames from its start up to its end, at the video\'s own times, cited in the shared video', async () => {
    const { store, video } = await makeFixture();
    const r = await call<Watched>(watch, store, { video: attachmentId(video), from: 0.25, to: 0.75 }, [video]);
    expect(framesIn(store, r)).toEqual([250, 500]);
    expect((r[TOOL_ATTACHMENTS_KEY] as Attachment[])[0].digest).not.toBe(video.digest);
    expect(r).toMatchObject({ from: 0.25, to: 0.75, frames: 2, cite: momentAddress(video, 250) });
  });

  it('a span given only a start runs to the end of the video', async () => {
    const { store, video } = await makeFixture();
    const r = await call<Watched>(watch, store, { video: attachmentId(video), from: 0.5 }, [video]);
    expect(framesIn(store, r)).toEqual([500, 750]);
    expect(r).toMatchObject({ from: 0.5, to: 1 });
  });

  it('a span with no frame in it says so, with how long the video runs', async () => {
    const { store, video } = await makeFixture();
    const r = await call<Watched>(watch, store, { video: attachmentId(video), from: 0.8, to: 0.9 }, [video]);
    expect(r.error).toMatch(new RegExp(`No frame of ${attachmentId(video)} falls between 0.8 s and 0.9 s: a span runs from a time to a later one, in seconds, and ${attachmentId(video)} runs 1.0 s`));
    expect(TOOL_ATTACHMENTS_KEY in r).toBe(false);
  });

  it('a span that ends before it starts, or starts before the video does, is refused in the same words', async () => {
    const { store, video } = await makeFixture();
    for (const span of [{ from: 0.5, to: 0.25 }, { from: -1, to: 0.5 }]) {
      const r = await call<Watched>(watch, store, { video: attachmentId(video), ...span }, [video]);
      expect(r.error).toMatch(/a span runs from a time to a later one, in seconds, and \w+ runs 1.0 s/);
      expect(TOOL_ATTACHMENTS_KEY in r).toBe(false);
    }
  });

  it('an image is looked at, not watched; an id nothing shared answers to is answered with what was shared', async () => {
    const { store, image, video } = await makeFixture();
    expect((await call<Watched>(watch, store, { video: attachmentId(image) }, [image])).error).toMatch(new RegExp(`${attachmentId(image)} is an image: look at it`));
    const r = await call<Watched>(watch, store, { video: 'abc123abc123' }, [image, video]);
    expect(r.error).toMatch(/No image or video shared here has the id abc123abc123/);
    expect(r.shared).toEqual([{ id: attachmentId(image), kind: 'image' }, { id: attachmentId(video), kind: 'video' }]);
  });

  it('a repeat of a video the lineage attended carries it again, with a note: admission is the only gate', async () => {
    const { store, video } = await makeFixture();
    const id = attachmentId(video);
    const again = await call<Watched>(watch, store, { video: id, from: 0.25, to: 0.75 }, [video], agentWith([{ name: 'watch', args: { video: id } }]));
    expect(framesIn(store, again)).toEqual([250, 500]);
    expect(again.note).toMatch(/watched this video before/);
  });
});
