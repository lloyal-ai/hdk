/**
 * The sherpa-onnx runtime, as every service it serves meets it: its addon, and a recording as that addon reads one.
 *
 * The engine is an addon the app installs, not something this repository ships: `sherpa-onnx-node` is an optional
 * peer dependency, so a harness that names no sherpa runtime pays nothing. Its absence is declared through a
 * runtime's `needs`, which the machine step asks before any download.
 *
 * @category Rig
 */
import { peerAddon } from './addon';

/** The addon: `LLOYAL_SHERPA_MODULE` names one installed elsewhere. */
const addon = peerAddon({ runtime: 'sherpa', pkg: 'sherpa-onnx-node', override: 'LLOYAL_SHERPA_MODULE' });
/** Why this machine cannot run the sherpa runtime. */
export const sherpaNeeds = addon.needs;
/** The part of the addon a provider uses: the caller's substitute, else the installed one. */
export const sherpaModule = addon.module;

/** A recording as the addon reads it. */
export interface SherpaWave {
  readonly samples: Float32Array;
  readonly sampleRate: number;
}

/** The addon's reader of a recording on disk. `enableExternalBuffer` is passed as `false` by every caller: the
 *  default hands back memory the addon owns, which an Electron host refuses, and a provider must not depend on
 *  which host runs it. */
export type SherpaReadWave = (file: string, enableExternalBuffer?: boolean) => SherpaWave;
