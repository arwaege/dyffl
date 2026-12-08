import { ts } from 'ts-morph';
import { decoratorName, decoratorsOf, hash, nameOf } from './ast.js';
import { nestRoutes } from './nest.js';
import type { ModelFields, ModelTag, NodeKind, SymbolNode } from './schema.js';
import { collectTests } from './tests.js';
import { collectVueRoutes } from './vue.js';

/** A node as collected from one file, before references are resolved. */
export interface CollectedNode extends Omit<SymbolNode, 'module' | 'uses' | 'references'> {
  decl: ts.Node;
}

export interface FileSymbols {
  path: string;
  nodes: CollectedNode[];
  /** Declaration node -> node id. */
  byDecl: Map<ts.Node, string>;
  /** Hash of the file-level code (imports and top-level statements that are not nodes). */
  fileHash: string;
}

const norm = (s: string) => s.replace(/\s+/g, ' ').replace(/,\s*([)\]>}])/g, '$1').replace(/([([{<]) /g, '$1').replace(/ ([)\]}>])/g, '$1').trim();
/** Signature without any formatting, for comparing base and PR versions. */
export const compactSignature = (s: string | undefined) => (s ?? '').replace(/\s+/g, '').replace(/,([)\]>}])/g, '$1');

function lineOf(sf: ts.SourceFile, pos: number) {
  return sf.getLineAndCharacterOfPosition(pos).line + 1;
}

function hasModifier(n: ts.Node, kind: ts.SyntaxKind) {
  return ts.canHaveModifiers(n) && (ts.getModifiers(n) ?? []).some((m) => m.kind === kind);
}

function modifierText(n: ts.Node): string {
  if (!ts.canHaveModifiers(n)) return '';
  return (ts.getModifiers(n) ?? [])
    .filter((m) => m.kind !== ts.SyntaxKind.ExportKeyword && m.kind !== ts.SyntaxKind.DefaultKeyword)
    .map((m) => m.getText())
    .join(' ');
}

function paramText(p: ts.ParameterDeclaration): string {
  return (
    (p.dotDotDotToken ? '...' : '') +
    p.name.getText() +
    (p.questionToken ? '?' : '') +
    (p.type ? ': ' + p.type.getText() : '') +
    (p.initializer ? ' = ' + p.initializer.getText() : '')
  );
}

function fnSignature(n: ts.SignatureDeclarationBase, mods: string): string {
  const tps = n.typeParameters ? `<${n.typeParameters.map((t) => t.getText()).join(', ')}>` : '';
  const ret = n.type ? ': ' + n.type.getText() : '';
  return norm(`${mods} ${tps}(${n.parameters.map(paramText).join(', ')})${ret}`);
}

function isFunctionInit(e: ts.Expression | undefined): e is ts.ArrowFunction | ts.FunctionExpression {
  return !!e && (ts.isArrowFunction(e) || ts.isFunctionExpression(e));
}

export function isTestFile(path: string): boolean {
  return /\.(spec|test|e2e-spec|e2e)\.[cm]?tsx?$/.test(path) || /(^|\/)(test|tests|__tests__)\//.test(path);
}

/** Id of a test case: its suites and title joined with " > ", made unique within the file with " (2)", " (3)"... */
function testId(path: string, suites: string[], title: string, taken: Set<string>): string {
  const base = `${path}#${[...suites, title].join(' > ')}`;
  let id = base;
  for (let i = 2; taken.has(id); i++) id = `${base} (${i})`;
  taken.add(id);
  return id;
}

