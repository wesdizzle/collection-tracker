import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import ts from 'typescript';

const REPO_ROOT = process.cwd();
const SOURCE_ROOTS = ['shared', 'worker', 'scripts', 'src'];
const MAX_REGEX_LITERAL_CHARS = 950;
const IGNORE_DIRS = new Set([
  'node_modules',
  'dist',
  '.git',
  '.angular',
  '.wrangler',
  'temp',
]);

function walkSourceFiles(dir: string, out: string[] = []): string[] {
  if (!fs.existsSync(dir)) return out;
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    if (ent.isDirectory()) {
      if (!IGNORE_DIRS.has(ent.name)) {
        walkSourceFiles(path.join(dir, ent.name), out);
      }
    } else if (
      ent.isFile() &&
      ent.name.endsWith('.ts') &&
      !ent.name.endsWith('.spec.ts') &&
      !ent.name.endsWith('.test.ts') &&
      !ent.name.endsWith('.d.ts')
    ) {
      out.push(path.join(dir, ent.name));
    }
  }
  return out;
}

function hasSafeRegexCommentAboveLine(
  lines: string[],
  zeroBasedLine: number,
): boolean {
  const start = Math.max(0, zeroBasedLine - 3);
  for (let i = zeroBasedLine; i >= start; i--) {
    if (/\/\/\s*Safe regex boundary:/i.test(lines[i] || '')) {
      return true;
    }
  }
  return false;
}

function isRegexCoveredByAnnotation(
  node: ts.Node,
  sf: ts.SourceFile,
  lines: string[],
): boolean {
  const regexLine = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line;
  if (hasSafeRegexCommentAboveLine(lines, regexLine)) return true;

  let cur: ts.Node | undefined = node.parent;
  while (cur) {
    if (
      ts.isBlock(cur) ||
      ts.isFunctionDeclaration(cur) ||
      ts.isFunctionExpression(cur) ||
      ts.isArrowFunction(cur) ||
      ts.isMethodDeclaration(cur) ||
      ts.isSourceFile(cur)
    ) {
      break;
    }
    if (ts.isIfStatement(cur)) {
      const condLine = sf.getLineAndCharacterOfPosition(
        cur.expression.getStart(sf),
      ).line;
      const inCond =
        node.getStart(sf) >= cur.expression.getStart(sf) &&
        node.getEnd() <= cur.expression.getEnd();
      if (
        inCond &&
        (hasSafeRegexCommentAboveLine(lines, condLine) ||
          hasSafeRegexCommentAboveLine(
            lines,
            sf.getLineAndCharacterOfPosition(cur.getStart(sf)).line,
          ))
      ) {
        return true;
      }
      break;
    }
    if (
      ts.isVariableStatement(cur) ||
      ts.isExpressionStatement(cur) ||
      ts.isReturnStatement(cur) ||
      ts.isArrayLiteralExpression(cur) ||
      ts.isPropertyAssignment(cur) ||
      ts.isCallExpression(cur) ||
      ts.isThrowStatement(cur)
    ) {
      const startLine = sf.getLineAndCharacterOfPosition(cur.getStart(sf)).line;
      if (hasSafeRegexCommentAboveLine(lines, startLine)) {
        return true;
      }
    }
    cur = cur.parent;
  }
  return false;
}

describe('Regex & Legacy Deprecation Hygiene Gate', () => {
  it('requires every regex literal and RegExp constructor in non-spec source to carry an adjacent Safe regex boundary annotation', () => {
    const files = SOURCE_ROOTS.flatMap((root) =>
      walkSourceFiles(path.join(REPO_ROOT, root)),
    ).sort();

    const unannotated: string[] = [];
    const oversized: string[] = [];
    for (const file of files) {
      const src = fs.readFileSync(file, 'utf8');
      const lines = src.split(/\r?\n/);
      const sf = ts.createSourceFile(file, src, ts.ScriptTarget.Latest, true);

      const visit = (node: ts.Node) => {
        const isRegex =
          ts.isRegularExpressionLiteral(node) ||
          ((ts.isNewExpression(node) || ts.isCallExpression(node)) &&
            ts.isIdentifier(node.expression) &&
            node.expression.text === 'RegExp');

        if (isRegex) {
          const line =
            sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
          const rel = path.relative(REPO_ROOT, file);
          if (!isRegexCoveredByAnnotation(node, sf, lines)) {
            unannotated.push(
              `${rel}:${line} ${node.getText(sf).replace(/\s+/g, ' ').slice(0, 80)}`,
            );
          }
          if (
            ts.isRegularExpressionLiteral(node) &&
            node.getText(sf).length > MAX_REGEX_LITERAL_CHARS
          ) {
            oversized.push(
              `${rel}:${line} len=${node.getText(sf).length} > ${MAX_REGEX_LITERAL_CHARS}`,
            );
          }
        }
        ts.forEachChild(node, visit);
      };
      visit(sf);
    }

    expect(unannotated).toEqual([]);
    expect(oversized).toEqual([]);
  });

  it('forbids retired libretro, is_verified_physical, and ciab table references in source and schema', () => {
    const files = SOURCE_ROOTS.flatMap((root) =>
      walkSourceFiles(path.join(REPO_ROOT, root)),
    );
    const schemaPath = path.join(REPO_ROOT, 'migrations', 'schema.sql');
    if (fs.existsSync(schemaPath)) {
      files.push(schemaPath);
    }

    const forbiddenPatterns: Array<{ name: string; re: RegExp }> = [
      { name: 'libretro', re: /\blibretro\b/i },
      { name: 'is_verified_physical', re: /\bis_verified_physical\b/ },
      { name: 'isVerifiedPhysical', re: /\bisVerifiedPhysical\b/ },
      { name: 'nscollectors_ciab', re: /\bnscollectors_ciab\b/ },
      { name: 'sw1_ciab', re: /\bsw1_ciab\b/ },
    ];

    const violations: string[] = [];
    for (const file of files.sort()) {
      const src = fs.readFileSync(file, 'utf8');
      const rel = path.relative(REPO_ROOT, file);
      for (const { name, re } of forbiddenPatterns) {
        if (re.test(src)) {
          violations.push(`${rel} contains forbidden identifier ${name}`);
        }
      }
    }

    expect(violations).toEqual([]);
  });
});
