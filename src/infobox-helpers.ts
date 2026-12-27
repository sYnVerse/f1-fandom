import { pageContainsHeader } from './wikitext-parse';

function findBalancedBraceEnd(wikitext: string, start: number): number {
  let braceCount = 0;
  for (let i = start; i < wikitext.length; i++) {
    const pair = wikitext.slice(i, i + 2);
    if (pair === '{{') {
      braceCount++;
      i++;
      continue;
    }
    if (pair !== '}}') continue;
    braceCount--;
    i++;
    if (braceCount === 0) return i + 1;
  }
  return -1;
}

export function findInfoboxRange(wikitext: string): { start: number; end: number; content: string } | null {
  const match = wikitext.match(/\{\{\s*Infobox[ _][a-zA-Z_]+/);
  if (!match || match.index === undefined) return null;

  const end = findBalancedBraceEnd(wikitext, match.index);
  if (end === -1) return null;
  return { start: match.index, end, content: wikitext.slice(match.index, end) };
}

function parseInfoboxParamLine(line: string): { name: string; eqIndex: number } | null {
  const pipeIndex = line.indexOf('|');
  if (pipeIndex === -1) return null;
  const eqIndex = line.indexOf('=', pipeIndex);
  if (eqIndex === -1) return null;
  return { name: line.slice(pipeIndex + 1, eqIndex).trim(), eqIndex };
}

function findInfoboxParamLineIndex(lines: string[], key: string): number {
  return lines.findIndex(line => parseInfoboxParamLine(line)?.name === key);
}

export function getInfoboxParameterValue(infobox: string, key: string): string | null {
  for (const line of infobox.split(/\r?\n/)) {
    const parsed = parseInfoboxParamLine(line);
    if (parsed && parsed.name === key) {
      return line.slice(parsed.eqIndex + 1).trim();
    }
  }
  return null;
}

export function isInfoboxParameterEmpty(value: string | null): boolean {
  return value === null || value.trim().length === 0;
}

/** True when all infobox fields for a concluded race weekend are populated. */
export function isInfoboxSyncComplete(
  wikitext: string,
  options: { hasQualiData: boolean; hasSprintData: boolean; hasRaceData: boolean }
): boolean {
  if (!options.hasRaceData) return false;
  const range = findInfoboxRange(wikitext);
  if (!range) return false;

  const requiredKeys = ['winner'];
  if (options.hasQualiData) requiredKeys.push('pole');
  if (options.hasSprintData) {
    requiredKeys.push('sprintwinner', 'sprintsecond', 'sprintthird', 'sprintpole');
  }
  return requiredKeys.every(key => !isInfoboxParameterEmpty(getInfoboxParameterValue(range.content, key)));
}

function insertInfoboxParamBeforeClose(lines: string[], infobox: string, key: string, value: string): string {
  for (let i = lines.length - 1; i >= 0; i--) {
    if (lines[i].trim() === '}}') {
      lines.splice(i, 0, `| ${key} = ${value}`);
      return lines.join('\n');
    }
  }
  const closingIndex = infobox.lastIndexOf('}}');
  if (closingIndex === -1) return infobox;
  return infobox.slice(0, closingIndex) + `|${key}=${value}` + infobox.slice(closingIndex);
}

export function updateParameterInInfobox(infobox: string, key: string, value: string): string {
  const lines = infobox.split(/\r?\n/);
  const lineIndex = findInfoboxParamLineIndex(lines, key);
  if (lineIndex >= 0) {
    const parsed = parseInfoboxParamLine(lines[lineIndex]);
    if (parsed) {
      lines[lineIndex] = `${lines[lineIndex].slice(0, parsed.eqIndex + 1)} ${value}`;
      return lines.join('\n');
    }
  }
  return insertInfoboxParamBeforeClose(lines, infobox, key, value);
}

export function findBestHeader(fullText: string, options: string[], defaultHeader: string): string {
  return options.find(opt => pageContainsHeader(fullText, opt.trim())) ?? defaultHeader;
}

function isPlaceholderResultValue(value: string): boolean {
  const trimmed = value.trim();
  return trimmed === '' || trimmed === '{{TD}}';
}

export function isPlaceholder(wikitext: string): boolean {
  for (const line of wikitext.split('\n')) {
    const match = line.match(/^\|([^=]+)=\s*(.*)/);
    if (!match || match[1].trim() === '#default') continue;
    if (!isPlaceholderResultValue(match[2])) return false;
  }
  return true;
}
