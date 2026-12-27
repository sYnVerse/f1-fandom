import { readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

const REPO_ROOT = path.resolve(import.meta.dirname, '..', '..');
const SRC_DIR = path.join(REPO_ROOT, 'src');

type FilePath = string;
type ModuleSpecifier = string;
type SourceText = string;
type ImportClause = string;
type StatementText = string;
type NamedBlock = string;

function isTsSourceFile(fileName: FilePath): boolean {
  return fileName.endsWith('.ts') && !fileName.endsWith('.d.ts');
}

function walkTsFiles(dir: FilePath): FilePath[] {
  const results: FilePath[] = [];
  for (const entry of readdirSync(dir)) {
    const fullPath = path.join(dir, entry);
    if (statSync(fullPath).isDirectory()) {
      results.push(...walkTsFiles(fullPath));
    } else if (isTsSourceFile(entry)) {
      results.push(fullPath);
    }
  }
  return results.sort();
}

interface ScanState {
  source: SourceText;
  index: number;
  out: string[];
  templateBraces: number[];
}

function blankOrNewline(ch: SourceText): SourceText {
  return ch === '\n' ? '\n' : ' ';
}

function skipLineComment(state: ScanState): void {
  const { source } = state;
  while (state.index < source.length && source[state.index] !== '\n') {
    state.out.push(' ');
    state.index++;
  }
}

function skipBlockComment(state: ScanState): void {
  const { source } = state;
  state.out.push(' ', ' ');
  state.index += 2;
  while (state.index < source.length) {
    if (source[state.index] === '*' && source[state.index + 1] === '/') {
      state.out.push(' ', ' ');
      state.index += 2;
      return;
    }
    state.out.push(blankOrNewline(source[state.index]));
    state.index++;
  }
}

function consumeQuotedEscape(state: ScanState): void {
  state.out.push(state.source[state.index], state.source[state.index + 1]);
  state.index += 2;
}

function copyQuotedString(state: ScanState): void {
  const { source } = state;
  const quote = source[state.index];
  state.out.push(quote);
  state.index++;
  while (state.index < source.length && source[state.index] !== quote) {
    if (source[state.index] === '\\' && state.index + 1 < source.length) {
      consumeQuotedEscape(state);
      continue;
    }
    state.out.push(source[state.index]);
    state.index++;
  }
  if (state.index < source.length) {
    state.out.push(source[state.index]);
    state.index++;
  }
}

function consumeTemplateEscape(state: ScanState): void {
  state.out.push(blankOrNewline(state.source[state.index + 1]));
  state.index += 2;
}

function skipTemplateText(state: ScanState): void {
  const { source } = state;
  state.out.push(' ');
  state.index++;
  while (state.index < source.length) {
    const ch = source[state.index];
    if (ch === '`') {
      state.out.push(' ');
      state.index++;
      return;
    }
    if (ch === '\\' && state.index + 1 < source.length) {
      consumeTemplateEscape(state);
      continue;
    }
    if (ch === '$' && source[state.index + 1] === '{') {
      state.templateBraces.push(0);
      state.out.push(' ', ' ');
      state.index += 2;
      return;
    }
    state.out.push(blankOrNewline(ch));
    state.index++;
  }
}

function handleTemplateBrace(state: ScanState): boolean {
  const depth = state.templateBraces.length;
  if (depth === 0) return false;

  const ch = state.source[state.index];
  if (ch === '{') {
    state.templateBraces[depth - 1]++;
    state.out.push(' ');
    state.index++;
    return true;
  }
  if (ch !== '}') return false;

  if (state.templateBraces[depth - 1] > 0) {
    state.templateBraces[depth - 1]--;
    state.out.push(' ');
    state.index++;
    return true;
  }

  state.templateBraces.pop();
  skipTemplateText(state);
  return true;
}

function handleSlashToken(state: ScanState): boolean {
  const next = state.source[state.index + 1];
  if (next === '/') {
    skipLineComment(state);
    return true;
  }
  if (next === '*') {
    skipBlockComment(state);
    return true;
  }
  return false;
}

function handleQuoteOrTemplate(state: ScanState): boolean {
  const ch = state.source[state.index];
  if (ch === "'" || ch === '"') {
    copyQuotedString(state);
    return true;
  }
  if (ch === '`') {
    skipTemplateText(state);
    return true;
  }
  return false;
}

function advanceScanner(state: ScanState): void {
  const handled =
    (state.source[state.index] === '/' && handleSlashToken(state)) ||
    handleQuoteOrTemplate(state) ||
    handleTemplateBrace(state);
  if (!handled) {
    state.out.push(state.source[state.index]);
    state.index++;
  }
}

/**
 * Blanks comments and template literal static text while preserving newlines
 * and quoted module specifiers, so scanning never matches commented-out code
 * or HTML/JS embedded inside template strings.
 */
function stripCommentsAndBodies(source: SourceText): SourceText {
  const state: ScanState = { source, index: 0, out: [], templateBraces: [] };
  while (state.index < source.length) {
    advanceScanner(state);
  }
  return state.out.join('');
}

function areAllNamedSpecifiersTypeOnly(namedBlock: NamedBlock): boolean {
  const parts = namedBlock
    .split(',')
    .map((p) => p.trim())
    .filter(Boolean);
  return parts.every((part) => /^type\s+/.test(part));
}

function isTypeOnlyImportOrExportClause(clause: ImportClause): boolean {
  const trimmed = clause.trim();
  if (/^type(?:\s+|\{|\*)/.test(trimmed)) return true;
  if (!trimmed || trimmed.startsWith('*')) return false;

  const namedOnly = trimmed.match(/^\{([\s\S]*)\}$/);
  return namedOnly ? areAllNamedSpecifiersTypeOnly(namedOnly[1]) : false;
}

interface BraceDepthUpdate {
  text: StatementText;
  depth: number;
}

function updateBraceDepth({ text, depth }: BraceDepthUpdate): number {
  let nextDepth = depth;
  for (const ch of text) {
    if (ch === '{') nextDepth++;
    else if (ch === '}') nextDepth = Math.max(0, nextDepth - 1);
  }
  return nextDepth;
}

function isStatementComplete(stmt: StatementText): boolean {
  if (stmt.includes(';')) return true;
  if (/\bfrom\s+['"][^'"]+['"]/.test(stmt)) return true;
  return /^import\s+['"][^'"]+['"]/.test(stmt);
}

interface StatementCursor {
  lines: StatementText[];
  startIndex: number;
}

function collectStatementLines({ lines, startIndex }: StatementCursor): {
  stmt: StatementText;
  endIndex: number;
} {
  let stmt = lines[startIndex];
  let idx = startIndex;
  while (idx + 1 < lines.length && !isStatementComplete(stmt)) {
    idx++;
    stmt += '\n' + lines[idx];
  }
  return { stmt, endIndex: idx };
}

function parseRuntimeRelativeSpecifier(stmt: StatementText): ModuleSpecifier | null {
  const sideEffect = stmt.match(/^import\s+(['"])([^'"]+)\1/);
  if (sideEffect) {
    return sideEffect[2].startsWith('.') ? sideEffect[2] : null;
  }

  const fromMatch = stmt.match(/^(?:import|export)\s+([\s\S]*?)\s+from\s+(['"])([^'"]+)\2/);
  if (!fromMatch) return null;

  const [, clause, , spec] = fromMatch;
  if (!spec.startsWith('.') || clause.includes(';')) return null;
  return isTypeOnlyImportOrExportClause(clause) ? null : spec;
}

function startsImportOrExport(line: StatementText): boolean {
  return /^(?:import\s|export\s+(?:type\s+)?(?:\*|\{))/.test(line);
}

function extractRuntimeRelativeSpecifiers(source: SourceText): ModuleSpecifier[] {
  const lines = stripCommentsAndBodies(source).split('\n');
  const specifiers: ModuleSpecifier[] = [];
  let braceDepth = 0;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (braceDepth !== 0 || !startsImportOrExport(line)) {
      braceDepth = updateBraceDepth({ text: line, depth: braceDepth });
      continue;
    }
    const { stmt, endIndex } = collectStatementLines({ lines, startIndex: i });
    const spec = parseRuntimeRelativeSpecifier(stmt);
    if (spec) specifiers.push(spec);
    braceDepth = updateBraceDepth({ text: stmt, depth: braceDepth });
    i = endIndex;
  }

  return specifiers;
}

interface ResolveRequest {
  fromFile: FilePath;
  specifier: ModuleSpecifier;
  knownFiles: Set<FilePath>;
}

function resolveRelativeTsFile({
  fromFile,
  specifier,
  knownFiles,
}: ResolveRequest): FilePath | null {
  const base = path.resolve(path.dirname(fromFile), specifier);
  const candidates = [base, `${base}.ts`, path.join(base, 'index.ts')];
  if (base.endsWith('.js')) {
    candidates.unshift(`${base.slice(0, -3)}.ts`);
  }
  return candidates.find((candidate) => knownFiles.has(candidate)) ?? null;
}

interface CycleSearchContext {
  graph: Map<FilePath, FilePath[]>;
  color: Map<FilePath, 0 | 1 | 2>;
  stack: FilePath[];
  cycles: FilePath[][];
  seenSignatures: Set<string>;
}

function recordCycle(ctx: CycleSearchContext, target: FilePath): void {
  const cycleStart = ctx.stack.indexOf(target);
  const cyclePath = [...ctx.stack.slice(cycleStart), target];
  const sig = cyclePath.join(' -> ');
  if (ctx.seenSignatures.has(sig)) return;
  ctx.seenSignatures.add(sig);
  ctx.cycles.push(cyclePath);
}

function visitNode(node: FilePath, ctx: CycleSearchContext): void {
  ctx.color.set(node, 1);
  ctx.stack.push(node);

  for (const next of ctx.graph.get(node) ?? []) {
    const state = ctx.color.get(next) ?? 0;
    if (state === 1) {
      recordCycle(ctx, next);
    } else if (state === 0) {
      visitNode(next, ctx);
    }
  }

  ctx.stack.pop();
  ctx.color.set(node, 2);
}

function findCycles(graph: Map<FilePath, FilePath[]>): FilePath[][] {
  const ctx: CycleSearchContext = {
    graph,
    color: new Map(),
    stack: [],
    cycles: [],
    seenSignatures: new Set(),
  };

  for (const node of Array.from(graph.keys()).sort()) {
    if ((ctx.color.get(node) ?? 0) === 0) {
      visitNode(node, ctx);
    }
  }

  return ctx.cycles;
}

function buildDependencyGraph(files: FilePath[]): Map<FilePath, FilePath[]> {
  const knownFiles = new Set(files);
  const graph = new Map<FilePath, FilePath[]>();

  for (const file of files) {
    const specs = extractRuntimeRelativeSpecifiers(readFileSync(file, 'utf8'));
    const resolved = specs
      .map((specifier) => resolveRelativeTsFile({ fromFile: file, specifier, knownFiles }))
      .filter((p): p is FilePath => p !== null);
    graph.set(file, Array.from(new Set(resolved)).sort());
  }

  return graph;
}

function toRel(absPath: FilePath): FilePath {
  return path.relative(REPO_ROOT, absPath).split(path.sep).join('/');
}

describe('static circular-import guard', () => {
  it('has no runtime circular imports under src/', () => {
    const files = walkTsFiles(SRC_DIR);
    expect(files.length).toBeGreaterThan(0);

    const cycles = findCycles(buildDependencyGraph(files));
    const formatted = cycles.map((c) => c.map(toRel).join(' -> '));
    expect(formatted, `Circular runtime import(s) detected:\n${formatted.join('\n')}`).toEqual([]);
  });
});
