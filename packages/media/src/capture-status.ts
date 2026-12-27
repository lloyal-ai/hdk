/**
 * Telemetry from a live video capture: how many frames were sampled, how many groups the pixel gate rejected,
 * and the last sample/emit times on the track clock. Pure data so the page capture and the view protocol share one
 * shape without pulling the browser decoder into the root entry.
 *
 * @category Media
 */
export interface CaptureStatus {
  sampled: number;
  rejected: number;
  lastSampleAt: number;
  lastEmitAt?: number;
  lastChangedPixels?: number;
  /** Track-clock time of the last sampled frame that passed the pixel gate. */
  lastChangedAt?: number;
}
