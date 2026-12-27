import { readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

const REPO_ROOT = path.resolve(import.meta.dirname, '..', '..');
const SRC_DIR = path.join(REPO_ROOT, 'src');

function walkTsFiles(dir: string): string[] {
  const results: string[] = [];
  for (const entry of readdirSync(dir)) {
    const fullPath = path.join(dir, entry);
    const stat = statSync(fullPath);
    if (stat.isDirectory()) {
      results.push(...walkTsFiles(fullPath));
    } else if (entry.endsWith('.ts') && !entry.endsWith('.d.ts')) {
      results.push(fullPath);
    }
  }
  return results.sort();
}

/**
 * Replaces comments and template/string literal contents with spaces (preserving
 * newlines) while recording string literal values via their original quotes,
 * so top-level static import/export scanning never triggers on commented-out
 * code or HTML/JS embedded in template literals.
 */
function stripCommentsAndBodies(source: string): string {
  const out: string[] = [];
  let i = 0;
  const len = source.length;
  let templateBraceDepths: number[] = [];

  while (i < len) {
    const ch = source[i];
    const next = source[i + 1];

    // Single-line comment
    if (ch === '/' && next === '/') {
      while (i < len && source[i] !== '\n') {
        out.push(' ');
        i++;
      }
      continue;
    }

    // Multi-line comment
    if (ch === '/' && next === '*') {
      out.push(' ', ' ');
      i += 2;
      while (i < len && !(source[i] === '*' && source[i + 1] === '/')) {
        out.push(source[i] === '\n' ? '\n' : ' ');
        i++;
      }
      if (i < len) {
        out.push(' ', ' ');
        i += 2;
      }
      continue;
    }

    // Regex literal not fully lexed; single/double quoted strings preserved intact
    // so module specifiers remain readable.
    if (ch === "'" || ch === '"') {
      const quote = ch;
      out.push(ch);
      i++;
      while (i < len && source[i] !== quote) {
        if (source[i] === '\\' && i + 1 < len) {
          out.push(source[i], source[i + 1]);
          i += 2;
          continue;
        }
        out.push(source[i]);
        i++;
      }
      if (i < len) {
        out.push(source[i]);
        i++;
      }
      continue;
    }

    // Template literal: blank its static text, keep ${...} expressions scanned
    if (ch === '`') {
      out.push(' ');
      i++;
      while (i < len && source[i] !== '`') {
        if (source[i] === '\\' && i + 1 < len) {
          out.push(source[i + 1] === '\n' ? '\n' : ' ');
          i += 2;
          continue;
        }
        if (source[i] === '$' && source[i + 1] === '{') {
          templateBraceDepths.push(0);
          out.push(' ', ' ');
          i += 2;
          break;
        }
        out.push(source[i] === '\n' ? '\n' : ' ');
        i++;
      }
      if (i < len && source[i] === '`') {
        out.push(' ');
        i++;
      }
      continue;
    }

    // Track braces inside active template interpolation
    if (templateBraceDepths.length > 0) {
      if (ch === '{') {
        templateBraceDepths[templateBraceDepths.length - 1]++;
        out.push(' ');
        i++;
        continue;
      }
      if (ch === '}') {
        const top = templateBraceDepths[templateBraceDepths.length - 1];
        if (top > 0) {
          templateBraceDepths[templateBraceDepths.length - 1]--;
          out.push(' ');
          i++;
          continue;
        }
        // End of ${...}; resume blanking template string until ` or next ${
        templateBraceDepths.pop();
        out.push(' ');
        i++;
        while (i < len && source[i] !== '`') {
          if (source[i] === '\\' && i + 1 < len) {
            out.push(source[i + 1] === '\n' ? '\n' : ' ');
            i += 2;
            continue;
          }
          if (source[i] === '$' && source[i + 1] === '{') {
            templateBraceDepths.push(0);
            out.push(' ', ' ');
            i += 2;
            break;
          }
          out.push(source[i] === '\n' ? '\n' : ' ');
          i++;
        }
        if (i < len && source[i] === '`') {
          out.push(' ');
          i++;
        }
        continue;
      }
    }

    out.push(ch);
    i++;
  }

  return out.join('');
}

function areAllNamedSpecifiersTypeOnly(namedBlock: string): boolean {
  const parts = namedBlock
    .split(',')
    .map((p) => p.trim())
    .filter(Boolean);
  if (parts.length === 0) return true;
  return parts.every((part) => /^type\s+/.test(part));
}

function isTypeOnlyImportOrExportClause(clause: string): boolean {
  const trimmed = clause.trim();
  // `import type ...` or `export type ...`
  if (/^type(?:\s+|\{|\*)/.test(trimmed)) return true;

  // Side-effect import (`import './foo'`) has empty clause -> runtime
  if (!trimmed) return false;

  // Namespace import/export (`* as ns` or `*`) -> runtime
  if (trimmed.startsWith('*')) return false;

  // Only named specifiers (`{ ... }`) -> type-only iff every specifier has `type `
  const namedOnly = trimmed.match(/^\{([\s\S]*)\}$/);
  if (namedOnly) {
    return areAllNamedSpecifiersTypeOnly(namedOnly[1]);
  }

  // Default binding (possibly followed by named specifiers) -> runtime
  return false;
}

/**
 * Extracts top-level static runtime `import`/`export ... from` relative specifiers.
 * Skips type-only imports/exports, dynamic `import()`, and `require()`.
 */
function extractRuntimeRelativeSpecifiers(source: string): string[] {
  const cleaned = stripCommentsAndBodies(source);
  const specifiers: string[] = [];
  const lines = cleaned.split('\n');

  let braceDepth = 0;
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    const isTopLevelImportOrExport =
      braceDepth === 0 &&
      /^(?:import\s|export\s+(?:type\s+)?(?:\*|\{))/.test(line);

    if (isTopLevelImportOrExport) {
      // Collect single-line or multi-line statement until `;` or `from '...'` completes
      let stmt = line;
      let j = i;
      while (j + 1 < lines.length && !stmt.includes(';') && !/\bfrom\s+['"][^'"]+['"]/.test(stmt) && !/^import\s+['"][^'"]+['"]/.test(stmt)) {
        j++;
        stmt += '\n' + lines[j];
      }

      const sideEffect = stmt.match(/^import\s+(['"])([^'"]+)\1/);
      const fromMatch = stmt.match(/^(?:import|export)\s+([\s\S]*?)\s+from\s+(['"])([^'"]+)\2/);
      if (sideEffect && sideEffect[2].startsWith('.')) {
        specifiers.push(sideEffect[2]);
      } else if (fromMatch && !fromMatch[1].includes(';') && fromMatch[3].startsWith('.')) {
        if (!isTypeOnlyImportOrExportClause(fromMatch[1])) {
          specifiers.push(fromMatch[3]);
        }
      }

      for (const ch of stmt) {
        if (ch === '{') braceDepth++;
        else if (ch === '}') braceDepth = Math.max(0, braceDepth - 1);
      }
      i = j + 1;
      continue;
    }

    for (const ch of line) {
      if (ch === '{') braceDepth++;
      else if (ch === '}') braceDepth = Math.max(0, braceDepth - 1);
    }
    i++;
  }

  return specifiers;
}

function resolveRelativeTsFile(fromFile: string, specifier: string, knownFiles: Set<string>): string | null {
  const base = path.resolve(path.dirname(fromFile), specifier);
  const candidates: string[] = [
    base,
    `${base}.ts`,
    path.join(base, 'index.ts'),
  ];
  if (base.endsWith('.js')) {
    candidates.unshift(`${base.slice(0, -3)}.ts`);
  }
  for (const candidate of candidates) {
    if (knownFiles.has(candidate)) return candidate;
  }
  return null;
}

function findCycles(graph: Map<string, string[]>): string[][] {
  // 0 = unvisited, 1 = visiting, 2 = visited
  const color = new Map<string, 0 | 1 | 2>();
  const stack: string[] = [];
  const cycles: string[][] = [];
  const seenSignatures = new Set<string>();

  const nodes = Array.from(graph.keys()).sort();

  function dfs(node: string): void {
    color.set(node, 1);
    stack.push(node);

    for (const next of graph.get(node) ?? []) {
      const state = color.get(next) ?? 0;
      if (state === 1) {
        const cycleStart = stack.indexOf(next);
        const cyclePath = [...stack.slice(cycleStart), next];
        const sig = cyclePath.join(' -> ');
        if (!seenSignatures.has(sig)) {
          seenSignatures.add(sig);
          cycles.push(cyclePath);
        }
      } else if (state === 0) {
        dfs(next);
      }
    }

    stack.pop();
    color.set(node, 2);
  }

  for (const node of nodes) {
    if ((color.get(node) ?? 0) === 0) {
      dfs(node);
    }
  }

  return cycles;
}

function toRel(absPath: string): string {
  return path.relative(REPO_ROOT, absPath).split(path.sep).join('/');
}

describe('static circular-import guard', () => {
  it('has no runtime circular imports under src/', () => {
    const files = walkTsFiles(SRC_DIR);
    expect(files.length).toBeGreaterThan(0);

    const knownFiles = new Set(files);
    const graph = new Map<string, string[]>();

    for (const file of files) {
      const content = readFileSync(file, 'utf8');
      const rawSpecs = extractRuntimeRelativeSpecifiers(content);
      const deps = new Set<string>();
      for (const spec of rawSpecs) {
        const resolved = resolveRelativeTsFile(file, spec, knownFiles);
        if (resolved) deps.add(resolved);
      }
      graph.set(file, Array.from(deps).sort());
    }

    const cycles = findCycles(graph);
    const formatted = cycles.map((c) => c.map(toRel).join(' -> '));
    expect(formatted, `Circular runtime import(s) detected:\n${formatted.join('\n')}`).toEqual([]);
  });
});
