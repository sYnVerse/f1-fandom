export const MAX_EDIT_FAILURES = 3;
export const KV_DAILY_PUTS_PREFIX = 'kv_daily_puts:';
export const PROXY_LOGS_KEY = 'proxy_daily_logs';

export interface ApiLogEntry {
  action: string;
  method: string;
  url: string;
  success: boolean;
  errorReason: string | null;
  timestamp: string;
}

let apiLogBuffer: ApiLogEntry[] = [];
const warningBuffers = new Map<string, string[]>();
let invocationPutCount = 0;
let invocationActive = false;

export class EditBlockedError extends Error {
  constructor(pageTitle: string, failures: number) {
    super(`Edit blocked for "${pageTitle}" after ${failures} consecutive failures`);
    this.name = 'EditBlockedError';
  }
}

export function beginKvInvocation(): void {
  apiLogBuffer = [];
  warningBuffers.clear();
  invocationPutCount = 0;
  invocationActive = true;
}

export function getInvocationPutCount(): number {
  return invocationPutCount;
}

export function isKvInvocationActive(): boolean {
  return invocationActive;
}

export async function trackedKvPut(
  kv: any,
  key: string,
  value: string,
  options?: { expirationTtl?: number },
): Promise<void> {
  if (!kv) return;
  await kv.put(key, value, options);
  invocationPutCount++;
}

async function rawKvPut(kv: any, key: string, value: string): Promise<void> {
  if (!kv) return;
  await kv.put(key, value);
  invocationPutCount++;
}

export function bufferApiLog(entry: Omit<ApiLogEntry, 'timestamp'> & { timestamp?: string }): void {
  if (!invocationActive) return;
  apiLogBuffer.push({
    ...entry,
    timestamp: entry.timestamp || new Date().toISOString(),
  });
}

export function bufferKvWarning(key: string, message: string): void {
  if (!invocationActive) return;
  const existing = warningBuffers.get(key) || [];
  existing.push(message);
  warningBuffers.set(key, existing);
}

export function getPacificDateString(date = new Date()): string {
  const formatter = new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/Los_Angeles',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  });
  const parts = formatter.formatToParts(date);
  const year = parts.find((p) => p.type === 'year')?.value;
  const month = parts.find((p) => p.type === 'month')?.value;
  const day = parts.find((p) => p.type === 'day')?.value;
  return `${year}-${month}-${day}`;
}

export async function endKvInvocation(kv: any): Promise<void> {
  if (!kv || !invocationActive) {
    invocationActive = false;
    return;
  }

  try {
    if (apiLogBuffer.length > 0) {
      const raw = await kv.get(PROXY_LOGS_KEY);
      const existing = raw ? JSON.parse(raw) : [];
      await rawKvPut(kv, PROXY_LOGS_KEY, JSON.stringify([...existing, ...apiLogBuffer]));
    }

    for (const [warnKey, messages] of warningBuffers.entries()) {
      if (messages.length === 0) continue;
      const raw = await kv.get(warnKey);
      const existing: string[] = raw ? JSON.parse(raw) : [];
      await rawKvPut(kv, warnKey, JSON.stringify([...existing, ...messages]));
    }

    if (invocationPutCount > 0) {
      const dateStr = getPacificDateString();
      const countKey = `${KV_DAILY_PUTS_PREFIX}${dateStr}`;
      const raw = await kv.get(countKey);
      const current = raw ? parseInt(raw, 10) : 0;
      await rawKvPut(kv, countKey, String(current + invocationPutCount));
    }
  } finally {
    apiLogBuffer = [];
    warningBuffers.clear();
    invocationPutCount = 0;
    invocationActive = false;
  }
}

export function editFailureKey(pageTitle: string): string {
  return `edit_fail_count:${pageTitle.slice(0, 150)}`;
}

export async function getEditFailureCount(kv: any, pageTitle: string): Promise<number> {
  if (!kv) return 0;
  const raw = await kv.get(editFailureKey(pageTitle));
  const count = raw ? parseInt(raw, 10) : 0;
  return Number.isFinite(count) ? count : 0;
}

export async function isEditBlocked(kv: any, pageTitle: string): Promise<boolean> {
  return (await getEditFailureCount(kv, pageTitle)) >= MAX_EDIT_FAILURES;
}

export async function recordEditFailure(kv: any, pageTitle: string): Promise<number> {
  if (!kv) return 0;
  const count = (await getEditFailureCount(kv, pageTitle)) + 1;
  await trackedKvPut(kv, editFailureKey(pageTitle), String(count));
  if (count >= MAX_EDIT_FAILURES) {
    console.warn(`Edit blocked for "${pageTitle}" after ${count} consecutive failures`);
  }
  return count;
}

export async function clearEditFailures(kv: any, pageTitle: string): Promise<void> {
  if (!kv) return;
  await kv.delete(editFailureKey(pageTitle));
}

