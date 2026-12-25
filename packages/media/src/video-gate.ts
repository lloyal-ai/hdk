/**
 * The live video pixel gate: how a captured frame is reduced to luma and compared with the last sent baseline.
 *
 * The screen profile skips a caret blink and catches a changed sender domain at 640 px; the camera default is more
 * tolerant of noise and is overridable by the harness. These are pure functions over pixel arrays, shared by the
 * browser capture and the tests.
 */

/** How many pixels must move by how much luma before a live frame group is sent. */
export interface VideoGateProfile {
  /** A pixel counts as changed when its luma differs by more than this many steps of 255. */
  lumaStep: number;
  /** How many changed pixels at 640 px make a frame group worth sending. */
  minPixels: number;
}

/** The frame edge at which `VideoGateProfile.minPixels` is stated. */
export const GATE_REFERENCE_EDGE_PX = 640;

/** Scale a gate profile from its 640 px reference to another frame edge. */
export function gateProfileAtEdge(profile: VideoGateProfile, frameEdgePx: number): VideoGateProfile {
  if (!Number.isFinite(frameEdgePx) || frameEdgePx <= 0) throw new RangeError('gateProfileAtEdge: frameEdgePx must be positive');
  const scale = (frameEdgePx / GATE_REFERENCE_EDGE_PX) ** 2;
  if (scale === 1) return profile;
  return { ...profile, minPixels: profile.minPixels === 0 ? 0 : Math.max(1, Math.round(profile.minPixels * scale)) };
}

/** How many pixels in two luma frames differ by more than `lumaStep`. */
export function countChangedPixels(previous: Uint8Array, next: Uint8Array, lumaStep: number): number {
  const length = Math.max(previous.length, next.length);
  let changed = 0;
  for (let i = 0; i < length; i += 1) {
    if (Math.abs((next[i] ?? 0) - (previous[i] ?? 0)) > lumaStep) changed += 1;
  }
  return changed;
}

/** Whether a frame moved enough pixels to pass the profile's gate; the first frame always passes. */
export function gateFrame(previous: Uint8Array | undefined, next: Uint8Array, profile: VideoGateProfile): { changedPixels: number; passed: boolean } {
  if (previous === undefined) return { changedPixels: 0, passed: true };
  const changedPixels = countChangedPixels(previous, next, profile.lumaStep);
  return { changedPixels, passed: changedPixels >= profile.minPixels };
}

/** Luma of an RGBA pixel buffer, one byte per pixel. */
export function lumaFromRgba(data: Uint8ClampedArray): Uint8Array {
  const pixels = Math.floor(data.length / 4);
  const luma = new Uint8Array(pixels);
  for (let i = 0, at = 0; i < pixels; i += 1, at += 4) {
    luma[i] = Math.round(0.299 * (data[at] ?? 0) + 0.587 * (data[at + 1] ?? 0) + 0.114 * (data[at + 2] ?? 0));
  }
  return luma;
}
