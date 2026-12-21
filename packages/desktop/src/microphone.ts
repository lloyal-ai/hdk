/**
 * Compatibility facade for audio-only microphone permission handling.
 *
 * Shared TCC state, refusal dialogs, subframe denial, and unified
 * microphone/camera/screen permissions live in `./media`.
 *
 * @category Desktop
 */
import type { Session, WebContents } from 'electron';
import { installMediaPermissions, microphoneConsent, prepareMicrophone } from './media';

export { microphoneConsent, prepareMicrophone };

/** Grant audio capture to windows `owns` vouches for (main frame only), after consent, and deny every other request. */
export function allowMicrophone(
  ses: Session,
  owns: (contents: WebContents | null) => boolean,
  consent: (contents: WebContents | null) => Promise<boolean> = microphoneConsent,
): void {
  installMediaPermissions(ses, owns, {
    video: false,
    display: false,
    consent: { microphone: consent },
  });
}