/** Full wiki edit payload retained after a double-failure so the next cron can replay it. */
export interface PendingWikiEdit {
  title: string;
  text: string;
  summary: string;
  domain: string;
  apiEndpoint?: string | null;
  /** GP page round whose section sync flags should be set after a successful replay. */
  gpRound?: number;
  /** GpPageSection values to mark synced after a successful replay. */
  gpSections?: string[];
  /** Additional KV sync keys (templates, etc.) to mark after a successful replay. */
  syncKeys?: string[];
  savedAt: string;
}

export const PENDING_WIKI_EDIT_INDEX_KEY = 'pending_wiki_edit_index';
export const PENDING_WIKI_EDIT_TTL_SECONDS = 60 * 60 * 24 * 7; // 7 days

export function pendingWikiEditKey(pageTitle: string): string {
  return `pending_wiki_edit:${pageTitle.slice(0, 150)}`;
}

export async function listPendingWikiEditTitles(kv: any): Promise<string[]> {
  if (!kv) return [];
  const raw = await kv.get(PENDING_WIKI_EDIT_INDEX_KEY);
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter((t: unknown) => typeof t === 'string') : [];
  } catch {
    return [];
  }
}

async function writePendingWikiEditIndex(kv: any, titles: string[]): Promise<void> {
  const unique = [...new Set(titles)];
  if (unique.length === 0) {
    await kv.delete(PENDING_WIKI_EDIT_INDEX_KEY);
    return;
  }
  await trackedKvPut(kv, PENDING_WIKI_EDIT_INDEX_KEY, JSON.stringify(unique));
}

export async function savePendingWikiEdit(kv: any, edit: PendingWikiEdit): Promise<void> {
  if (!kv) return;
  const payload: PendingWikiEdit = {
    ...edit,
    savedAt: edit.savedAt || new Date().toISOString(),
  };
  await trackedKvPut(kv, pendingWikiEditKey(payload.title), JSON.stringify(payload), {
    expirationTtl: PENDING_WIKI_EDIT_TTL_SECONDS,
  });
  const titles = await listPendingWikiEditTitles(kv);
  if (!titles.includes(payload.title)) {
    titles.push(payload.title);
    await writePendingWikiEditIndex(kv, titles);
  }
  console.log(`Saved pending wiki edit for "${payload.title}" to KV for cron replay`);
}

export async function loadPendingWikiEdit(
  kv: any,
  pageTitle: string,
): Promise<PendingWikiEdit | null> {
  if (!kv) return null;
  const raw = await kv.get(pendingWikiEditKey(pageTitle));
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as PendingWikiEdit;
    if (!parsed?.title || typeof parsed.text !== 'string') return null;
    return parsed;
  } catch {
    return null;
  }
}

export async function clearPendingWikiEdit(kv: any, pageTitle: string): Promise<void> {
  if (!kv) return;
  await kv.delete(pendingWikiEditKey(pageTitle));
  const titles = (await listPendingWikiEditTitles(kv)).filter((t) => t !== pageTitle);
  await writePendingWikiEditIndex(kv, titles);
}

const CRON_SYNC_LOCK_KEY = 'cron_sync_lock';
/** Allows LLM generation + a 10s edit retry without the lock expiring mid-run. */
const CRON_SYNC_LOCK_TTL_SECONDS = 180;

/** Best-effort mutex so hourly and high-frequency crons do not overlap. */
export async function acquireCronSyncLock(kv: any, ownerId: string): Promise<boolean> {
  if (!kv) return true;
  const existing = await kv.get(CRON_SYNC_LOCK_KEY);
  if (existing && existing !== ownerId) {
    console.log(`Cron sync skipped: lock held by ${existing}`);
    return false;
  }
  await trackedKvPut(kv, CRON_SYNC_LOCK_KEY, ownerId, {
    expirationTtl: CRON_SYNC_LOCK_TTL_SECONDS,
  });
  const check = await kv.get(CRON_SYNC_LOCK_KEY);
  return check === ownerId;
}

export async function releaseCronSyncLock(kv: any, ownerId: string): Promise<void> {
  if (!kv) return;
  const existing = await kv.get(CRON_SYNC_LOCK_KEY);
  if (existing === ownerId) {
    await kv.delete(CRON_SYNC_LOCK_KEY);
  }
}

export async function getDailyKvPutCount(kv: any, dateStr?: string): Promise<number> {
  if (!kv) return 0;
  const key = `${KV_DAILY_PUTS_PREFIX}${dateStr || getPacificDateString()}`;
  const raw = await kv.get(key);
  const count = raw ? parseInt(raw, 10) : 0;
  return Number.isFinite(count) ? count : 0;
}

/** Cloudflare Workers KV free-tier daily write limit (for email reporting). */
export const KV_FREE_TIER_DAILY_WRITE_LIMIT = 1000;
