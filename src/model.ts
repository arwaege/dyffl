import type { Index, Model, ModelElement, ModelFields, ModelKind, ModelTag, ModelWarning, SymbolNode } from './schema.js';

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
