/**
 * Acquiring what a run needs before it can work, reported step by step.
 *
 * INSTALL IS NOT BOOT. Install acquires bytes a machine does not have yet, so it happens on a
 * first run and then never again; boot loads bytes already on disk, and happens every start.
 * A run that acquires nothing, and fails at nothing, reports one thing — the empty list, its decision — and opens.
 *
 * The steps are DERIVED: the machine, the reasoning model, then every service the configuration
 * names — each one a provider, never a list a view or a boot maintains. `planInstall` is the ONE
 * derivation, and the walk never edits a step by hand: when a file the reader already has changes
 * the configuration, the steps are derived again from what was persisted and reconciled against
 * what was already done, so the artifacts a run ends with can never disagree with its manifest.
 * A step is satisfied by a spec (the block's `path`, else its `id`, else the provider's
 * derivation), and acquiring it is `resolveModel`'s walk. Retry re-resolves the step; a file adds
 * a spec and re-derives. A step failing holds the run where a view can offer those remedies, and
 * ends it where none can — and either way its row is published, whether or not any download was
 * ever expected.
 *
 * Node-only. Import from `@lloyal-labs/rig/node`.
 *
 * @category Runtime
 */
import { call, scoped, spawn } from 'effection';
import type { Operation, Stream, Subscription } from 'effection';
import { modelSettings } from './config';
import type { ModelFamily } from './config';
import type { BaseHarnessConfig, ConfigPatch } from './runner';
import { checkMachine, gb, refusalMessage } from './machine';
import { catalogEntry, isModelPresent, resolveModel, slotOf } from './models';
import type { ArchiveFormat, ModelCatalogEntry, ModelRole, ModelSpec } from './models';
import { archiveFor, configuredServices, machineNeeds, serviceRequirements } from './provision';
import type { ServiceArtifacts, ServiceRequirement } from './provision';
import { setPath } from './config-paths';
import type { InstallCommand, InstallStep, InstallStepEvent } from './install-protocol';

/** A step that fills a slot: what acquires it, and the archive format it fills.
 *
 *  `refused` is a step whose block selects nothing it can — carried as the step's failure until a file gives it a
 *  spec, and never resolved, because a slot may still hold what an earlier configuration put there. */
export interface AcquireStep extends InstallStep {
  role: ModelRole;
  spec?: ModelSpec;
  refused?: string;
  /** The archive this step fills, from the runtime its block names — decided once, at plan time. */
  format: ArchiveFormat;
}

/** A step that acquires nothing: the machine check and its verdict. Modelled apart from {@link AcquireStep} so
 *  `role`, `spec` and `format` exist only where they mean something. */
export interface MachineStep extends InstallStep {
  role?: undefined;
  spec?: undefined;
  refused?: undefined;
  format?: undefined;
}

export type PlannedStep = MachineStep | AcquireStep;

/** Whether a step's block takes a `path` — the one condition under which a file the reader already has can stand in. */
const takesFile = (id: string): boolean => `model.${id}.path` in modelSettings;

/**
 * Whether a file would BIND for this service: the block as a chosen file leaves it — the path beside whatever
 * the block already says, the id included, since a persisted path outranks the committed id without removing
 * it — put to the row's own refusal. A catalog embedding whose pooling only the catalog knew cannot take a
 * file until the block says its pooling; one that says it, or contradicts the catalog, can.
 */
function fileWouldBind(request: ServiceRequirement, model: ModelFamily): boolean {
  const changed = structuredClone(model);
  setPath(changed, `${request.role}.path`, '/a/file.gguf');
  try { request.select(changed); return true; } catch { return false; }
}

const message = (err: unknown): string => (err instanceof Error ? err.message : String(err));

/** What a spec acquires and where it goes, for a reader: the catalog's name and the slot, or the file's own name and path. */
function acquires(role: ModelRole, spec: ModelSpec, format: ArchiveFormat): Pick<InstallStep, 'model' | 'slot'> {
  if (spec.path) return { model: spec.path.split('/').pop() ?? spec.path, slot: spec.path };
  if (spec.id) return { model: catalogEntry(role, spec.id)?.label ?? spec.id, slot: slotOf(role, spec.id, format) };
  return {};
}

