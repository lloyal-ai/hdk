/**
 * @file `@lloyal-labs/media` — content, and the media that becomes it.
 *
 * This entry is **pure and browser-safe**: OCI shapes, the two ports a harness
 * injects, and the resolver replay runs. It imports nothing from the rest of
 * the HDK, which is what makes it a dependency root — `agents` and `rig` both
 * depend on it, and it depends on neither.
 *
 * Anything needing a runtime — the image normalizer (`sharp`), the filesystem
 * layout — is behind `@lloyal-labs/media/node`. The split is the boundary, not
 * a convention: `.` cannot import `./node`.
 *
 * **Two senses of "media" meet here.** OCI's sense is *typed bytes*
 * (`mediaType`, `sniffMediaType`); the modality sense is *pictures and sound*
 * (what a projector decodes). The format half is indifferent to modality — a
 * video or a rasterized page is the same manifest graph as an image.
 */
export {
  asAttachment, ATTACHMENT_ARTIFACT_TYPE, commitManifest, copyDescriptor, DERIVE_PREFIX, DIGEST_PATTERN,
  EMPTY_DESCRIPTOR, MANIFEST_TYPE, representationsOf, ROLE_ANNOTATION, sourceOf, uniqueAttachments,
} from './attachment';
export type { Attachment, AttachmentManifest, Descriptor } from './attachment';

export { ContentLost, NullAttachmentStore } from './store';
export type { AttachmentStore } from './store';

// What a root is, read from its manifest by the same rules, over the content plane or from the store.
export { assetFrom, assetNeeds, readAsset } from './asset';
export type { Asset, AssetManifest } from './asset';

export { materialize, materializeImages, NoContentIngress } from './ingress';
export type { ContentIngress, MaterializeOpts, PreparedContent, ProjectorInput } from './ingress';

export { imageSize, PROJECTOR_FORMATS, sniffMediaType, UNKNOWN_MEDIA_TYPE, VIDEO_CONTAINER_TYPES } from './media-type';

// A video: frames composed by the host into one attachment, its transcript
// beside them, its timeline in the config slot.
export {
  checkVideoFrames, composeVideo, durationRefusal, frameGroupRefusal, frameRootRefusal, isVideoContainer, markInterval, resolveSoundtrack, resolveVideo, soundtrackRefusal, videoInput, videoWindow,
} from './video';
export type { VideoFramesCheck, VideoInput, VideoInputOptions } from './video';
// What a stored video is: its config type, its timeline and transcript, and the guards that read them back.
export { asTranscript, asVideoMeta, isMs, timelineRefusal, TRANSCRIPT_MEDIA_TYPE, VIDEO_CONFIG_TYPE } from './video-format';
export type { Transcript, VideoMeta, VideoSampling } from './video-format';
export { countChangedPixels, GATE_REFERENCE_EDGE_PX, gateFrame, gateProfileAtEdge, lumaFromRgba } from './video-gate';
export type { VideoGateProfile } from './video-gate';
export type { CaptureStatus } from './capture-status';

// Reading a clip through any decoder: the decoder contract, and the procedure that samples,
// stamps, mixes and cuts, written once against it. The page's decoder is in `./client`.
export {
  clipDurationMs, clipEndSample, fitEdge, frameTimes, pcm16Wav, prepareVideo, quietChunks, quietestCut, sampleFrames,
  SoundtrackCutter, soundtrackDecimation, soundtrackWindowMs, soundtrackWindows,
} from './clip';
export type { ClipDecoder, DecodedSound, PreparedVideo, PrepareProgress, SampledFrame, ShownFrame, SoundtrackWindow } from './clip';

// The document sidecar — facts about a document, kept in its manifest's config
// slot. Pure data and a guard; a reader branches on DOCUMENT_CONFIG_TYPE.
export { DOCUMENT_CONFIG_TYPE, asDocumentMeta, pagesOf } from './document';
export type { DocumentMeta, SectionOrigin } from './document';

export { AUDIO_CONFIG_TYPE, AUDIO_MEDIA_TYPE, DEFAULT_AUDIO_ADMISSION, audioAdmission, commonAdmission, audioLimitsAt, asAudioMeta, decodePcmWav, inspectPcmWav, resolveAudio, WAV_HEADER_BYTES } from './audio';
export type { AdmittedAudio, AudioAdmission, AudioLimits, AudioMeta } from './audio';

// The client half of the content plane: every door derived from the one origin a
// bridge reports, and the citation grammar, written and read here, that a view resolves against its own roots.
export {
  ATTACHMENT_SCHEME, attachmentId, blobUploadsUrl, configUrl, ingestMedia, ingressUrl, isAttachmentUrl, manifestUrl, momentAddress,
  namedRoots, pageAddress, parseAttachmentHref, parseAttachmentMoment, pushBlob, representationUrl, resolvePrefix, sourceUrl,
} from './content-urls';

// What a name a model passes back in a tool call answers to.
export { byName } from './reference';