/** Kebab-case slug of a model id: the first word of the tag text, so `@mechanic UnitConversion` and `@mechanic unit-conversion` give the same id. */
export function modelSlug(text: string): string {
  const word = text.trim().split(/\s+/)[0] ?? '';
  return word
    .replace(/([a-z0-9])([A-Z])/g, '$1-$2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1-$2')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

const TEXT_FIELDS = new Set(['responsibility', 'hides', 'interface', 'rejected', 'holds']);

/** The structural-model tag in a set of JSDoc tags: the first `@mechanic`/`@entity` id, with the field tags next to it. */
function modelTagOf(tags: readonly ts.JSDocTag[]): ModelTag | undefined {
  let tag: ModelTag | undefined;
  const fields: ModelFields & Record<string, unknown> = {};
  for (const t of tags) {
    const name = t.tagName.text;
    const text = (ts.getTextOfJSDocComment(t.comment) ?? '').replace(/\s+/g, ' ').trim();
    if (name === 'mechanic' || name === 'entity') {
      const id = modelSlug(text);
      if (!id) continue;
      if (!tag) tag = { kind: name, id };
      else if (id !== tag.id && !tag.extraIds?.includes(id)) (tag.extraIds ??= []).push(id);
    } else if (name === 'dependsOn') {
      fields.dependsOn = [...new Set([...(fields.dependsOn ?? []), ...text.split(/[\s,]+/).map(modelSlug).filter(Boolean)])];
    } else if (name === 'invariant') {
      if (text) (fields.invariants ??= []).push(text);
    } else if (TEXT_FIELDS.has(name) && text) {
      fields[name] = text;
    }
  }
  if (!tag) return undefined;
  const { extraIds, ...head } = tag;
  return { ...head, ...fields, ...(extraIds ? { extraIds } : {}) };
}

/** The model tag in a declaration's JSDoc. A class expression assigned to a variable has its JSDoc on the variable. */
function declModelTag(decl: ts.Node): ModelTag | undefined {
  let tags = ts.getJSDocTags(decl);
  if (!tags.length && ts.isClassExpression(decl) && ts.isVariableDeclaration(decl.parent)) tags = ts.getJSDocTags(decl.parent);
  return tags.length ? modelTagOf(tags) : undefined;
}

/** The JSDoc blocks in the comments that start at `pos` (a node's full start: above its decorators). */
function docRanges(sf: ts.SourceFile, pos: number): ts.CommentRange[] {
  return (ts.getLeadingCommentRanges(sf.text, pos) ?? []).filter(
    (r) => r.kind === ts.SyntaxKind.MultiLineCommentTrivia && sf.text.startsWith('/**', r.pos) && !sf.text.startsWith('/**/', r.pos),
  );
}

/**
 * First line of the JSDoc block nearest above a declaration (an earlier block may be the file's own).
 * A class expression assigned to a variable has its JSDoc on the statement.
 */
function docStartOf(sf: ts.SourceFile, decl: ts.Node): number | undefined {
  const at = ts.isClassExpression(decl) && ts.isVariableDeclaration(decl.parent) ? decl.parent.parent.parent : decl;
  const doc = docRanges(sf, at.getFullStart()).at(-1);
  return doc ? lineOf(sf, doc.pos) : undefined;
}

/** A class's source text without its members' JSDoc, so a tag on a method changes the method and not the class. */
function classText(sf: ts.SourceFile, c: ts.ClassLikeDeclaration): string {
  const start = c.getStart(sf);
  let out = '';
  let at = start;
  for (const m of c.members)
    for (const r of docRanges(sf, m.getFullStart())) {
      // A block on lines of its own goes with those lines, so removing it leaves no blank line behind.
      const indent = /[ \t]*$/.exec(sf.text.slice(at, r.pos))![0].length;
      const lineStart = r.pos - indent;
      const ownLines = lineStart === 0 || sf.text[lineStart - 1] === '\n';
      const after = /^[ \t]*\r?\n/.exec(sf.text.slice(r.end));
      out += sf.text.slice(at, ownLines && after ? lineStart : r.pos);
      at = ownLines && after ? r.end + after[0].length : r.end;
    }
  return out + sf.text.slice(at, c.getEnd());
}

/**
 * The model tag of the file itself: the first JSDoc block of the file (in a .vue file, of its script),
 * unless it is the only block above the first statement and that statement is a declaration, whose doc it is then.
 */
function fileModelTag(sf: ts.SourceFile, isNode: (st: ts.Statement) => boolean): ModelTag | undefined {
  const first = sf.statements[0];
  const docs = docRanges(sf, first ? first.getFullStart() : 0);
  if (!docs.length || (docs.length === 1 && first && isNode(first))) return undefined;
  // Leading comments of an import are not JSDoc to getJSDocTags, so parse the block on its own.
  const doc = ts.createSourceFile('doc.ts', sf.text.slice(docs[0].pos, docs[0].end) + '\nvar _;', ts.ScriptTarget.Latest, true);
  return modelTagOf(ts.getJSDocTags(doc.statements[0]));
}

/**
 * Collect the declarations of one file: classes and their members, functions,
 * top-level variables, interfaces, types and enums, and in a test file its test
 * cases. Works without a type checker.
 */
export function collectFile(sf: ts.SourceFile, path: string): FileSymbols {
  const nodes: CollectedNode[] = [];
  const byDecl = new Map<ts.Node, string>();
  const ids = new Map<string, CollectedNode>();
  const test = isTestFile(path);
  const topLevelOther: [string, number][] = [];

  const add = (decl: ts.Node, kind: NodeKind, name: string, extra: Partial<CollectedNode> = {}, parent?: string) => {
    const id = parent ? `${parent}.${name}` : `${path}#${name}`;
    const range: [number, number] = [lineOf(sf, decl.getStart(sf)), lineOf(sf, decl.getEnd())];
    const existing = ids.get(id);
    byDecl.set(decl, id);
    if (existing) {
      // Overloads and get/set pairs share one id.
      existing.range = [Math.min(existing.range[0], range[0]), Math.max(existing.range[1], range[1])];
      const docStart = docStartOf(sf, decl);
      if (docStart !== undefined && (existing.docStart === undefined || docStart < existing.docStart)) existing.docStart = docStart;
      existing.hash = hash(existing.hash + decl.getText(sf));
      if (extra.signature && existing.signature && !existing.signature.includes(extra.signature))
        existing.signature += ' | ' + extra.signature;
      if (!existing.model) {
        const model = declModelTag(decl);
        if (model) existing.model = model;
      }
      return existing;
    }
    const model = declModelTag(decl);
    const docStart = docStartOf(sf, decl);
    const node: CollectedNode = {
      id,
      kind,
      name,
      file: path,
      range,
      ...(docStart !== undefined ? { docStart } : {}),
      hash: hash(decl.getText(sf)),
      decl,
      ...(parent ? { parent } : {}),
      ...(test ? { test } : {}),
      ...extra,
      ...(model ? { model } : {}),
    };
    ids.set(id, node);
    nodes.push(node);
    return node;
  };

  const decoratorList = (n: ts.Node) => {
    const ds = decoratorsOf(n).map(decoratorName);
    return ds.length ? { decorators: ds } : {};
  };

  const visitClass = (c: ts.ClassLikeDeclaration, name: string, exported: boolean) => {
    const heritage = (c.heritageClauses ?? []).map((h) => h.getText()).join(' ');
    const tps = c.typeParameters ? `<${c.typeParameters.map((t) => t.getText()).join(', ')}>` : '';
    const cls = add(c, 'class', name, {
      hash: hash(classText(sf, c)),
      exported,
      signature: norm(`${modifierText(c)} ${tps} ${heritage}`) || undefined,
      ...decoratorList(c),
    });
    const routeOf = nestRoutes(c);

    for (const m of c.members) {
      let kind: NodeKind | null = null;
      let sig: string | undefined;
      let mname = nameOf(m as ts.Node & { name?: ts.Node });
      if (ts.isConstructorDeclaration(m)) {
        kind = 'constructor';
        mname = 'constructor';
        sig = fnSignature(m, modifierText(m));
      } else if (ts.isMethodDeclaration(m) || ts.isGetAccessorDeclaration(m) || ts.isSetAccessorDeclaration(m)) {
        kind = 'method';
        const acc = ts.isGetAccessorDeclaration(m) ? 'get ' : ts.isSetAccessorDeclaration(m) ? 'set ' : '';
        sig = fnSignature(m, `${modifierText(m)} ${acc}`);
      } else if (ts.isPropertyDeclaration(m) && isFunctionInit(m.initializer)) {
        kind = 'method';
        sig = fnSignature(m.initializer, modifierText(m));
      }
      if (!kind || !mname) continue;
      const route = routeOf(m, mname);
      const extra: Partial<CollectedNode> = { signature: sig, ...decoratorList(m), ...(route ? { route } : {}) };
      add(m, kind, mname, extra, cls.id);
    }
  };

  for (const st of sf.statements) {
    const exported = hasModifier(st, ts.SyntaxKind.ExportKeyword);
    if (ts.isClassDeclaration(st)) {
      visitClass(st, st.name?.text ?? 'default', exported);
    } else if (ts.isFunctionDeclaration(st)) {
      add(st, 'function', st.name?.text ?? 'default', { exported, signature: fnSignature(st, modifierText(st)) });
    } else if (ts.isVariableStatement(st)) {
      let any = false;
      for (const d of st.declarationList.declarations) {
        if (!ts.isIdentifier(d.name)) continue;
        any = true;
        // A variable statement with one declaration is hashed whole, so `export`/`const` changes count.
        const declNode = st.declarationList.declarations.length === 1 ? st : d;
        if (isFunctionInit(d.initializer)) {
          add(declNode, 'function', d.name.text, { exported, signature: fnSignature(d.initializer, modifierText(d.initializer)) });
        } else if (d.initializer && ts.isClassExpression(d.initializer)) {
          visitClass(d.initializer, d.name.text, exported);
        } else {
          add(declNode, 'variable', d.name.text, { exported, signature: d.type ? norm(d.type.getText()) : undefined });
        }
        if (declNode !== d) byDecl.set(d, byDecl.get(declNode)!);
      }
      if (!any) topLevelOther.push([st.getText(sf), st.getStart(sf)]);
    } else if (ts.isInterfaceDeclaration(st)) {
      add(st, 'interface', st.name.text, { exported });
    } else if (ts.isTypeAliasDeclaration(st)) {
      add(st, 'type', st.name.text, { exported });
    } else if (ts.isEnumDeclaration(st)) {
      add(st, 'enum', st.name.text, { exported });
    } else {
      topLevelOther.push([st.getText(sf), st.getStart(sf)]);
    }
  }

  collectVueRoutes(sf, add);

  // Test cases are nodes of their own, so the file's hash leaves their text out.
  const testSpans: [number, number][] = [];
  if (test) {
    const taken = new Set(nodes.map((n) => n.id));
    for (const { call, testCase } of collectTests(sf)) {
      const id = testId(path, testCase.suites, testCase.title, taken);
      const node: CollectedNode = {
        id,
        kind: 'test',
        name: testCase.title,
        file: path,
        range: [lineOf(sf, call.getStart(sf)), lineOf(sf, call.getEnd())],
        hash: hash(call.getText(sf)),
        decl: call,
        test,
        testCase,
      };
      byDecl.set(call, id);
      nodes.push(node);
      testSpans.push([call.getStart(sf), call.getEnd()]);
    }
  }
  const withoutTests = (text: string, start: number) => {
    let out = '';
    let at = start;
    for (const [s, e] of testSpans) {
      if (s < at || e > start + text.length) continue;
      out += text.slice(at - start, s - start);
      at = e;
    }
    return out + text.slice(at - start);
  };
  const fileHash = hash(topLevelOther.map(([text, start]) => withoutTests(text, start)).join('\n'));
  const isNode = (st: ts.Statement) =>
    byDecl.has(st) || (ts.isVariableStatement(st) && st.declarationList.declarations.some((d) => byDecl.has(d)));
  const fileModel = fileModelTag(sf, isNode);
  const fileNode: CollectedNode = {
    id: path,
    kind: 'file',
    name: path.slice(path.lastIndexOf('/') + 1),
    file: path,
    range: [1, Math.max(1, sf.getLineAndCharacterOfPosition(sf.getEnd()).line + 1)],
    hash: fileHash,
    decl: sf,
    ...(test ? { test } : {}),
    ...(fileModel ? { model: fileModel } : {}),
  };
  byDecl.set(sf, path);
  nodes.unshift(fileNode);
  return { path, nodes, byDecl, fileHash };
}
