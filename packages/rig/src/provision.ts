/**
 * The framework's walk over the providers: the services a configuration names, each one's
 * artifact resolved into its slot, and each artifact bound through its provider into reach. Naming a
 * block is the request — `model.reranker` present means a reranker is provisioned, absent means
 * none is, whatever the abilities declare; what an ability declares is checked where it enables.
 * Resolving and binding are separate because a boot's two lifetimes differ: a served host
 * resolves once, before it listens, and binds per session; an edge boot does both at once.
 *
 * Node-only (`resolveModel` and every row's `bind` touch `node:fs` / the native runtime).
 * Import from `@lloyal-labs/rig/node`.
 *
 * @packageDocumentation
 * @category Rig
 */
import { call } from 'effection';
import type { Operation } from 'effection';
import type { ContextOptions } from '@lloyal-labs/sdk';
import type { ModelFamily } from './config';
import { archiveMismatch, resolveModel } from './models';
import type { ArchiveFormat, ModelProgress, ModelRole, ModelSpec } from './models';
import { SERVICES, Services } from './services';
import type { Service, ServiceMap } from './services';
import { providers, runtimeOf } from './providers';
import type { ModelBlock, ProviderRow } from './providers';

/**
 * The services a configuration requests: every one whose block is present, in the table's order.
 * An empty block is a request; an absent one is a decision.
 *
 * @category Rig
 */
export function configuredServices(model: ModelFamily): Service[] {
  return SERVICES.filter((name) => model[name] !== undefined);
}

/** Where the artifacts come from. */
export interface ProvisionOpts {
  /** Project root (where `models/<service>/` lives). */
  projectRoot: string;
  /** The layered model family: each service's block selects its model and carries its tuning. */
  model: ModelFamily;
  onProgress?: (service: Service, got: number, total: number) => void;
}

/** The artifact each resolved service binds from: the model file in its slot. */
export type ServiceArtifacts = Partial<Record<Exclude<ModelRole, 'llm'>, string>>;

/** Each independently verified file a service needs, including its runtime's companion when one is declared.
 *  `select` answers nothing for a companion the model chosen does not have. */
export interface ServiceRequirement {
  role: Exclude<ModelRole, 'llm'>;
  name: string;
  /** The archive this requirement fills, from the runtime its block chooses — read once, here. */
  format: ArchiveFormat;
  select(model: ModelFamily): ModelSpec | undefined;
}

export function serviceRequirements<K extends Service>(name: K, model: ModelFamily): ServiceRequirement[] {
  const row: ProviderRow<K> = providers[name];
  const format = archiveFor(model, name);
  const primary: ServiceRequirement = { role: name, name: row.name, format, select: family => specOf(name, family) };
  // The runtime a block chooses decides whether a companion file exists at all: the Cactus engine decodes its
  // own archive, so a block naming it asks for one file, not two.
  const companion = runtimeOf(name, selectedBlock(name, model)).companion;
  return companion ? [primary, {
    role: companion.role, name: companion.name,
    format: companion.archive,
    select: family => companion.select(selectedBlock(name, family)),
  }] : [primary];
}

/** A service's block with its model chosen: as it names one, by `path` or `id`, else with the one its row derives.
 *  Every hook of the row reads this, so a derived model is paired, refused and bound exactly as a named one. */
function selectedBlock<K extends Service>(name: K, model: ModelFamily): ModelBlock<K> {
  const block = (model[name] ?? {}) as ModelBlock<K>;
  // The runtime a block chooses decides what it takes when the block names nothing.
  const derived = block.path || block.id ? undefined : runtimeOf(name, block).derive?.(model);
  return derived ? { ...block, ...derived } : block;
}

/** What a block selects: its `path`, which shadows any `id` beside it, else its `id`. */
const selectionOf = (block: ModelSpec): ModelSpec | undefined =>
  block.path ? { path: block.path } : block.id ? { id: block.id } : undefined;

/** The block's selection: `path`, else `id`, else what the row derives. A block that names neither and derives
 *  nothing asked for a service and chose no model — a request nothing can satisfy, refused by the keys that would.
 *  A selection the row still cannot bind is refused here too, on the first step that can know. */
export function specOf(name: Service, model: ModelFamily): ModelSpec {
  const block: ModelSpec = selectedBlock(name, model);
  const spec = selectionOf(block);
  if (!spec) {
    throw new Error(
      `\`model.${name}\` names no model${derivationNote(runtimeOf(name, block))} — ` +
        `set \`model.${name}.id\` (a catalog id) or \`model.${name}.path\` in harness.yml`,
    );
  }
  const refused = refusalOf(name, model);
  if (refused) throw new Error(refused);
  return spec;
}

/** What the configured services need from this machine that it may not have — a runtime nobody supplied. One
 *  answer per service, from the runtime its block chooses; the machine step is the only place that asks. A service
 *  another runtime could serve is told which key chooses one: a runtime says what it needs and never knows what
 *  else is in its row. */
