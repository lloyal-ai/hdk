/**
 * The ONNX runtime, as every service it serves meets it: its addon.
 *
 * It runs a model exported to ONNX as the model's authors published it, so a service whose model no other engine
 * here loads has somewhere to run. The engine is an addon the app installs, not something this repository ships:
 * `onnxruntime-node` is an optional peer dependency, so a harness that names no ONNX runtime pays nothing. Its
 * absence is declared through a runtime's `needs`, which the machine step asks before any download.
 *
 * @category Rig
 */
import { peerAddon } from './addon';

/** The addon: `LLOYAL_ONNX_MODULE` names one installed elsewhere. */
const addon = peerAddon({ runtime: 'onnx', pkg: 'onnxruntime-node', override: 'LLOYAL_ONNX_MODULE' });
/** Why this machine cannot run the ONNX runtime. */
export const onnxNeeds = addon.needs;
/** The part of the addon a provider uses: the caller's substitute, else the installed one. */
export const onnxModule = addon.module;
