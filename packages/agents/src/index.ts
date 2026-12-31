export {
  Ctx,
  Store,
  Events,
  Trace,
  TraceParent,
  GrantStoreCtx,
  WindDown,
  CancelAgent, Pause,
  Attachments, Ingress, PoolDefaults, NSeqMax,
} from './context';
export { Tool, ToolRetryError } from './Tool';
export type {
  Outcome, GuardInput, ToolGuard, Completion, ExecuteDecision, AdmitDecision, AfterAdmitDecision, ToolLifecycleHooks, ReturnDecision,
} from './Tool';
export { Agent } from './Agent';
export type { AgentStatus, ResultSource, FormatConfig, ToolHistoryEntry } from './Agent';
export { DefaultAgentPolicy, isGuardOverrides, policyFromBudget, budgetPolicyOpts } from './AgentPolicy';
export type { AgentPolicy, ProduceAction, RecoveryAction, IdleReason, PolicyConfig, DefaultAgentPolicyOpts, GuardScope, GuardOverrides, Budget, PromptText, PromptOf, NudgeInput } from './AgentPolicy';
export { defaultAfterExecute, defaultBeforeAdmit, defaultAfterAdmit, retryUpTo } from './hooks';
export { CallingAgent } from './context';
export { NULL_SCORER } from './scorer';
export type { EntailmentScorer } from './scorer';
export { buildUserDelta, buildToolResultDelta } from '@lloyal-labs/sdk';
export { useAgent, agent } from './use-agent';
export type { UseAgentOpts } from './use-agent';
export { agentPool } from './create-agent-pool';
export type { CreateAgentPoolOpts } from './create-agent-pool';
export { ClosedTurnRefused, EvictionRefused, ExtensionRefused, FastForwardRefused, SpawnRefused } from './spawns';
export type { ParallelOptions } from './orchestrators';
export { useAgentPool } from './agent-pool';
export { ContextPressure } from './pressure';
export { createToolkit } from './toolkit';
export { initAgents } from './init';
export { withSpine } from './spine';
export { NullTraceWriter, JsonlTraceWriter } from './trace-writer';
export { writeTrace } from './emit';
export type { TraceBody } from './emit';
// The content vocabulary is NOT re-exported. It lives in `@lloyal-labs/media`
// and eighteen symbols of it used to surface here, in the package whose job is
// orchestration — `agents` NAMES attachments, it does not define them. What it
// does own is the barrier that drives the two ports across a batch.
export { prepareBatch } from './prepare-content';
// The one member of the framework-channel namespace a TOOL writes. The other
// two are framework→model and no tool author ever sets them, so they stay
// internal rather than growing the surface to describe a convention.
export { TOOL_ATTACHMENTS_KEY } from './Tool';
export { useTraceScope } from './trace-scope';
export { renderTemplate, guardedInput } from './prompt';
export type { MissingInput } from './prompt';
export { stripDanglingToolCall } from './capture';
export { reduce, waitUntilSettled, makePermits } from './combinators';
export type { Permits } from './combinators';
export { parallel, chain, fanout, dag } from './orchestrators';
export type { SpawnSpec, ChainStep, DAGNode, Orchestrator, PoolContext, MediaEvictionOutcome } from './orchestrators';
export type { ClosedTurnEntry, ClosedTurnOutcome, SpineRefusalReason, SpineMutationOptions } from './state';
export { MODEL_INPUT_MEDIA_TYPE, MODEL_INPUT_SCHEMA, SpineHistory, SpineHistoryCtx, createModelInputManifest, encodeModelInput, modelInputOfEntry, readModelInput, storeModelInput } from './model-input';
export type { ModelInputAgent, ModelInputEntry, ModelInputManifest, ModelInputSpine, ModelInputSpineEntry } from './model-input';
export type { ClosedTurnMedia } from './media-spans';
export { extractSpineSeed, extractSpineCheckpoint, reconstructBranch, replayTurns, replayAgentTurns, replayModelInput, extractModelInput, ModelInputReplayError } from './replay';
export type { AgentTurnRecord } from './replay';
export type { BranchCheckpoint, SpineTurn } from './replay';

export type { Toolkit } from './toolkit';
export type { TraceWriter } from './trace-writer';
export type { TraceEvent, TraceId, TraceVocabulary } from './trace-types';
export type { AgentHandle } from './init';
export type { SpineOptions } from './spine';

export type {
  TraceToken,
  JsonSchema,
  ToolSchema,
  ToolContext,
  PressureThresholds,
  AgentTaskSpec,
  AgentPoolOptions,
  SpawnOutcome,
  AgentResult,
  AgentPoolResult,
  AgentEvent,
  AgentTraceEvent,
} from './types';

export type { GrantStore } from './grant-store';
