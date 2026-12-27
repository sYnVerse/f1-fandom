import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  KV_DAILY_PUTS_PREFIX,
  KV_FREE_TIER_DAILY_WRITE_LIMIT,
  PROXY_LOGS_KEY,
} from '../../src/kv-ops';
import { checkAndSendDailySummary } from '../../src/daily-summary';

function createMockKv(initial: Record<string, string> = {}) {
  const store = new Map<string, string>(Object.entries(initial));
  return {
    store,
    get: vi.fn<(key: string) => Promise<string | null>>(
      async (key: string) => store.get(key) ?? null,
    ),
    put: vi.fn<(key: string, value: string) => Promise<void>>(
      async (key: string, value: string) => {
        store.set(key, value);
      },
    ),
    delete: vi.fn<(key: string) => Promise<void>>(async (key: string) => {
      store.delete(key);
    }),
  };
}

describe('daily-summary', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('does not send before 6:00 AM Pacific (PDT) and sends at 6:00 AM Pacific', async () => {
    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(new Response('{}', { status: 200 }));
    const kv = createMockKv();
    const env = { F1_WIKI_STATE: kv, RESEND_API_KEY: 're_test' };

    // 2026-06-15T12:59:00Z = 05:59 AM PDT (UTC-7)
    vi.setSystemTime(new Date('2026-06-15T12:59:00Z'));
    await checkAndSendDailySummary(env);
    expect(fetchSpy).not.toHaveBeenCalled();

    // 2026-06-15T13:00:00Z = 06:00 AM PDT (UTC-7)
    vi.setSystemTime(new Date('2026-06-15T13:00:00Z'));
    await checkAndSendDailySummary(env);
    expect(fetchSpy).toHaveBeenCalledTimes(1);

    const rawBody = (fetchSpy.mock.calls[0][1] as RequestInit).body;
    const payload = JSON.parse(typeof rawBody === 'string' ? rawBody : '');
    expect(payload.subject).toBe('F1 Bot Daily API Summary - 2026-06-15');
    expect(kv.store.get('last_summary_email_sent_date')).toBe('2026-06-15');
  });

  it('respects PST (UTC-8) date window gating in winter', async () => {
    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(new Response('{}', { status: 200 }));
    const kv = createMockKv();
    const env = { F1_WIKI_STATE: kv, RESEND_API_KEY: 're_test' };

    // 2026-01-15T13:30:00Z = 05:30 AM PST (UTC-8)
    vi.setSystemTime(new Date('2026-01-15T13:30:00Z'));
    await checkAndSendDailySummary(env);
    expect(fetchSpy).not.toHaveBeenCalled();

    // 2026-01-15T14:00:00Z = 06:00 AM PST (UTC-8)
    vi.setSystemTime(new Date('2026-01-15T14:00:00Z'));
    await checkAndSendDailySummary(env);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(kv.store.get('last_summary_email_sent_date')).toBe('2026-01-15');
  });

  it('skips when already sent today or when KV / API key is missing', async () => {
    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(new Response('{}', { status: 200 }));
    vi.setSystemTime(new Date('2026-06-15T15:00:00Z'));

    await checkAndSendDailySummary({});
    await checkAndSendDailySummary({ F1_WIKI_STATE: createMockKv() });
    await checkAndSendDailySummary({ RESEND_API_KEY: 're_test' });

    const kv = createMockKv({ last_summary_email_sent_date: '2026-06-15' });
    await checkAndSendDailySummary({ F1_WIKI_STATE: kv, RESEND_API_KEY: 're_test' });

    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('formats an empty / no-activity day cleanly with zero failures and green KV usage', async () => {
    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(new Response('{}', { status: 200 }));
    const kv = createMockKv();
    vi.setSystemTime(new Date('2026-06-15T15:00:00Z'));

    await checkAndSendDailySummary({ F1_WIKI_STATE: kv, RESEND_API_KEY: 're_test' });

    expect(fetchSpy).toHaveBeenCalledTimes(1);
    const rawBody = (fetchSpy.mock.calls[0][1] as RequestInit).body;
    const body = JSON.parse(typeof rawBody === 'string' ? rawBody : '');
    expect(body.html).toContain('All API calls completed successfully. No failures encountered.');
    expect(body.html).toContain('0% of 1000 free-tier daily limit');
    expect(body.html).toContain('#059669');
    expect(body.html).not.toContain('Failure Log & Reasons');
    expect(body.html).not.toContain('Unknown Test Driver Flags');
    expect(body.html).not.toContain('F1.com Crawler Failures');
  });

  it('formats failures, warnings, fallback Unknown error, and high KV usage thresholds', async () => {
    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(new Response('{}', { status: 200 }));
    const dateStr = '2026-06-15';
    vi.setSystemTime(new Date(`${dateStr}T15:00:00Z`));

    const kv = createMockKv({
      [PROXY_LOGS_KEY]: JSON.stringify([
        { action: 'get_page', method: 'GET', success: true },
        {
          action: 'edit_page',
          method: 'POST',
          success: false,
          errorReason: 'HTTP 429 Too Many Requests',
        },
        { action: 'login', method: 'POST', success: false },
      ]),
      missing_test_driver_flags: JSON.stringify(['Unknown flag for XYZ']),
      f1_crawler_failures: JSON.stringify(['FP1 scrape timed out']),
      [`${KV_DAILY_PUTS_PREFIX}${dateStr}`]: String(KV_FREE_TIER_DAILY_WRITE_LIMIT + 250),
    });

    await checkAndSendDailySummary({ F1_WIKI_STATE: kv, RESEND_API_KEY: 're_test' });

    const rawBody = (fetchSpy.mock.calls[0][1] as RequestInit).body;
    const body = JSON.parse(typeof rawBody === 'string' ? rawBody : '');
    expect(body.html).toContain('Failure Log & Reasons');
    expect(body.html).toContain('HTTP 429 Too Many Requests');
    expect(body.html).toContain('Unknown error');
    expect(body.html).toContain('Unknown flag for XYZ');
    expect(body.html).toContain('FP1 scrape timed out');
    expect(body.html).toContain('100% of 1000 free-tier daily limit'); // capped at 100%
    expect(body.html).toContain('#dc2626'); // red at >= 80%

    // Clears logs and warnings after success
    expect(kv.store.get('last_summary_email_sent_date')).toBe(dateStr);
    expect(kv.store.get(PROXY_LOGS_KEY)).toBeUndefined();
    expect(kv.store.get('missing_test_driver_flags')).toBeUndefined();
    expect(kv.store.get('f1_crawler_failures')).toBeUndefined();
  });

  it('uses amber KV usage color at 50%-79% capacity', async () => {
    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(new Response('{}', { status: 200 }));
    const dateStr = '2026-06-15';
    vi.setSystemTime(new Date(`${dateStr}T15:00:00Z`));
    const kv = createMockKv({
      [`${KV_DAILY_PUTS_PREFIX}${dateStr}`]: '500',
    });

    await checkAndSendDailySummary({ F1_WIKI_STATE: kv, RESEND_API_KEY: 're_test' });

    const rawBody = (fetchSpy.mock.calls[0][1] as RequestInit).body;
    const body = JSON.parse(typeof rawBody === 'string' ? rawBody : '');
    expect(body.html).toContain('50% of 1000 free-tier daily limit');
    expect(body.html).toContain('#d97706');
  });

  it('retains logs and does not mark sent date when Resend returns an error so next run retries', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(new Response('Temporary failure', { status: 500 }))
      .mockResolvedValueOnce(new Response('{}', { status: 200 }));

    const dateStr = '2026-06-15';
    vi.setSystemTime(new Date(`${dateStr}T15:00:00Z`));
    const kv = createMockKv({
      [PROXY_LOGS_KEY]: JSON.stringify([
        { action: 'edit', method: 'POST', success: false, errorReason: 'timeout' },
      ]),
      missing_test_driver_flags: JSON.stringify(['flag-warn']),
      f1_crawler_failures: JSON.stringify(['crawl-warn']),
    });
    const env = { F1_WIKI_STATE: kv, RESEND_API_KEY: 're_test' };

    await checkAndSendDailySummary(env);
    expect(errorSpy).toHaveBeenCalled();
    expect(kv.store.get('last_summary_email_sent_date')).toBeUndefined();
    expect(kv.store.get(PROXY_LOGS_KEY)).toBeDefined();
    expect(kv.store.get('missing_test_driver_flags')).toBeDefined();
    expect(kv.store.get('f1_crawler_failures')).toBeDefined();

    // Retry succeeds and clears state
    await checkAndSendDailySummary(env);
    expect(fetchSpy).toHaveBeenCalledTimes(2);
    expect(kv.store.get('last_summary_email_sent_date')).toBe(dateStr);
    expect(kv.store.get(PROXY_LOGS_KEY)).toBeUndefined();
  });
});
