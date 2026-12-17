import { describe, it, expect } from 'vitest';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import * as ts from 'typescript';
import type { TraceEvent, TraceVocabulary } from '../src/index';

/**
 * The trace vocabulary is a contract with every reader of trace.jsonl, so a
 * variant that nothing writes is a promise nobody keeps. The vocabulary is one
 * registry, `TraceVocabulary`, which agents declares and a package adding its
 * own variants augments in its own `src/trace-types.ts`. This test reads the
 * declarations with the TypeScript parser and holds every declared variant to
 * the code that emits it: every event key, and every `reason` literal of the
 * two pool events that carry one, must appear as a string somewhere in the
 * package that declares it.
 *
 * Agents' own variants are emitted by the runtime (`agents`), the rig, and the
 * abilities; another package's by its own source. `dev-tools` only reads, so it
 * is deliberately NOT scanned: a literal that exists only in a reducer would
 * satisfy a text match while still being dead.
 *
 * Known limit: the emit-site match is on the bare string, so a reason shared by
 * two events (e.g. `tool_error` as a result source and as a drop reason) is
 * vouched for by either. That is the same test the audit ran by hand; it
 * catches whole-vocabulary drift, not per-event drift.
 */
const REPO = join(__dirname, '..', '..', '..');
const ABILITIES = readdirSync(join(REPO, 'packages/abilities')).map((name) => join('packages/abilities', name, 'src'));
const exists = (path: string): boolean => { try { statSync(join(REPO, path)); return true; } catch { return false; } };

interface Vocabulary {
  keys: string[];
  reasons: Map<string, string[]>;
  isModule: boolean;
  augmentsAgents: boolean;
}

const propertyName = (name: ts.PropertyName): string | null =>
  ts.isIdentifier(name) || ts.isStringLiteral(name) || ts.isNumericLiteral(name) ? name.text : null;

function stringLiterals(type: ts.TypeNode): string[] {
  if (ts.isUnionTypeNode(type)) return type.types.flatMap(stringLiterals);
  if (ts.isParenthesizedTypeNode(type)) return stringLiterals(type.type);
  if (ts.isLiteralTypeNode(type) && ts.isStringLiteral(type.literal)) return [type.literal.text];
  return [];
}

/** The `reason` union of an event's object type, when it has one. */
function reasonLiterals(type: ts.TypeNode | undefined): string[] {
  if (type === undefined) return [];
  if (ts.isUnionTypeNode(type)) return type.types.flatMap(reasonLiterals);
  if (ts.isParenthesizedTypeNode(type)) return reasonLiterals(type.type);
  if (!ts.isTypeLiteralNode(type)) return [];
  const reason = type.members.find((m): m is ts.PropertySignature =>
    ts.isPropertySignature(m) && m.name !== undefined && propertyName(m.name) === 'reason');
  return reason?.type === undefined ? [] : stringLiterals(reason.type);
}

/** The variants a file declares in `interface TraceVocabulary`, read from its syntax tree. */
function readVocabulary(relFile: string): Vocabulary {
  const file = join(REPO, relFile);
  const source = ts.createSourceFile(file, readFileSync(file, 'utf8'), ts.ScriptTarget.Latest, true);
  const keys: string[] = [];
  const reasons = new Map<string, string[]>();
  let augmentsAgents = false;
  const visit = (node: ts.Node, inAgentsAugmentation: boolean): void => {
    if (ts.isModuleDeclaration(node) && ts.isStringLiteral(node.name) && node.name.text === '@lloyal-labs/lloyal-agents') {
      ts.forEachChild(node, (child) => visit(child, true));
      return;
    }
    if (ts.isInterfaceDeclaration(node) && node.name.text === 'TraceVocabulary') {
      if (inAgentsAugmentation) augmentsAgents = true;
      for (const member of node.members) {
        if (!ts.isPropertySignature(member) || member.name === undefined) continue;
        const key = propertyName(member.name);
        if (key === null) continue;
        keys.push(key);
        const literals = reasonLiterals(member.type);
        if (literals.length > 0) reasons.set(key, literals);
      }
    }
    ts.forEachChild(node, (child) => visit(child, inAgentsAugmentation));
  };
  visit(source, false);
  return { keys, reasons, isModule: ts.isExternalModule(source), augmentsAgents };
}

