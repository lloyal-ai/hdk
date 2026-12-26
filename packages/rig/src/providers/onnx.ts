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
import type { Operation } from 'effection';
import { acquire } from '../acquire';
import { peerAddon } from './addon';

/** The addon: `LLOYAL_ONNX_MODULE` names one installed elsewhere. */
const addon = peerAddon({ runtime: 'onnx', pkg: 'onnxruntime-node', override: 'LLOYAL_ONNX_MODULE' });
/** Why this machine cannot run the ONNX runtime. */
export const onnxNeeds = addon.needs;
/** The part of the addon a provider uses: the caller's substitute, else the installed one. */
export const onnxModule = addon.module;

/** One output tensor from the ONNX runtime: values and, when the model reports it, their shape. */
export interface OnnxOutput {
  readonly data: ArrayLike<number | bigint>;
  readonly dims?: readonly number[];
}

/** The part of an ONNX session a provider uses. Passed in, so tests need no native addon. */
export interface OnnxSession {
  readonly inputNames: readonly string[];
  readonly outputNames: readonly string[];
  run(feeds: Record<string, unknown>): Promise<Record<string, OnnxOutput>>;
  release(): Promise<void>;
}

/** The part of `onnxruntime-node` providers use. */
export interface OnnxModule {
  readonly InferenceSession: { create(path: string, options?: unknown): Promise<OnnxSession> };
  readonly Tensor: new (type: 'float32', data: Float32Array, dims: readonly number[]) => unknown;
}

/** Session options shared by every ONNX model this rig opens. */
const SESSION_OPTIONS = { executionMode: 'sequential', interOpNumThreads: 1, graphOptimizationLevel: 'all' } as const;

/** Open one ONNX session for the calling scope, releasing it when the scope ends. */
export function* openOnnxSession(onnx: OnnxModule, path: string): Operation<OnnxSession> {
  return yield* acquire(
    () => onnx.InferenceSession.create(path, SESSION_OPTIONS),
    (session) => session.release(),
  );
}
