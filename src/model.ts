import type { Index, Model, ModelDiff, ModelElement, ModelElementDiff, ModelFields, ModelKind, ModelTag, ModelWarning, SymbolNode } from './schema.js';

/** A tag's fields, without its kind, id and extra ids. */
function fieldsOf(tag: ModelTag): ModelFields {
  const { kind: _k, id: _i, extraIds: _e, ...fields } = tag;
  return fields;
}

/** What is known about one id while the nodes are walked. */
interface Draft {
  kind: ModelKind;
  id: string;
  home?: SymbolNode;
  symbols: string[];
}

/**
 * The structural model of an index: every mechanic and entity tagged in the code, with its fields
 * from its home declaration, the nodes that belong to it, the places that use them (implementations)
 * and the other ids it refers to. Removed nodes of a merged index are left out.
 */
export function buildModel(index: Index): Model {
  // finalize sorts nodes by file and line, which is the "path order" the first home wins in.
  const nodes = index.nodes.filter((n) => n.change?.status !== 'removed');
  const byId = new Map(nodes.map((n) => [n.id, n]));
  const fileTag = new Map(nodes.filter((n) => n.kind === 'file' && n.model).map((n) => [n.file, n.model!]));
  const tagOf = (n: SymbolNode): ModelTag | undefined =>
    n.model ?? (n.parent ? byId.get(n.parent)?.model : undefined) ?? (n.kind === 'file' ? undefined : fileTag.get(n.file));

  const drafts = new Map<string, Draft>();
  const owner = new Map<string, string>();
  const warnings: ModelWarning[] = [];
  const conflicts = new Map<string, string[]>();

  for (const n of nodes) {
    const own = n.model;
    if (own) {
      let d = drafts.get(own.id);
      if (!d) drafts.set(own.id, (d = { kind: own.kind, id: own.id, symbols: [] }));
      else if (d.kind !== own.kind)
        warnings.push({
          type: 'conflict',
          id: own.id,
          nodes: [d.symbols[0] ?? n.id, n.id],
          message: `"${own.id}" is tagged as both ${d.kind} and ${own.kind}; it counts as ${d.kind}.`,
        });
      if (Object.keys(fieldsOf(own)).length) {
        if (!d.home) d.home = n;
        else conflicts.set(own.id, [...(conflicts.get(own.id) ?? []), n.id]);
      }
      if (own.extraIds)
        warnings.push({
          type: 'several-ids',
          id: own.id,
          nodes: [n.id],
          message: `A declaration is tagged with ${[own.id, ...own.extraIds].map((x) => `"${x}"`).join(' and ')}; it belongs to one, so it counts for "${own.id}".`,
        });
    }
    const tag = tagOf(n);
    const d = tag && drafts.get(tag.id);
    if (!d) continue;
    d.symbols.push(n.id);
    owner.set(n.id, d.id);
  }

  for (const [id, extra] of conflicts) {
    const home = drafts.get(id)!.home!.id;
    warnings.push({
      type: 'conflict',
      id,
      nodes: [home, ...extra],
      message: `"${id}" has fields on ${extra.length + 1} declarations; the first in path order wins.`,
    });
  }

  const elements: ModelElement[] = [...drafts.values()]
    .sort((a, b) => a.id.localeCompare(b.id))
    .map((d) => {
      const implementations = new Set<string>();
      const uses = new Set<string>();
      for (const s of d.symbols) {
        const n = byId.get(s)!;
        for (const r of n.references) {
          const from = byId.get(r);
          if (from && !from.test && owner.get(r) !== d.id) implementations.add(r);
        }
        for (const u of n.uses) {
          const o = owner.get(u);
          if (o && o !== d.id) uses.add(o);
        }
      }
      return {
        kind: d.kind,
        id: d.id,
        ...(d.home ? fieldsOf(d.home.model!) : {}),
        ...(d.home ? { home: d.home.id } : {}),
        symbols: d.symbols,
        files: [...new Set(d.symbols.map((s) => byId.get(s)!.file))],
        implementations: [...implementations].sort(),
        uses: [...uses].sort(),
      };
    });

  for (const el of elements) {
    if (!el.home)
      warnings.push({
        type: 'unknown-id',
        id: el.id,
        nodes: el.symbols!.filter((s) => byId.get(s)?.model?.id === el.id),
        message: `"${el.id}" is tagged, but no declaration gives its fields. Is it a typo?`,
      });
    for (const dep of el.dependsOn ?? [])
      if (!drafts.has(dep))
        warnings.push({
          type: 'unknown-dependency',
          id: el.id,
          dependency: dep,
          nodes: el.home ? [el.home] : [],
          message: `"${el.id}" depends on "${dep}", which is tagged nowhere.`,
        });
  }

  return {
    modelVersion: 1,
    source: 'code',
    mechanisms: elements.filter((e) => e.kind === 'mechanic'),
    entities: elements.filter((e) => e.kind === 'entity'),
    warnings,
  };
}

