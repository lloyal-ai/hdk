import { describe, it, expect } from 'vitest';
import { attachmentId } from '@lloyal-labs/media';
import { MediaSource } from '../src/source';
import { makeFixture } from './helpers/fixture';

describe('the media source', () => {
  it('reads the attachments a run is staged with', async () => {
    const { store } = await makeFixture();
    expect(new MediaSource(store, []).readsAttachments).toBe(true);
  });

  it('lists the images and videos among them by id, a video with its length and what was said in it', async () => {
    const { store, image, video, untranscribed, silent, doc } = await makeFixture();
    const { toc } = new MediaSource(store, []).promptData([image, video, untranscribed, silent, doc]);
    expect(toc.split('\n')).toEqual([
      `${attachmentId(image)}: image`,
      `${attachmentId(video)}: video, 1.0 s long, with what was said in it`,
      `${attachmentId(untranscribed)}: video, 0.5 s long, its sound not transcribed`,
      `${attachmentId(silent)}: video, 0.5 s long, silent`,
    ]);
  });

  it('lists an item once, however often it was handed over', async () => {
    const { store, image } = await makeFixture();
    expect(new MediaSource(store, []).promptData([image, image])).toEqual({ toc: `${attachmentId(image)}: image` });
  });

  it('lists nothing when nothing it reads was handed over, so a run with no image or video leaves it out', async () => {
    const { store, doc } = await makeFixture();
    const source = new MediaSource(store, []);
    expect(source.promptData([])).toEqual({ toc: '' });
    expect(source.promptData([doc])).toEqual({ toc: '' });
  });
});
