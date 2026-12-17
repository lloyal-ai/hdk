import { describe, it, expect } from 'vitest';
import { TOOL_ATTACHMENTS_KEY } from '@lloyal-labs/lloyal-agents';
import { attachmentId } from '@lloyal-labs/media';
import { LookTool } from '../src/tools/look';
import { agentWith, call, makeFixture } from './helpers/fixture';

type Looked = Record<string, unknown> & { id?: string; error?: string; note?: string; shared?: unknown };
const look = new LookTool();

describe('look', () => {
  it('puts an image in front of the agent: its root under the attachment key, which nothing serializes', async () => {
    const { store, image, video } = await makeFixture();
    const r = await call<Looked>(look, store, { image: attachmentId(image) }, [image, video]);
    expect(r).toEqual({ id: attachmentId(image), [TOOL_ATTACHMENTS_KEY]: [image] });
  });

  it('an id that nothing shared answers to is answered with what was shared', async () => {
    const { store, image, video, doc } = await makeFixture();
    const r = await call<Looked>(look, store, { image: 'abc123abc123' }, [image, video, doc]);
    expect(r.error).toMatch(/No image or video shared here has the id abc123abc123/);
    expect(r.shared).toEqual([{ id: attachmentId(image), kind: 'image' }, { id: attachmentId(video), kind: 'video' }]);
    expect(TOOL_ATTACHMENTS_KEY in r).toBe(false);
  });

  it('reads only what the run was handed: an image in the store the run was not given is not found', async () => {
    const { store, image, video } = await makeFixture();
    expect((await call<Looked>(look, store, { image: attachmentId(image) }, [video])).error).toMatch(/No image or video shared here/);
  });

  it('a video is watched, not looked at', async () => {
    const { store, video } = await makeFixture();
    const r = await call<Looked>(look, store, { image: attachmentId(video) }, [video]);
    expect(r.error).toMatch(new RegExp(`${attachmentId(video)} is a video: watch it`));
    expect(TOOL_ATTACHMENTS_KEY in r).toBe(false);
  });

  it('a repeat the lineage attended carries the image again, with a note: admission is the only gate', async () => {
    const { store, image } = await makeFixture();
    const id = attachmentId(image);
    const again = await call<Looked>(look, store, { image: id }, [image], agentWith([{ name: 'look', args: { image: id } }]));
    expect(again[TOOL_ATTACHMENTS_KEY]).toEqual([image]);
    expect(again.note).toMatch(/looked at this image before/);
    expect((await call<Looked>(look, store, { image: id }, [image], agentWith())).note).toBeUndefined();
  });
});
