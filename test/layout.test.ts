// The layout the code is kept in, checked so that it stays: what .editorconfig
// asks of every file, how long a line may be, and one statement to a line.
// Nothing here says how code should be broken over lines, only that it is.

import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import ts from 'typescript';

const ROOT = join(import.meta.dirname, '..');
/** Where the code is. What the build makes (web/dist, dist) is not looked at. */
const PLACES = ['backend', 'scripts', 'shared', 'test', 'test/browser', 'web', 'web/src'];
const CODE = /\.(ts|mts|mjs|css)$/;
/** A line of code stops here (.editorconfig), unless one long string keeps it from it. */
const MAX_COLUMNS = 120;
/**
 * A string, template or regular expression this long can't be brought under
 * the limit by putting it on a line of its own, so its line may run over.
 * Most are the names of tests.
 */
const UNBREAKABLE_COLUMNS = 100;

/** Every file of code, by its path from the top of the repository. */
function codeFiles(): string[] {
  return PLACES.flatMap(place => (
    readdirSync(join(ROOT, place), { withFileTypes: true })
      .filter(entry => entry.isFile() && CODE.test(entry.name))
      .map(entry => `${place}/${entry.name}`)
  ));
}

const files = codeFiles().map(path => ({ path, text: readFileSync(join(ROOT, path), 'utf8') }));
const scripts = files
  .filter(file => !file.path.endsWith('.css'))
  .map(file => ({ ...file, source: ts.createSourceFile(file.path, file.text, ts.ScriptTarget.Latest, true) }));

/** Calls `visit` with every node of a source file. */
function walk(node: ts.Node, visit: (node: ts.Node) => void): void {
  visit(node);
  ts.forEachChild(node, child => walk(child, visit));
}

test('the layout is checked in every place the code is', () => {
  const some = ['backend/server.ts', 'scripts/build.mjs', 'shared/game.ts', 'test/browser/player.ts', 'web/style.css'];
  for (const path of [...some, 'web/src/main.ts']) assert.ok(files.some(file => file.path === path), path);
});

test('every file ends with one newline, and has no tab, carriage return or space at the end of a line', () => {
  const found: string[] = [];
  for (const { path, text } of files) {
    if (!text.endsWith('\n') || text.endsWith('\n\n')) found.push(`${path}: does not end with one newline`);
    text.split('\n').forEach((line, i) => {
      if (/[\t\r]/.test(line)) found.push(`${path}:${i + 1}: a tab or a carriage return`);
      if (/ $/.test(line)) found.push(`${path}:${i + 1}: a space at the end of the line`);
    });
  }
  assert.deepEqual(found, []);
});

test('a line stops at 120 columns, unless one string too long to fit is on it', () => {
  /** The lines that hold a whole string, template or regular expression too long to move. */
  const unbreakable = new Set<string>();
  for (const { path, source } of scripts) {
    walk(source, node => {
      const literal = ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node) ||
        ts.isTemplateExpression(node) || ts.isRegularExpressionLiteral(node);
      if (!literal) return;
      const start = source.getLineAndCharacterOfPosition(node.getStart(source));
      const end = source.getLineAndCharacterOfPosition(node.getEnd());
      if (start.line === end.line && end.character - start.character >= UNBREAKABLE_COLUMNS) {
        unbreakable.add(`${path}:${start.line + 1}`);
      }
    });
  }
  const found: string[] = [];
  for (const { path, text } of files) {
    text.split('\n').forEach((line, i) => {
      const columns = [...line].length;
      const at = `${path}:${i + 1}`;
      if (columns > MAX_COLUMNS && !unbreakable.has(at)) found.push(`${at}: ${columns} columns`);
    });
  }
  assert.deepEqual(found, []);
});

test('each statement starts on a line of its own', () => {
  const found: string[] = [];
  for (const { path, source } of scripts) {
    const line = (position: number) => source.getLineAndCharacterOfPosition(position).line;
    walk(source, node => {
      const inCase = ts.isCaseOrDefaultClause(node);
      if (!inCase && !ts.isSourceFile(node) && !ts.isBlock(node) && !ts.isModuleBlock(node)) return;
      node.statements.forEach((statement, i) => {
        const before = node.statements[i - 1];
        if (!before || line(before.getEnd()) !== line(statement.getStart(source))) return;
        // A table of cases, one to a line, keeps each `break` beside what the case does.
        if (inCase && ts.isBreakStatement(statement)) return;
        found.push(`${path}:${line(statement.getStart(source)) + 1}: ${statement.getText(source).split('\n')[0]}`);
      });
    });
  }
  assert.deepEqual(found, []);
});