export function machineNeeds(model: ModelFamily, env: NodeJS.ProcessEnv): string[] {
  return configuredServices(model).flatMap((name) => {
    const why = runtimeOf(name, selectedBlock(name, model)).needs?.({ env });
    if (why === undefined) return [];
    const alternatives = Object.keys(providers[name].runtimes).length > 1;
    return [alternatives ? `${why}; or set model.${name}.runner to another runtime` : why];
  });
}

/** Which archive a service's model is: what the runtime its block chooses declares. The reasoning model is GGUF. A
 *  companion's archive is its runtime's to say, and {@link runtimeOf} answers it. The walk asks this, so it never
 *  names an engine. */
export function archiveFor(model: ModelFamily, role: Service | 'llm'): ArchiveFormat {
  const named = SERVICES.find(service => service === role);
  return named === undefined ? 'gguf' : runtimeOf(named, selectedBlock(named, model)).archive;
}

/** What to say about a derivation that was tried and answered nothing: what it read, if the runtime says. */
function derivationNote(runtime: { derive?: unknown; derivesFrom?: string }): string {
  if (runtime.derive === undefined) return '';
  return runtime.derivesFrom === undefined ? ' and this runtime derives none' : ` and none follows from ${runtime.derivesFrom}`;
}

/** Why a block cannot bind, before anything runs — what its row refuses, and a catalog id whose archive format the
 *  chosen runtime cannot open. Both are answers no file can give by arriving. */
export function refusalOf<K extends Service>(name: K, model: ModelFamily): string | undefined {
  const block = selectedBlock(name, model);
  const refused = runtimeOf(name, block).refuse?.(block);
  if (refused !== undefined) return refused;
  // A catalog id of another archive format is refused here, before the walk fetches anything: the same answer
  // `resolveModel` gives, asked where a plan can show it. A block that selects a file is judged by the file.
  const selected = selectionOf(block);
  return selected?.id === undefined ? undefined : archiveMismatch(name, selected.id, archiveFor(model, name));
}

/**
 * What a boot must have on disk for the services it configured: each artifact resolved — fetched
 * and verified on first use — into its slot, and nothing loaded.
 *
 * @category Rig
 */
export function* resolveServices(configured: readonly Service[], opts: ProvisionOpts): Operation<ServiceArtifacts> {
  const artifacts: ServiceArtifacts = {};
  const requested = configured.flatMap(name => serviceRequirements(name, opts.model).map(requirement => ({
    name, role: requirement.role, format: requirement.format, spec: requirement.select(opts.model),
  })));
  for (const { name, role, spec, format } of requested) {
    if (!spec) continue;
    const onProgress: ModelProgress | undefined = opts.onProgress ? (got, total) => opts.onProgress!(name, got, total) : undefined;
    artifacts[role] = yield* call(() =>
      resolveModel({ projectRoot: opts.projectRoot, role, spec, format, ...(onProgress ? { onProgress } : {}) }),
    );
  }
  return artifacts;
}

/**
 * Bind each artifact through its row, in the caller's scope, and put the instances in reach:
 * `service(name)` answers them here and in every ability scope the registry seeds from here.
 * The bound instances live as long as this scope.
 *
 * @category Rig
 */
export function* bindServices(artifacts: ServiceArtifacts, model: ModelFamily, env: NodeJS.ProcessEnv = process.env): Operation<void> {
  const bound: Partial<ServiceMap> = {};
  for (const name of SERVICES) {
    const artifact = artifacts[name];
    if (artifact !== undefined) yield* bindRow(bound, name, artifact, model, artifacts, env);
  }
  yield* Services.set(bound);
}

/** One provider's instance into the bag: what `bind` yields, or — for a trunk provider, whose artifact is already
 *  on the resident context — the marker that says it is there. */
function* bindRow<K extends Service>(bound: Partial<ServiceMap>, name: K, artifact: string, model: ModelFamily, artifacts: ServiceArtifacts, env: NodeJS.ProcessEnv): Operation<void> {
  const block = selectedBlock(name, model);
  const runtime = runtimeOf(name, block);
  bound[name] = runtime.bind
    ? yield* runtime.bind(artifact, block, runtime.companion ? artifacts[runtime.companion.role] : undefined, env)
    : ({ artifact } as ServiceMap[K]);
}

/**
 * What the trunk providers contribute to the resident context, from the artifacts the install acquired — folded
 * before the context is built, once per boot, so every session's trunk has the same sight.
 *
 * @category Rig
 */
export function trunkOptions(artifacts: ServiceArtifacts, model: ModelFamily): Partial<ContextOptions> {
  let options: Partial<ContextOptions> = {};
  for (const name of SERVICES) {
    const artifact = artifacts[name];
    if (artifact !== undefined) options = { ...options, ...trunkRow(name, artifact, model) };
  }
  return options;
}

/** What one provider contributes to the resident context — nothing, for one that binds an instance of its own. */
function trunkRow<K extends Service>(name: K, artifact: string, model: ModelFamily): Partial<ContextOptions> {
  const row: ProviderRow<K> = providers[name];
  return row.trunk ? row.trunk(artifact, selectedBlock(name, model)) : {};
}
