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