/**
 * The steps this run performs, in order, from the model family alone: the machine, the reasoning model, then
 * every service whose block is present, each with its spec. A block that selects nothing it can — a
 * `reranker: {}`, a vision block under a `path:` llm — is refused before anything runs; mid-walk, where a
 * persisted change re-derives the steps, `lenient` returns that step as failed with the refusal as its note
 * instead. A step's label is framework words: the model, and each service's model by the service's name;
 * beside it, the model's own name and the slot it fills, for the reader watching it arrive.
 */
export function planInstall(model: ModelFamily, opts: { lenient?: boolean } = {}): PlannedStep[] {
  // A step the derivation refuses: failed with the refusal as its note. Whether a file is offered is the
  // step's `file`, decided the same way for a pending step and a failed one: only where a file would bind.
  const refuse = (step: PlannedStep, err: unknown): void => {
    if (!opts.lenient) throw err;
    step.status = 'failed';
    step.refused = message(err);
    step.note = step.refused;
  };
  const llm = model.llm ?? {};
  const llmSpec: ModelSpec | undefined = llm.path ? { path: llm.path } : llm.id ? { id: llm.id } : undefined;
  const llmStep: AcquireStep = { id: 'llm', label: 'Downloading the reasoning model', status: 'pending', role: 'llm', format: archiveFor(model, 'llm'), file: takesFile('llm') };
  if (llmSpec) {
    try {
      Object.assign(llmStep, { spec: llmSpec }, acquires('llm', llmSpec, llmStep.format));
    } catch (err) {
      refuse(llmStep, err);
    }
  }
  const machine: MachineStep = { id: 'machine', label: 'This machine', status: 'pending' };
  const steps: PlannedStep[] = [machine, llmStep];
  for (const request of configuredServices(model).flatMap(name => serviceRequirements(name, model))) {
    const role = request.role;
    const step: AcquireStep = { id: role, label: `Downloading the ${request.name}`, status: 'pending', role, format: request.format, file: takesFile(role) && fileWouldBind(request, model) };
    try {
      const spec = request.select(model);
      // A projector the model chosen does not have is no step at all.
      if (!spec) continue;
      step.spec = spec;
      Object.assign(step, acquires(role, spec, step.format));
    } catch (err) {
      refuse(step, err);
    }
    steps.push(step);
  }
  return steps;
}

/** Whether a step moves bytes: a catalog id not yet in its slot. A `path`, or a slot to adopt from, is already here. */
const fetches = (projectRoot: string, step: PlannedStep): boolean =>
  step.role !== undefined && step.spec?.id !== undefined
  && !isModelPresent(projectRoot, step.role, step.spec.id, step.format);

const sameSpec = (a: ModelSpec | undefined, b: ModelSpec | undefined): boolean => a?.id === b?.id && a?.path === b?.path;

/**
 * The steps as the fresh derivation has them, with what the walk already did carried over wherever the
 * derivation agrees: a step whose spec is unchanged keeps its status and its artifact; one whose spec changed,
 * or that the fresh derivation refuses, starts again with its artifact dropped; one the fresh derivation no
 * longer has, a projector the model now chosen is not paired with, leaves with its artifact. The machine step is
 * never re-derived. Mutates `steps` in place so the reported list stays the one list.
 */
function reconcile(steps: PlannedStep[], fresh: PlannedStep[], artifacts: Record<string, string>): void {
  const before = new Map(steps.map((s) => [s.id, s]));
  const planned = new Set(fresh.map((s) => s.id));
  for (const id of Object.keys(artifacts).filter((id) => !planned.has(id))) delete artifacts[id];
  steps.length = 0;
  for (const next of fresh) {
    const prev = before.get(next.id);
    if (next.id === 'machine' && prev) { steps.push(prev); continue; }
    if (prev && !next.refused && !prev.refused && sameSpec(prev.spec, next.spec)) { steps.push(prev); continue; }
    delete artifacts[next.id];
    steps.push(next);
  }
}

export interface InstallOpts {
  projectRoot: string;
  model: ModelFamily;
  /** The box's total memory, for the machine step. */
  totalBytes: number;
  /** The environment a runtime's `needs` is judged against, passed in for the same reason `totalBytes` is. */
  env: NodeJS.ProcessEnv;
  /** Where each snapshot goes — the harness's channel, where a view can see it. */
  report: (ev: InstallStepEvent) => void;
  /** The install commands a view sends, where a view can: absent, a failed step ends the run. */
  controls?: Stream<InstallCommand, void>;
  /** How a chosen file is remembered for the next launch — the runner's own persistence, handed the patch a
   *  save takes — answering the re-layered model family. Required beside `controls`. */
  persist?: (patch: ConfigPatch<BaseHarnessConfig>) => ModelFamily;
  fetchImpl?: typeof fetch;
}

