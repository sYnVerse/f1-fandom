import { DRIVER_TO_CONSTRUCTOR_2026 } from './season-roster-2026';
import {
  sanitizeConstructorTemplateName,
  sanitizeWikiPlain,
} from './wikitext-sanitize';

const FLAGS: Record<string, string> = {
  British: '{{GBR}}',
  Dutch: '{{NED}}',
  Finnish: '{{FIN}}',
  French: '{{FRA}}',
  Spanish: '{{ESP}}',
  Japanese: '{{JPN}}',
  German: '{{GER}}',
  Mexican: '{{MEX}}',
  Canadian: '{{CAN}}',
  Monegasque: '{{MCO}}',
  Australian: '{{AUS}}',
  Italian: '{{ITA}}',
  Russian: '{{RAF}}',
  Chinese: '{{CHN}}',
  Thai: '{{THA}}',
  Brazilian: '{{BRA}}',
  Belgian: '{{BEL}}',
  Danish: '{{DEN}}',
  Indonesian: '{{INA}}',
  Swedish: '{{SWE}}',
  Polish: '{{POL}}',
  American: '{{USA}}',
  'New Zealander': '{{NZL}}',
  Argentine: '{{ARG}}',
};

export function getFlag(nationality: string): string {
  return FLAGS[sanitizeWikiPlain(nationality, 40)] || '{{NoFlag}}';
}

export function getNationalityCode(nationality: string): string {
  const match = (FLAGS[nationality] || '').match(/\{\{([A-Z]{3})\}\}/);
  return match ? match[1] : '';
}

const CONSTRUCTORS: Record<string, string> = {
  mercedes: '{{GER}} {{Mercedes-CON}}',
  red_bull: '{{AUT}} {{Red Bull-CON}}',
  aston_martin: '{{GBR}} {{Aston Martin-Honda}}',
  ferrari: '{{ITA}} {{Ferrari-CON}}',
  haas: '{{USA}} {{Haas-Ferrari}}',
  williams: '{{GBR}} {{Williams-Mercedes}}',
  alphatauri: '{{ITA}} {{AlphaTauri-Red Bull}}',
  alpine: '{{FRA}} {{Alpine-Mercedes}}',
  mclaren: '{{GBR}} {{McLaren-Mercedes}}',
  alfa: '{{SUI}} {{Alfa Romeo-Ferrari}}',
  racing_point: '{{GBR}} {{Racing Point-BWT Mercedes}}',
  renault: '{{FRA}} {{Renault-CON}}',
  sauber: '{{SUI}} {{Sauber-Ferrari}}',
  rb: '{{ITA}} {{Racing Bulls-CON}}',
  cadillac: '{{USA}} {{Cadillac-Ferrari}}',
  audi: '{{SUI}} {{Audi-CON}}',
};

function isMissingConstructor(id: string, constructorName: string): boolean {
  return !id || id === 'unknown' || !constructorName || constructorName === 'Unknown';
}

export function getTeamTemplate(constructorId: string, constructorName: string): string {
  const id = String(constructorId || '').toLowerCase();
  if (CONSTRUCTORS[id]) return CONSTRUCTORS[id];
  if (isMissingConstructor(id, constructorName)) return '{{Team-Placeholder}}';
  const safeName = sanitizeConstructorTemplateName(constructorName);
  return safeName ? `{{${safeName}-CON}}` : '{{Team-Placeholder}}';
}

/** True when a team template is usable (not a placeholder / Unknown-CON). */
export function isUsableTeamTemplate(template: string | undefined | null): boolean {
  if (!template) return false;
  return !template.includes('Unknown-CON') && !template.includes('Team-Placeholder');
}

/** Resolve a driver's team wikitext, preferring valid quali data then the season roster map. */
export function resolveDriverTeamTemplate(
  driverId: string,
  qualiTeamMap: Record<string, string>
): string {
  const fromQuali = qualiTeamMap[driverId];
  if (isUsableTeamTemplate(fromQuali)) return fromQuali;
  const constructorId = DRIVER_TO_CONSTRUCTOR_2026[driverId];
  return constructorId ? getTeamTemplate(constructorId, constructorId) : '{{Team-Placeholder}}';
}

export function parseSeconds(value: string): number {
  if (!value.includes(':')) return parseFloat(value);
  const [mins, secs] = value.split(':');
  return parseInt(mins, 10) * 60 + parseFloat(secs);
}

// Convert time differential (e.g. +0.087s) to absolute based on a base time
export function convertTimeDifferentialToAbsolute(baseTime: string, differential: string): string {
  if (!differential || !baseTime) return differential;
  const diffSeconds = parseFloat(differential.replace('+', '').replace('s', '').trim());
  const baseTotalSeconds = parseSeconds(baseTime);
  if (isNaN(diffSeconds) || isNaN(baseTotalSeconds)) return differential;

  const total = baseTotalSeconds + diffSeconds;
  const minutes = Math.floor(total / 60);
  const seconds = total % 60;
  if (minutes <= 0) return seconds.toFixed(3);
  const formattedSecs = seconds.toLocaleString('en-US', {
    minimumIntegerDigits: 2,
    minimumFractionDigits: 3,
    maximumFractionDigits: 3,
  });
  return `${minutes}:${formattedSecs}`;
}

export function timeToSeconds(t: string): number {
  return !t || t === 'nan' ? Infinity : parseSeconds(t);
}