/** Every package that declares variants, by the file that declares them, and where its variants are emitted. */
const DECLARING = readdirSync(join(REPO, 'packages'))
  .map((name) => ({ name, file: join('packages', name, 'src/trace-types.ts') }))
  .filter(({ file }) => exists(file))
  .map(({ name, file }) => ({ name, file, vocabulary: readVocabulary(file) }))
  .filter(({ vocabulary }) => vocabulary.keys.length > 0)
  .map(({ name, file, vocabulary }) => ({
    name, file, vocabulary,
    emitters: name === 'agents' ? ['packages/agents/src', 'packages/rig/src', ...ABILITIES.filter(exists)] : [join('packages', name, 'src')],
  }));

function* tsFiles(dir: string): Generator<string> {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) yield* tsFiles(p);
    else if (name.endsWith('.ts') && !name.endsWith('.d.ts')) yield p;
  }
}

/** Everything a package's emitters say, but its declarations. */
function emittingSource(roots: readonly string[], declaring: string): string {
  let all = '';
  for (const root of roots) {
    for (const file of tsFiles(join(REPO, root))) {
      if (file === join(REPO, declaring)) continue;
      all += readFileSync(file, 'utf8');
    }
  }
  return all;
}

/** The literals of a list that a package's emitters never write, in either quote style. */
const missing = (emitted: string, literals: readonly string[]) =>
  literals.filter((l) => !emitted.includes(`'${l}'`) && !emitted.includes(`"${l}"`));

describe('trace vocabulary is emitted', () => {
  it('is one registry: every event type is a key of it, and agents declares it', () => {
    const agents = DECLARING.find((d) => d.name === 'agents');
    expect(agents, 'agents declares TraceVocabulary').toBeDefined();
    const type: TraceEvent['type'] = 'scope:open';
    const key: keyof TraceVocabulary = type;
    expect(agents!.vocabulary.keys).toContain(key);
  });

  for (const { name, file, vocabulary, emitters } of DECLARING) {
    const emitted = emittingSource(emitters, file);

    it(`every variant ${name} declares has an emit site`, () => {
      expect(vocabulary.keys.length, `${file} declares variants`).toBeGreaterThan(0);
      expect(vocabulary.isModule, `${file} must be a module to augment TraceVocabulary`).toBe(true);
      if (name !== 'agents') expect(vocabulary.augmentsAgents, `${file} must augment @lloyal-labs/lloyal-agents`).toBe(true);
      expect(missing(emitted, vocabulary.keys), `declared in ${file}, written nowhere`).toEqual([]);
    });
  }

  const agents = DECLARING.find((d) => d.name === 'agents')!;
  const agentsEmitted = emittingSource(agents.emitters, agents.file);

  it('declares the runtime whole: more than thirty variants', () => {
    expect(agents.vocabulary.keys.length).toBeGreaterThan(30);
  });

  it('every pool:agentDrop reason has an emit site', () => {
    const reasons = agents.vocabulary.reasons.get('pool:agentDrop') ?? [];
    expect(reasons.length).toBeGreaterThan(5);
    expect(missing(agentsEmitted, reasons), 'declared drop reasons, written nowhere').toEqual([]);
  });

  it('every pool:agentNudge reason has an emit site', () => {
    const reasons = agents.vocabulary.reasons.get('pool:agentNudge') ?? [];
    expect(reasons.length).toBeGreaterThan(1);
    expect(missing(agentsEmitted, reasons), 'declared nudge reasons, written nowhere').toEqual([]);
  });
});
