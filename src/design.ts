import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { canon, MODEL_FIELDS } from './model.js';
import { modelSlug } from './symbols.js';
import type {
  Design,
  DesignDifference,
  DesignElement,
  DesignLink,
  DesignLinkElement,
  DesignQuestion,
  DesignRule,
  DesignStatus,
  Index,
  Model,
  ModelCheck,
  ModelElement,
  ModelKind,
  ModelProblem,
} from './schema.js';

/** The file a design overlay is read from when none is named: at the project root. */
export const DESIGN_FILE = 'dyffle.design.json';

const TEXT_FIELDS = ['responsibility', 'hides', 'interface', 'rejected', 'holds'] as const;
const LIST_FIELDS = ['dependsOn', 'invariants'] as const;

type Json = Record<string, unknown>;
/** Model ids as slugs, without duplicates or empty ones. */
const slugs = (ids: string[]) => [...new Set(ids.map(modelSlug).filter(Boolean))];
const isObject = (x: unknown): x is Json => typeof x === 'object' && x !== null && !Array.isArray(x);
const isStrings = (x: unknown): x is string[] => Array.isArray(x) && x.every((s) => typeof s === 'string');

/**
 * A design overlay from parsed JSON, checked and reduced to the keys dyffle knows. Element ids,
 * `dependsOn`, rule `appliesTo` and question `affects` go through the same kebab slug as tags in the
 * code, so `OrderRow` and `order-row` are one id. Throws on a malformed one, naming where (`where` is
 * the file, for the message).
 */
export function parseDesign(json: unknown, where = 'design'): Design {
  const fail = (m: string): never => {
    throw new Error(`${where}: ${m}`);
  };
  if (!isObject(json)) return fail('a design is a JSON object.');
  if (json.source !== 'design') fail(`"source" must be "design"${json.source === 'code' ? ' (this looks like dyffle model output; set "source": "design" to use it as a design)' : ''}.`);
  if (json.modelVersion !== undefined && json.modelVersion !== 1) fail('"modelVersion" must be 1.');
  if (json.title !== undefined && typeof json.title !== 'string') fail('"title" must be a string.');
  const seen = new Set<string>();
  const elements = (key: 'mechanisms' | 'entities', kind: ModelKind): DesignElement[] => {
    const list = json[key] ?? [];
    if (!Array.isArray(list)) return fail(`"${key}" must be an array.`);
    return list.map((e, i) => {
      const at = `${key}[${i}]`;
      if (!isObject(e)) return fail(`${at} must be an object.`);
      const id = typeof e.id === 'string' ? modelSlug(e.id) : '';
      if (!id) return fail(`${at} needs an "id".`);
      if (e.kind !== undefined && e.kind !== kind) fail(`${at} ("${id}") has kind "${String(e.kind)}" but is listed under ${key}.`);
      if (seen.has(id)) fail(`"${id}" is in the design twice.`);
      seen.add(id);
      const el: DesignElement = { kind, id };
      for (const f of TEXT_FIELDS) {
        if (e[f] === undefined) continue;
        if (typeof e[f] !== 'string') fail(`${at}.${f} ("${e.id}") must be a string.`);
        el[f] = e[f] as string;
      }
      for (const f of LIST_FIELDS) {
        if (e[f] === undefined) continue;
        if (!isStrings(e[f])) fail(`${at}.${f} ("${id}") must be an array of strings.`);
        el[f] = f === 'dependsOn' ? slugs(e[f] as string[]) : [...(e[f] as string[])];
      }
      return el;
    });
  };
  const mechanisms = elements('mechanisms', 'mechanic');
  const entities = elements('entities', 'entity');

  const list = <T>(key: string, item: (x: Json, at: string) => T): T[] | undefined => {
    if (json[key] === undefined) return undefined;
    if (!Array.isArray(json[key])) return fail(`"${key}" must be an array.`);
    return (json[key] as unknown[]).map((x, i) => (isObject(x) ? item(x, `${key}[${i}]`) : fail(`${key}[${i}] must be an object.`)));
  };
  const str = (x: Json, k: string, at: string) => (typeof x[k] === 'string' && x[k] ? (x[k] as string) : fail(`${at} needs a "${k}".`));
  const strs = (x: Json, k: string, at: string, ids = false) =>
    x[k] === undefined ? {} : isStrings(x[k]) ? { [k]: ids ? slugs(x[k] as string[]) : [...(x[k] as string[])] } : fail(`${at}.${k} must be an array of strings.`);
  const rules = list('rules', (x, at): DesignRule => ({ id: str(x, 'id', at), text: str(x, 'text', at), ...strs(x, 'appliesTo', at, true) }));
  const openQuestions = list('openQuestions', (x, at): DesignQuestion => ({
    id: str(x, 'id', at),
    question: str(x, 'question', at),
    ...strs(x, 'options', at),
    ...strs(x, 'affects', at, true),
  }));
  return {
    modelVersion: 1,
    source: 'design',
    ...(json.title !== undefined ? { title: json.title as string } : {}),
    mechanisms,
    entities,
    ...(rules ? { rules } : {}),
    ...(openQuestions ? { openQuestions } : {}),
  };
}

