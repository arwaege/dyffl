import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { parseDesign } from './design.js';
import type { Design } from './schema.js';

/** The file a design overlay is read from when none is named: at the project root. */
export const DESIGN_FILE = 'dyffle.design.json';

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
