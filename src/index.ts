import * as Sentry from '@sentry/cloudflare';
import { createSentryOptions } from './sentry';
import { createF1ApiContextFromEnv } from './f1-api';
import {
  acquireCronSyncLock,
  beginKvInvocation,
  endKvInvocation,
  releaseCronSyncLock,
} from './kv-ops';
import { corsResponse, dispatchHttpRequest } from './http-routes';
import { executeScheduledSync } from './cron-round-sync';

export {
  findInfoboxRange,
  getInfoboxParameterValue,
  isInfoboxParameterEmpty,
  isInfoboxSyncComplete,
  updateParameterInInfobox,
  findBestHeader,
  isPlaceholder,
} from './infobox-helpers';

export {
  parseLatestDataTemplate,
  generateLatestDataWikitext,
  computeNextLatestDataValues,
} from './latest-data-sync';
export type { LatestDataValues } from './latest-data-sync';

export default Sentry.withSentry(createSentryOptions, {
  async fetch(request: Request, env: any, _ctx: any): Promise<Response> {
    if (request.method === 'OPTIONS') {
      return corsResponse('', 204);
    }

    beginKvInvocation();
    try {
      const apiCtx = createF1ApiContextFromEnv(env);
      return await dispatchHttpRequest(request, env, apiCtx);
    } catch (e: any) {
      return corsResponse({ error: e.message }, 500);
    } finally {
      await endKvInvocation(env.F1_WIKI_STATE);
    }
  },

  async scheduled(event: any, env: any, _ctx: any): Promise<void> {
    beginKvInvocation();
    const lockOwner = crypto.randomUUID();
    let lockHeld = false;
    try {
      const cronTrigger = event?.cron || '';
      console.log(`Scheduled sync trigger fired! Trigger: ${cronTrigger || 'manual/unknown'}`);

      if (!env.WIKI_BOT_USERNAME || !env.WIKI_BOT_PASSWORD) {
        console.error(
          'Sync cancelled: Bot credentials (WIKI_BOT_USERNAME or WIKI_BOT_PASSWORD) not found in secrets.',
        );
        return;
      }
      if (cronTrigger === '*/21 * * * *' && new Date().getUTCMinutes() === 0) {
        console.log('High-frequency sync skipped: hourly cron runs at the top of each hour.');
        return;
      }

      lockHeld = await acquireCronSyncLock(env.F1_WIKI_STATE, lockOwner);
      if (!lockHeld) return;

      const apiCtx = createF1ApiContextFromEnv(env);
      await executeScheduledSync(env, apiCtx, cronTrigger);
    } catch (e: any) {
      console.error('Scheduled sync failed:', e.message);
    } finally {
      if (lockHeld) {
        await releaseCronSyncLock(env.F1_WIKI_STATE, lockOwner);
      }
      await endKvInvocation(env.F1_WIKI_STATE);
    }
  },
});