/** Read and check a design overlay file. */
export function readDesign(file: string): Design {
  let json: unknown;
  try {
    json = JSON.parse(readFileSync(file, 'utf8'));
  } catch (e) {
    throw new Error(`${file}: ${(e as Error).message}`);
  }
  return parseDesign(json, file);
}

/** The design for a project: `file` when given (it must exist), else `dyffle.design.json` at the root when there is one. */
export function findDesign(root: string, file?: string): { file: string; design: Design } | undefined {
  const path = file !== undefined ? resolve(file) : join(resolve(root), DESIGN_FILE);
  if (!existsSync(path)) {
    if (file !== undefined) throw new Error(`No design at ${path}.`);
    return undefined;
  }
  return { file: path, design: readDesign(path) };
}

/** A field's value for comparing: `dependsOn` is a set, so its order does not count. */
const comparable = (f: string, v: unknown) => (f === 'dependsOn' && Array.isArray(v) ? [...v].sort() : v);

/** Per tagged element, the tagged ids its code uses without declaring them, and the tagged ids it declares but never uses. */
export function modelEdges(model: Model): Map<string, { undeclared: string[]; unused: string[] }> {
  const all = [...model.mechanisms, ...model.entities];
  const tagged = new Set(all.map((e) => e.id));
  return new Map(
    all.map((e) => {
      const declared = new Set(e.dependsOn ?? []);
      const uses = new Set(e.uses);
      return [e.id, { undeclared: e.uses.filter((u) => !declared.has(u)), unused: [...declared].filter((d) => tagged.has(d) && !uses.has(d)).sort() }];
    }),
  );
}

/**
 * The code's model against a design, per id: planned, built, differs (with the fields that differ) or
 * untracked, plus each tagged element's undeclared and unused dependencies. A field the design leaves
 * out is not specified, so it never differs; every field it sets is compared as is, text included.
 */
export function linkDesign(model: Model, design: Design): DesignLink {
  const code = new Map<string, ModelElement>([...model.mechanisms, ...model.entities].map((e) => [e.id, e]));
  const planned = new Map<string, DesignElement>([...design.mechanisms, ...design.entities].map((e) => [e.id, e]));
  const edges = modelEdges(model);
  const counts: Record<DesignStatus, number> = { planned: 0, built: 0, differs: 0, untracked: 0 };
  const elements: DesignLinkElement[] = [];
  for (const id of new Set([...planned.keys(), ...code.keys()])) {
    const d = planned.get(id);
    const c = code.get(id);
    let status: DesignStatus;
    const differences: DesignDifference[] = [];
    if (!c) status = 'planned';
    else if (!d) status = 'untracked';
    else {
      if (d.kind !== c.kind) differences.push({ field: 'kind', design: d.kind, code: c.kind });
      for (const f of MODEL_FIELDS) {
        if (d[f] === undefined || canon(comparable(f, d[f])) === canon(comparable(f, c[f]))) continue;
        differences.push({ field: f, design: d[f], ...(c[f] !== undefined ? { code: c[f] } : {}) });
      }
      status = differences.length ? 'differs' : 'built';
    }
    counts[status]++;
    const e = edges.get(id);
    elements.push({
      kind: c?.kind ?? d!.kind,
      id,
      status,
      ...(differences.length ? { differences } : {}),
      ...(e?.undeclared.length ? { undeclared: e.undeclared } : {}),
      ...(e?.unused.length ? { unused: e.unused } : {}),
      ...(c?.home ? { home: c.home } : {}),
    });
  }
  elements.sort((a, b) => a.id.localeCompare(b.id));
  return {
    ...(design.title !== undefined ? { title: design.title } : {}),
    counts,
    mechanisms: elements.filter((e) => e.kind === 'mechanic'),
    entities: elements.filter((e) => e.kind === 'entity'),
    rules: design.rules ?? [],
    openQuestions: design.openQuestions ?? [],
  };
}

/** Attach a design and its link to an index that has a model. */
export function attachDesign(index: Index, design: Design | undefined): Index {
  if (!design || !index.model) return index;
  index.design = design;
  index.designLink = linkDesign(index.model, design);
  return index;
}

