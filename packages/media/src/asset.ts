/**
 * @file What a root IS, read from its manifest: a picture, a document with its
 * sidecar, or a video with its timeline.
 *
 * The rules are written once for any transport. {@link assetNeeds} says which
 * blobs reading a manifest takes, and {@link assetFrom} makes the asset from
 * the manifest and those blobs, however they were fetched: over the content
 * plane by a page, or from the store by the host.
 */
import { EMPTY_DESCRIPTOR, representationsOf, sourceOf } from './attachment';
import { asDocumentMeta, DOCUMENT_CONFIG_TYPE } from './document';
import type { DocumentMeta } from './document';
import { PROJECTOR_FORMATS } from './media-type';
import { asTranscript, asVideoMeta, TRANSCRIPT_MEDIA_TYPE, VIDEO_CONFIG_TYPE } from './video';
import type { Transcript, VideoMeta } from './video';

/**
 * What a root is.
 *
 * @category Media
 */
export type Asset =
  | { kind: 'image' }
  | { kind: 'document'; meta: DocumentMeta; /** The ingest retained the original file. */ source: boolean }
  | {
      kind: 'video'; meta: VideoMeta;
      /** The original was retained and can be played. */ source: boolean;
      /** What the soundtrack said, when it was transcribed. */ transcript?: Transcript;
    };

/**
 * A manifest as it is read, from a store or as JSON over the content plane:
 * the fields reading it as an {@link Asset} looks at.
 *
 * @category Media
 */
export interface AssetManifest {
  config?: { mediaType?: string };
  layers?: readonly { mediaType?: string; annotations?: Record<string, string> }[];
}

const layersOf = (manifest: AssetManifest) => ({ layers: manifest.layers ?? [] });

/** What a manifest's blobs give one kind of root: its config and transcript parsed as JSON, and whether its
 *  original was kept. */
interface Read { manifest: AssetManifest; config: unknown; transcript: unknown; source: boolean }

/**
 * Each kind of root by its config type: whether reading it takes the config
 * blob, whether it looks for a transcript among its representations, and the
 * asset it makes, or none when what it is read from does not read back.
 */
const KINDS = new Map<string, { config: boolean; transcript: boolean; asset(read: Read): Asset | null }>([
  [VIDEO_CONFIG_TYPE, {
    config: true, transcript: true,
    asset: ({ config, transcript, source }) => {
      const meta = asVideoMeta(config);
      const said = transcript === undefined ? null : asTranscript(transcript);
      return meta ? { kind: 'video', meta, source, ...(said ? { transcript: said } : {}) } : null;
    },
  }],
  [DOCUMENT_CONFIG_TYPE, {
    config: true, transcript: false,
    asset: ({ config, source }) => {
      const meta = asDocumentMeta(config);
      return meta ? { kind: 'document', meta, source } : null;
    },
  }],
  // A picture has no config of its own, and what entered the cache is something the projector decodes.
  [EMPTY_DESCRIPTOR.mediaType, {
    config: false, transcript: false,
    asset: ({ manifest }) =>
      (representationsOf(layersOf(manifest)).some((layer) => PROJECTOR_FORMATS.includes(layer.mediaType ?? '')) ? { kind: 'image' } : null),
  }],
]);

/**
 * What reading a manifest as an {@link Asset} takes beyond the manifest: its
 * config blob, and the representation that holds a transcript, by its index
 * among the representations.
 *
 * @category Media
 */
export function assetNeeds(manifest: AssetManifest): { config: boolean; transcript: number | null } {
  const kind = KINDS.get(manifest.config?.mediaType ?? '');
  const at = kind?.transcript ? representationsOf(layersOf(manifest)).findIndex((layer) => layer.mediaType === TRANSCRIPT_MEDIA_TYPE) : -1;
  return { config: kind?.config ?? false, transcript: at < 0 ? null : at };
}

/**
 * The {@link Asset} a manifest makes with the blobs {@link assetNeeds} names,
 * each parsed as JSON: `null` for a root that is none of the three (a
 * recording), or a video or document whose config does not read back. A
 * transcript that does not read back is left out.
 *
 * @category Media
 */
export function assetFrom(manifest: AssetManifest, config?: unknown, transcript?: unknown): Asset | null {
  const kind = KINDS.get(manifest.config?.mediaType ?? '');
  return kind?.asset({ manifest, config, transcript, source: sourceOf(layersOf(manifest)) !== undefined }) ?? null;
}
