/**
 * The glyphs a view's controls are drawn with.
 *
 * Each is drawn in the current color at the size it is given, so it sits with a view's other icons. A hook gives
 * a control its state and its actions; a view draws its own button, and these are what it draws on it.
 *
 * @category UI
 */
import type { ReactElement } from 'react';

const drawn = (size: number) => ({
  'aria-hidden': true, width: size, height: size, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor',
  strokeWidth: 1.9, strokeLinecap: 'round', strokeLinejoin: 'round',
}) as const;

/** The microphone. */
export function MicGlyph({ size = 18 }: { size?: number }): ReactElement {
  return <svg {...drawn(size)}>
    <rect x="9" y="3" width="6" height="12" rx="3" />
    <path d="M6 10v2a6 6 0 0 0 12 0v-2M12 18v3M9 21h6" />
  </svg>;
}

/** A speaker. */
export function SpeakerGlyph({ size = 18 }: { size?: number }): ReactElement {
  return <svg {...drawn(size)}>
    <path d="M4 9.5v5h3.5L12 18.5v-13L7.5 9.5H4Z" />
    <path d="M15.5 9a4.2 4.2 0 0 1 0 6M18 6.5a7.8 7.8 0 0 1 0 11" />
  </svg>;
}