/** The model without its links to code (home, symbols, files, implementations, warning nodes; messages name ids only), for planning that should not look at the codebase. */
export function modelWithoutSymbols(model: Model): Model {
  const strip = ({ home: _h, symbols: _s, files: _f, implementations: _i, ...rest }: ModelElement): ModelElement => rest;
  return {
    ...model,
    mechanisms: model.mechanisms.map(strip),
    entities: model.entities.map(strip),
    warnings: model.warnings.map(({ nodes: _n, ...w }): ModelWarning => w),
  };
}

/** The fields compared between two versions of an element, in the order they are reported. */
export const MODEL_FIELDS: (keyof ModelFields)[] = ['responsibility', 'hides', 'interface', 'dependsOn', 'rejected', 'holds', 'invariants'];

/** A value as a canonical string, so tags compare equal whatever order their keys were set in. */
export const canon = (v: unknown): string =>
  v && typeof v === 'object' && !Array.isArray(v)
    ? '{' + Object.entries(v).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([k, x]) => JSON.stringify(k) + ':' + canon(x)).join(',') + '}'
    : JSON.stringify(v) ?? '';

/** Whether two declarations carry the same model tags (both none counts as the same). */
export function sameModelTag(a: ModelTag | undefined, b: ModelTag | undefined): boolean {
  return canon(a) === canon(b);
}

/**
 * What a change did to the model, from a base index and the merged index on top of it: elements
 * added, removed or with changed fields, the changed nodes of each element (the mechanisms a PR
 * touches) and the nodes that moved between elements. Elements the change left alone are not listed.
 */
export function modelDiff(base: Index, merged: Index): ModelDiff {
  const renamed = merged.pr?.renamedSymbols ?? {};
  const remap = (id: string) => renamed[id] ?? id;
  const elements = (m: Model) => new Map([...m.mechanisms, ...m.entities].map((e) => [e.id, e]));
  const owners = (els: Map<string, ModelElement>, key: (s: string) => string) => {
    const o = new Map<string, string>();
    for (const e of els.values()) for (const s of e.symbols ?? []) o.set(key(s), e.id);
    return o;
  };
  const was = elements(base.model ?? buildModel(base));
  const is = elements(merged.model ?? buildModel(merged));
  // Base-side nodes go by their merged-side ids, so a renamed file does not look like a retag.
  const wasOwner = owners(was, remap);
  const isOwner = owners(is, (s) => s);

  const diffs = new Map<string, ModelElementDiff>();
  const entry = (id: string): ModelElementDiff => {
    let d = diffs.get(id);
    if (!d) {
      const e = is.get(id) ?? was.get(id)!;
      const status = !was.has(id) ? 'added' : !is.has(id) ? 'removed' : 'touched';
      diffs.set(id, (d = { kind: e.kind, id, status, counts: { added: 0, modified: 0, removed: 0 }, symbols: { added: [], modified: [], removed: [] } }));
    }
    return d;
  };

  for (const [id, e] of is) {
    const old = was.get(id);
    if (!old) {
      entry(id);
      continue;
    }
    const fields = [...(old.kind !== e.kind ? ['kind' as const] : []), ...MODEL_FIELDS.filter((f) => canon(old[f]) !== canon(e[f]))];
    if (!fields.length) continue;
    const d = entry(id);
    d.status = 'changed';
    d.fields = fields;
    d.previous = Object.fromEntries(fields.filter((f) => old[f] !== undefined).map((f) => [f, old[f]]));
  }
  for (const id of was.keys()) if (!is.has(id)) entry(id);

  for (const n of merged.nodes) {
    const status = n.change?.status;
    if (!status) continue;
    const id = status === 'removed' ? wasOwner.get(remap(n.id)) : (isOwner.get(n.id) ?? wasOwner.get(n.id));
    if (!id) continue;
    const d = entry(id);
    d.symbols![status].push(n.id);
    d.counts[status]++;
  }

  const retagged: NonNullable<ModelDiff['retagged']> = [];
  const baseIds = new Set(base.nodes.map((n) => remap(n.id)));
  for (const n of merged.nodes) {
    if (n.change?.status === 'removed' || !baseIds.has(n.id)) continue;
    const from = wasOwner.get(n.id);
    const to = isOwner.get(n.id);
    if (from === to) continue;
    retagged.push({ symbol: n.id, ...(from ? { from } : {}), ...(to ? { to } : {}) });
    if (from) (entry(from).retaggedOut ??= []).push(n.id);
    if (to) (entry(to).retaggedIn ??= []).push(n.id);
  }

  const list = [...diffs.values()].sort((a, b) => a.id.localeCompare(b.id));
  return {
    mechanisms: list.filter((d) => d.kind === 'mechanic'),
    entities: list.filter((d) => d.kind === 'entity'),
    retagged,
  };
}

/** A model diff without its links to code: counts stay, node ids go. */
export function modelDiffWithoutSymbols(diff: ModelDiff): ModelDiff {
  const strip = ({ symbols: _s, retaggedIn: _i, retaggedOut: _o, ...rest }: ModelElementDiff): ModelElementDiff => rest;
  return { mechanisms: diff.mechanisms.map(strip), entities: diff.entities.map(strip) };
}
