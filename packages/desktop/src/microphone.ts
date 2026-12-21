/**
 * Compatibility facade for audio-only microphone permission handling.
 *
 * Shared TCC state, refusal dialogs, main-frame enforcement, and unified
 * microphone/camera/screen permissions live in `./media`.
 *
 * @category Desktop
 */
import type { Session, WebContents } from 'electron';
import { installMediaPermissions, microphoneConsent, prepareMicrophone, snapshotMediaOpts } from './media';

export { microphoneConsent, prepareMicrophone };

/** Grant audio capture to the main frame of windows `owns` vouches for, after consent, and deny every other request. */
export function allowMicrophone(
  ses: Session,
  owns: (contents: WebContents | null) => boolean,
  consent?: (contents: WebContents | null) => Promise<boolean>,
): void {
  const { opts } = snapshotMediaOpts({ consent: { microphone: consent } });
  installMediaPermissions(ses, owns, {
    video: false,
    display: false,
    ...opts,
  });
}
