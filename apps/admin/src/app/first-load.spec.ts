import { existsSync, readFileSync } from 'node:fs';
import { dirname, relative, resolve } from 'node:path';
import * as ts from 'typescript';
import { describe, expect, it } from 'vitest';

const source = resolve(import.meta.dirname, '..');

/** 一个文件静态引用的模块。只引用类型的和 `import()` 的不算，它们不进首屏。 */
function staticImports(file: string): string[] {
  const { statements } = ts.createSourceFile(file, readFileSync(file, 'utf8'), ts.ScriptTarget.Latest);
  return statements.flatMap(statement => {
    if (!ts.isImportDeclaration(statement) && !ts.isExportDeclaration(statement)) return [];
    const { moduleSpecifier } = statement;
    if (!moduleSpecifier || !ts.isStringLiteral(moduleSpecifier) || typeOnly(statement)) return [];
    return [moduleSpecifier.text];
  });
}

function typeOnly(statement: ts.ImportDeclaration | ts.ExportDeclaration): boolean {
  if (ts.isExportDeclaration(statement)) return statement.isTypeOnly;
  const clause = statement.importClause;
  if (!clause) return false;
  if (clause.phaseModifier === ts.SyntaxKind.TypeKeyword) return true;
  const { namedBindings } = clause;
  return (
    !clause.name &&
    !!namedBindings &&
    ts.isNamedImports(namedBindings) &&
    namedBindings.elements.every(element => element.isTypeOnly)
  );
}

/** 从入口出发，首屏里的每个外部模块和引用它的文件。 */
function firstLoad(entry: string): Map<string, string> {
  const found = new Map<string, string>();
  const seen = new Set<string>();
  const queue = [entry];
  for (let file = queue.pop(); file; file = queue.pop()) {
    if (seen.has(file)) continue;
    seen.add(file);
    for (const name of staticImports(file)) {
      const local = resolve(dirname(file), `${name}.ts`);
      if (name.startsWith('.') && existsSync(local)) queue.push(local);
      else if (!found.has(name)) found.set(name, relative(source, file));
    }
  }
  return found;
}

/** 体积预算有余量，多带进来一个包也不会超，所以单独守住。 */
describe('首屏', () => {
  const modules = firstLoad(resolve(source, 'main.ts'));

  it('用到协作包的轻量入口，说明确实走到了外壳', () => {
    expect(modules.has('@rx-admin-template/collaboration/auth')).toBe(true);
  });

  it.each([
    '@rx-admin-template/collaboration',
    '@aiao/rx-model',
    '@aiao/rx-model-angular',
    '@aiao/rx-adapter-sqlite-wasm',
    '@supabase/supabase-js'
  ])('不带 %s：它们要等用到时再加载', name => {
    expect(modules.get(name)).toBeUndefined();
  });
});
