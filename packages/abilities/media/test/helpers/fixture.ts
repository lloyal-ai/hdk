/**
 * What a conversation may have shared, in a real file store, admitted and composed by media itself: a picture, a
 * video whose soundtrack was transcribed, one whose soundtrack was not, a silent one, and a document.
 */
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import sharp from 'sharp';
import { run } from 'effection';
import { createContentIngress, FileAttachmentStore } from '@lloyal-labs/media/node';
import { composeVideo, DOCUMENT_CONFIG_TYPE } from '@lloyal-labs/media';
import type { Attachment } from '@lloyal-labs/media';
import { Agent, Attachments, CallingAgent } from '@lloyal-labs/lloyal-agents';
import type { FormatConfig, Tool, ToolContext, ToolHistoryEntry } from '@lloyal-labs/lloyal-agents';
import { pcmWav } from '../../../../media/test/fixtures/audio';

const SAMPLING = { fps: 4, timestampIntervalMs: 5000, maxFrames: 64 };
export const SAID = { provenance: { model: 'asr' }, segments: [{ startMs: 0, endMs: 600, text: 'a red square' }] };
const SIDECAR = {
  title: 'A paper', pageCount: 1, sections: [], figures: [], tables: [],
  pages: [{ page: 1, startLine: 1, endLine: 1, chars: 5, imageObjects: 0, pathObjects: 0, taggedTables: 0, taggedFigures: 0 }],
  derive: {
    profile: 'pdf.v1', pdfium: 'test', dpi: 72, maxSide: 1, maxPixels: 1, format: 'image/png', renderedPages: 0,
    maxFigures: 0, maxTextPages: 1, tagged: false, structCoverage: 0, truncated: false,
  },
};

const picture = async (r: number, g: number, b: number): Promise<Uint8Array> =>
  new Uint8Array(await sharp({ create: { width: 32, height: 32, channels: 3, background: { r, g, b } } }).png().toBuffer());

export interface Fixture {
  store: FileAttachmentStore;
  image: Attachment;
  /** Four frames at 0, 250, 500 and 750 ms of a 1000 ms clip, and what was said in it. */
  video: Attachment;
  /** Two frames and a soundtrack nobody transcribed. */
  untranscribed: Attachment;
  /** Two frames and no soundtrack. */
  silent: Attachment;
  doc: Attachment;
}

export async function makeFixture(): Promise<Fixture> {
  const store = new FileAttachmentStore(mkdtempSync(join(tmpdir(), 'media-ability-')));
  const ingress = createContentIngress(store);
  const image = await ingress.ingest(await picture(255, 0, 0));
  const colours = [[255, 0, 0], [0, 255, 0], [0, 0, 255], [255, 255, 0]];
  const frames = await Promise.all(colours.map(async ([r, g, b], i) => ({ root: await ingress.ingest(await picture(r, g, b)), tMs: i * 250 })));
  const video = await composeVideo(store, { frames, sampling: SAMPLING, durationMs: 1000, transcript: SAID });
  const soundtrack = [{ root: await ingress.ingest(pcmWav({ frames: 8000 })), startMs: 0, endMs: 500 }];
  const untranscribed = await composeVideo(store, { frames: frames.slice(0, 2), sampling: SAMPLING, durationMs: 500, soundtrack });
  const silent = await composeVideo(store, { frames: frames.slice(0, 2), sampling: SAMPLING, durationMs: 500 });
  const doc = store.putAttachment({
    representations: [store.putBlob(new TextEncoder().encode('Hello'), 'text/markdown')],
    config: { mediaType: DOCUMENT_CONFIG_TYPE, bytes: new TextEncoder().encode(JSON.stringify(SIDECAR)) },
  });
  return { store, image, video, untranscribed, silent, doc };
}

/** A real agent whose lineage has attended the given results: what the pool books once a result is prefilled. */
export function agentWith(history: readonly { name: string; args: Record<string, unknown> }[] = []): Agent {
  const agent = new Agent({ id: 1, parentId: 0, branch: { handle: 1 } as never, fmt: {} as FormatConfig, parent: null });
  for (const { name, args } of history) {
    agent.recordToolResult({ name, args: JSON.stringify(args), resultCells: 100, contextAfterPercent: 80, timestamp: 0, outcome: 'toolResult' } as ToolHistoryEntry);
  }
  return agent;
}

/** Call a tool as the pool does: the store in scope, the run's assets handed to the call, and the calling agent. */
export function call<T = Record<string, unknown>>(tool: Tool, store: FileAttachmentStore, args: Record<string, unknown>, attachments: readonly Attachment[], agent?: Agent): Promise<T> {
  return run(function* () {
    yield* Attachments.set(store);
    if (agent) yield* CallingAgent.set(agent);
    return (yield* tool.execute(args, { attachments } as unknown as ToolContext)) as T;
  });
}
