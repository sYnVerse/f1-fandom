/** Line-based wikitext parsing helpers (avoids polynomial regex on wiki content). */

export function splitLines(text: string): string[] {
  return text.split(/\r?\n/);
}

export function parseWikiHeading(line: string): { level: number; name: string } | null {
  const trimmed = line.trim();
  let level = 0;
  while (level < trimmed.length && trimmed[level] === '=') {
    level++;
  }
  if (level < 2) return null;
  const suffix = '='.repeat(level);
  if (!trimmed.endsWith(suffix)) return null;
  const name = trimmed.slice(level, trimmed.length - level).trim();
  if (!name) return null;
  return { level, name };
}

export function isWikiHeadingLine(line: string): boolean {
  return parseWikiHeading(line) !== null;
}

export function sectionHeadingMatches(line: string, header: string): boolean {
  const parsedHeader = parseWikiHeading(header.trim());
  if (parsedHeader) {
    const parsed = parseWikiHeading(line);
    if (!parsed) return false;
    return (
      parsed.level === parsedHeader.level &&
      parsed.name.toLowerCase() === parsedHeader.name.toLowerCase()
    );
  }
  return line.trim() === header.trim();
}

export interface SectionRange {
  startLine: number;
  endLine: number;
  headingLine: string;
}

function findNextHeadingLine(lines: string[], fromIndex: number): number {
  for (let j = fromIndex; j < lines.length; j++) {
    if (isWikiHeadingLine(lines[j])) return j;
  }
  return lines.length;
}

export function findSectionRanges(fullText: string, header: string): SectionRange[] {
  const lines = splitLines(fullText);
  const ranges: SectionRange[] = [];

  for (let i = 0; i < lines.length; i++) {
    if (!sectionHeadingMatches(lines[i], header)) continue;
    ranges.push({
      startLine: i,
      endLine: findNextHeadingLine(lines, i + 1),
      headingLine: lines[i],
    });
  }

  return ranges;
}

export function pageContainsHeader(fullText: string, header: string): boolean {
  return splitLines(fullText).some((line) => sectionHeadingMatches(line, header));
}

export function stripLeadingHeadingFromContent(content: string): string {
  const lines = splitLines(content);
  if (lines.length > 0 && parseWikiHeading(lines[0])) {
    return lines.slice(1).join('\n').trim();
  }
  return content.trim();
}

function stripDelimitedRanges(
  text: string,
  openToken: string,
  findEnd: (input: string, start: number) => number,
): string {
  let result = '';
  let i = 0;
  while (i < text.length) {
    const start = text.indexOf(openToken, i);
    if (start === -1) return result + text.slice(i);
    result += text.slice(i, start);
    const end = findEnd(text, start);
    if (end === -1) return result;
    i = Math.min(end, text.length);
  }
  return result;
}

export function stripWikiComments(text: string): string {
  return stripDelimitedRanges(text, '<!--', (input, start) => {
    const closeIdx = input.indexOf('-->', start + 4);
    return closeIdx === -1 ? -1 : closeIdx + 3;
  });
}

function advanceTemplateDepth(pair: string, depth: number): number {
  if (pair === '{{') return depth + 1;
  if (pair === '}}') return depth - 1;
  return depth;
}

function findBalancedTemplateEnd(text: string, start: number): number {
  let depth = 0;
  let j = start;
  while (j < text.length - 1) {
    const pair = text.slice(j, j + 2);
    const nextDepth = advanceTemplateDepth(pair, depth);
    if (nextDepth === depth) {
      j++;
      continue;
    }
    depth = nextDepth;
    j += 2;
    if (depth === 0) return j;
  }
  return j;
}

export function stripWikiTemplates(text: string): string {
  return stripDelimitedRanges(text, '{{', findBalancedTemplateEnd);
}

export interface PipeParamLineParts {
  prefix: string;
  name: string;
  separator: string;
  value: string;
  suffix: string;
}

function skipHorizontalWhitespace(line: string, from: number): number {
  let idx = from;
  while (idx < line.length) {
    const ch = line[idx];
    if (ch !== ' ' && ch !== '\t') break;
    idx++;
  }
  return idx;
}

/** Parse a `| name = value` template/stat line, preserving spacing for rebuild. */
export function parsePipeParamLine(line: string): PipeParamLineParts | null {
  const start = skipHorizontalWhitespace(line, 0);
  if (line[start] !== '|') return null;

  const prefixEnd = skipHorizontalWhitespace(line, start + 1);
  const eqIndex = line.indexOf('=', prefixEnd);
  if (eqIndex === -1) return null;

  const name = line.slice(prefixEnd, eqIndex).trim();
  const nameStart = line.indexOf(name, prefixEnd);
  if (nameStart === -1) return null;

  const afterEq = line.slice(eqIndex + 1);
  const valueEnd = afterEq.trimEnd();

  return {
    prefix: line.slice(start, prefixEnd),
    name,
    separator: line.slice(nameStart + name.length, eqIndex + 1),
    value: valueEnd.trim(),
    suffix: afterEq.slice(valueEnd.length),
  };
}

export function extractBackgroundTemplates(sectionContent: string): {
  weatherTemplate: string;
  tyresTemplate: string;
} {
  let weatherTemplate = '';
  let tyresTemplate = '';

  let i = 0;
  while (i < sectionContent.length) {
    const start = sectionContent.indexOf('{{', i);
    if (start === -1) break;

    const end = findBalancedTemplateEnd(sectionContent, start);
    const templateContent = sectionContent.slice(start, end);
    const inner = templateContent.slice(2).trim();

    if (/^Weather/i.test(inner)) {
      weatherTemplate = templateContent;
    } else if (/^AvailableTyre/i.test(inner)) {
      tyresTemplate = templateContent;
    }

    i = Math.min(end, sectionContent.length);
  }

  return { weatherTemplate, tyresTemplate };
}
