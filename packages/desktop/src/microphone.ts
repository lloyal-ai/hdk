/**
 * Compatibility facade for audio-only microphone permission handling.
 *
 * Shared TCC state, refusal dialogs, and unified microphone/camera/screen
 * permissions live in `./media`.
 *
 * @category Desktop
 */
import type { Session, WebContents } from 'electron';
import { installMediaPermissions, microphoneConsent, prepareMicrophone } from './media';

export { microphoneConsent, prepareMicrophone };

/** Grant audio capture to the windows `owns` vouches for, after consent, and deny every other request. */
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