/** What the install acquired: the reasoning model, every service's artifact, and the model family as it now stands. */
export interface Installed {
  model: ModelFamily;
  llm: string;
  services: ServiceArtifacts;
}

/** One attempt at a step: the artifact, or the command that interrupted it, or the failure. */
type Attempt = { artifact: string } | { command: InstallCommand } | { error: unknown };

/**
 * Acquire everything the model family names. Nothing is fetched before the machine is checked, nor under a
 * block that selects nothing — that step's refusal is a published failed row, held first where a view can
 * give it a file; nothing is loaded here at all. Throws when the run cannot proceed — the machine refused, a
 * step failed with no view to hold for, the reader stopped it — with the message the boot ends on, after its
 * row is on the wire.
 */
export function* install(opts: InstallOpts): Operation<Installed> {
  let model = opts.model;
  // Planned leniently: a block that selects nothing is a step that FAILS — published, before a byte is fetched,
  // and held where a view can act, since a file may satisfy it — rather than a throw before anything is on
  // the wire, which a desktop's view would read as a run that acquires nothing.
  const steps = planInstall(model, { lenient: true });
  // Subscribed once, before anything runs: a command a view sends between one attempt and the next is
  // buffered here, where a fresh subscription per attempt would have missed it.
  const controls: Subscription<InstallCommand, void> | undefined = opts.controls ? yield* opts.controls : undefined;
  // A view hears from the install once there is something it must act on or wait through: a step that
  // fetches, or a step that failed — whichever comes first. Silent otherwise until the end, where every run
  // says the one thing a view that asks must be told: the empty list, the decision that nothing (more) is
  // acquired. A placement announces its binding before the install runs, so no session phase can say it.
  let announced = false;
  const send = (): void => opts.report({ type: 'install:step', steps: steps.map(({ role: _r, spec: _s, refused: _f, format: _fm, ...step }) => ({ ...step })) });
  const publish = (): void => { announced = true; send(); };
  const set = (step: PlannedStep, patch: Partial<InstallStep>): void => {
    Object.assign(step, patch);
    if (patch.status === 'failed' && !announced) publish();
    else if (announced) send();
  };

  // The machine, before a byte is fetched — and on every start, since weights carried onto a box too small for
  // them fail as hard as ones downloaded onto it. A model with no class is trusted by possession.
  const [machine, llmStep] = steps;
  const entry: ModelCatalogEntry | undefined = llmStep.spec?.id ? catalogEntry('llm', llmStep.spec.id) : undefined;
  // One verdict about this machine, judged in one place from both kinds of fact: what the configuration's runtimes
  // need that is not here, and whether the box can hold the model chosen. No remedy of a view's — a retry, a
  // file, a new engine — changes either, so the row carries the whole refusal.
  const verdict = entry ? checkMachine(entry, opts.totalBytes) : null;
  const refusals = [
    ...machineNeeds(model, opts.env),
    ...(verdict !== null && !verdict.ok ? [refusalMessage(verdict, entry!.label)] : []),
  ];
  if (refusals.length > 0) {
    const refusal = refusals.join('; ');
    set(machine, { status: 'failed', note: refusal });
    throw new Error(refusal);
  }
  if (verdict) machine.note = `${gb(verdict.totalBytes)} · ${gb(verdict.neededBytes)} needed`;
  machine.status = 'done';
  if (steps.some((step) => fetches(opts.projectRoot, step))) publish();

  const artifacts: Record<string, string> = {};
  // The walk resumes from the earliest step not yet done, so a step a persisted change sent back to pending —
  // a model replaced by a file, the projector that derived from it — is run again in its place. A refused step
  // comes before any of them: nothing downloads under a configuration that cannot complete.
  const next = (): number => {
    const refused = steps.findIndex((s) => s.refused && s.status !== 'done');
    return refused !== -1 ? refused : steps.findIndex((s) => s.id !== 'machine' && s.status !== 'done');
  };
  for (let i = next(); i !== -1; i = next()) {
    const candidate = steps[i];
    // `next()` never targets the machine step, and narrowing says so rather than an assertion.
    if (candidate.role === undefined) continue;
    const step: AcquireStep = candidate;
    let attempt: Attempt;
    if (step.refused) {
      // Nothing to resolve: a slot may still hold what an earlier configuration put there, and adopting it
      // would be exactly the wrong model. The refusal stands until a file gives the step a spec.
      attempt = { error: new Error(step.refused) };
    } else {
      set(step, { status: 'running', got: undefined, total: undefined, note: undefined });
      attempt = yield* attemptStep(step, opts, controls, (got, total) => set(step, { got, total }));
    }
    if ('artifact' in attempt) {
      artifacts[step.id] = attempt.artifact;
      set(step, { status: 'done', got: undefined, total: undefined, ...(step.spec?.id ? { note: catalogEntry(step.role, step.spec.id)?.label ?? step.spec.id } : {}) });
      continue;
    }
    if ('error' in attempt) set(step, { status: 'failed', note: message(attempt.error) });
    if (!controls) throw 'error' in attempt ? attempt.error : new Error('a command arrived with nothing to carry it');
    // Hold for a command the walk can act on. A command it cannot act on — a file for a step that takes none,
    // a file nothing could remember — is said in this step's row, and the hold continues; nothing from the wire
    // reaches the walk or the disk unchecked.
    let command: InstallCommand | undefined = 'command' in attempt ? attempt.command : undefined;
    for (;;) {
      command ??= yield* nextCommand(controls);
      if (command.type === 'install:quit') throw new Error('the install was stopped');
      if (command.type === 'install:retry') break;
      const refused = fileRefusal(steps, command.step);
      if (refused) { set(step, { status: 'failed', note: refused }); command = undefined; continue; }
      if (!opts.persist) throw new Error('install: a file was chosen, but nothing here can remember it — `persist` is required beside `controls`');
      // Remembered first, then the steps derived again from what was remembered: the file's own step, and
      // every step whose selection followed from the one that changed.
      try {
        const patch: ConfigPatch<BaseHarnessConfig> = {};
        setPath(patch, `model.${command.step}.path`, command.path);
        model = opts.persist(patch);
      } catch (err) {
        set(step, { status: 'failed', note: `the file could not be remembered: ${message(err)}` });
        command = undefined;
        continue;
      }
      reconcile(steps, planInstall(model, { lenient: true }), artifacts);
      if (steps.some((s) => s.status === 'failed')) publish();
      else if (announced) send();
      break;
    }
    // A retry runs this step again from its spec as it now stands; a file runs the walk again from the earliest
    // step it touched.
  }

  steps.length = 0;
  send();
  const { llm: reasoning, ...services } = artifacts;
  return { model, llm: reasoning, services };
}