/** A design link without its links to code. */
export function designLinkWithoutSymbols(link: DesignLink): DesignLink {
  const strip = ({ home: _h, ...rest }: DesignLinkElement): DesignLinkElement => rest;
  return { ...link, mechanisms: link.mechanisms.map(strip), entities: link.entities.map(strip) };
}

/** Only these block: two homes for one id, or two ids on one declaration. An unknown id or dependency is work in progress (a tag can land before its home). */
const ERROR_TYPES = new Set<ModelProblem['type']>(['conflict', 'several-ids']);

/**
 * What `dyffle model check` reports: the model's warnings (conflicts and several ids are errors; unknown
 * ids and unknown dependencies are warnings), undeclared and unused dependencies, and with a design the
 * ids that differ or are untracked and references to ids in neither side (warnings). Errors first.
 */
export function modelCheck(model: Model, design?: Design): ModelCheck {
  const problems: ModelProblem[] = [];
  const plannedIds = new Set(design ? [...design.mechanisms, ...design.entities].map((e) => e.id) : []);
  const codeIds = new Set([...model.mechanisms, ...model.entities].map((e) => e.id));
  // Its home, else its first node (an element with no home has only bare tags).
  const home = new Map([...model.mechanisms, ...model.entities].map((e) => [e.id, e.home ?? e.symbols?.[0]]));
  const nodesOf = (id: string) => {
    const h = home.get(id);
    return h ? { nodes: [h] } : {};
  };

  for (const w of model.warnings) {
    if (w.type === 'unknown-dependency' && w.dependency && plannedIds.has(w.dependency))
      problems.push({
        severity: 'warning',
        type: 'planned-dependency',
        id: w.id,
        message: `"${w.id}" depends on "${w.dependency}", which the design plans but no code is tagged with yet.`,
        ...(w.nodes ? { nodes: w.nodes } : {}),
      });
    else problems.push({ severity: ERROR_TYPES.has(w.type) ? 'error' : 'warning', type: w.type, id: w.id, message: w.message, ...(w.nodes ? { nodes: w.nodes } : {}) });
  }

  for (const [id, e] of modelEdges(model)) {
    for (const u of e.undeclared)
      problems.push({ severity: 'warning', type: 'undeclared-dependency', id, message: `"${id}" uses "${u}" without declaring it in @dependsOn.`, ...nodesOf(id) });
    for (const u of e.unused)
      problems.push({ severity: 'warning', type: 'unused-dependency', id, message: `"${id}" declares @dependsOn "${u}", but its code never uses it.`, ...nodesOf(id) });
  }

  if (design) {
    const link = linkDesign(model, design);
    for (const e of [...link.mechanisms, ...link.entities]) {
      if (e.status === 'differs')
        problems.push({
          severity: 'warning',
          type: 'differs',
          id: e.id,
          message: `"${e.id}" differs from the design in ${e.differences!.map((d) => d.field).join(', ')}.`,
          ...nodesOf(e.id),
        });
      else if (e.status === 'untracked')
        problems.push({ severity: 'warning', type: 'untracked', id: e.id, message: `"${e.id}" is tagged in the code but not in the design.`, ...nodesOf(e.id) });
    }
    const known = (x: string) => plannedIds.has(x) || codeIds.has(x);
    const refs: [string, string, string[] | undefined][] = [
      ...[...design.mechanisms, ...design.entities].map((e): [string, string, string[] | undefined] => [e.id, `"${e.id}" depends on`, e.dependsOn]),
      ...(design.rules ?? []).map((r): [string, string, string[] | undefined] => [r.id, `Rule ${r.id} applies to`, r.appliesTo]),
      ...(design.openQuestions ?? []).map((q): [string, string, string[] | undefined] => [q.id, `Question ${q.id} affects`, q.affects]),
    ];
    for (const [id, what, ids] of refs)
      for (const x of ids ?? [])
        if (!known(x)) problems.push({ severity: 'warning', type: 'unknown-reference', id, message: `${what} "${x}", which is in neither the design nor the code.` });
  }

  problems.sort((a, b) => (a.severity === b.severity ? 0 : a.severity === 'error' ? -1 : 1));
  const errors = problems.filter((p) => p.severity === 'error').length;
  return { errors, warnings: problems.length - errors, problems };
}

/** A model check as plain text, one problem per line and a count at the end. */
export function modelCheckText(check: ModelCheck): string {
  const lines = check.problems.map((p) => `${p.severity.padEnd(7)} ${p.type.padEnd(21)} ${p.message}${p.nodes?.length ? `  (${p.nodes[0]})` : ''}`);
  const n = (k: number, w: string) => `${k} ${w}${k === 1 ? '' : 's'}`;
  lines.push(check.problems.length ? `${n(check.errors, 'error')}, ${n(check.warnings, 'warning')}` : 'The model is consistent.');
  return lines.join('\n') + '\n';
}