/** Why a file cannot stand in for the step a command names: no such step, or a step whose block takes no file. */
function fileRefusal(steps: readonly PlannedStep[], id: string): string | undefined {
  const target = steps.find((s) => s.id === id);
  if (!target) return `no step is called "${id}"`;
  if (!target.file) return `"${target.label}" does not take a file`;
  return undefined;
}

/** Run one step under its controls: a command that arrives while it downloads stops the download and is the outcome. */
function attemptStep(step: AcquireStep, opts: InstallOpts, controls: Subscription<InstallCommand, void> | undefined, onProgress: (got: number, total: number) => void): Operation<Attempt> {
  return scoped(function* () {
    const controller = new AbortController();
    let command: InstallCommand | undefined;
    if (controls) {
      yield* spawn(function* () {
        for (let next = yield* controls.next(); !next.done; next = yield* controls.next()) {
          command = next.value;
          controller.abort();
        }
      });
    }
    try {
      const artifact = yield* call(() =>
        resolveModel({
          projectRoot: opts.projectRoot,
          role: step.role,
          spec: step.spec,
          format: step.format,
          onProgress,
          signal: controller.signal,
          ...(opts.fetchImpl ? { fetchImpl: opts.fetchImpl } : {}),
        }),
      );
      return command ? { command } : { artifact };
    } catch (error) {
      return command ? { command } : { error };
    }
  });
}

/** Hold for the reader's next command. */
function* nextCommand(controls: Subscription<InstallCommand, void>): Operation<InstallCommand> {
  const next = yield* controls.next();
  if (next.done) throw new Error('the install was stopped');
  return next.value;
}
