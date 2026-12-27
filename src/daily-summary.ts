import {
  getDailyKvPutCount,
  getPacificDateString,
  KV_FREE_TIER_DAILY_WRITE_LIMIT,
  trackedKvPut,
} from './kv-ops';

function getCurrentPacificHour(): number {
  const formatter = new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/Los_Angeles',
    hour: '2-digit',
    hour12: false,
  });
  const hourStr = formatter.formatToParts(new Date()).find((p) => p.type === 'hour')?.value || '0';
  return parseInt(hourStr, 10);
}

function buildFailedLogsSection(failedLogs: any[]): string {
  if (failedLogs.length === 0) {
    return `
          <div style="padding: 16px; background-color: #ecfdf5; border: 1px solid #d1fae5; border-radius: 8px; text-align: center; color: #065f46; font-size: 14px; font-weight: 500; margin-top: 16px;">
            ✓ All API calls completed successfully. No failures encountered.
          </div>
        `;
  }
  const rows = failedLogs
    .map(
      (l, idx) => `
                  <tr style="border-bottom: ${idx === failedLogs.length - 1 ? 'none' : '1px solid #fee2e2'};">
                    <td style="color: #1f2937; font-weight: 500; padding: 12px;">${l.action}</td>
                    <td style="color: #4b5563; padding: 12px;"><code style="font-family: monospace; background-color: #f3f4f6; padding: 2px 4px; border-radius: 4px;">${l.method}</code></td>
                    <td style="color: #b91c1c; word-break: break-all; padding: 12px;">${l.errorReason || 'Unknown error'}</td>
                  </tr>
                `,
    )
    .join('');
  return `
          <h3 style="margin: 24px 0 12px 0; color: #dc2626; font-size: 16px; font-weight: 600;">Failure Log & Reasons</h3>
          <div style="border: 1px solid #fee2e2; border-radius: 8px; overflow: hidden; margin-bottom: 8px;">
            <table border="0" cellpadding="12" cellspacing="0" width="100%" style="font-size: 13px; text-align: left; border-collapse: collapse; width: 100%;">
              <thead>
                <tr style="background-color: #fef2f2; border-bottom: 1px solid #fee2e2;">
                  <th style="color: #991b1b; font-weight: 600; width: 25%; padding: 12px;">Action</th>
                  <th style="color: #991b1b; font-weight: 600; width: 15%; padding: 12px;">Method</th>
                  <th style="color: #991b1b; font-weight: 600; width: 60%; padding: 12px;">Reason for Failure</th>
                </tr>
              </thead>
              <tbody>${rows}</tbody>
            </table>
          </div>
        `;
}

interface WarningSectionInput {
  title: string;
  warnings: string[];
}

function buildWarningListSection({ title, warnings }: WarningSectionInput): string {
  if (warnings.length === 0) return '';
  const items = warnings.map((w) => `<li style="margin-bottom: 6px;">${w}</li>`).join('');
  return `
          <h3 style="margin: 24px 0 12px 0; color: #d97706; font-size: 16px; font-weight: 600;">${title}</h3>
          <ul style="margin: 0; padding-left: 20px; color: #92400e; font-size: 13px;">${items}</ul>
        `;
}

interface DailySummaryEmailData {
  pacificDateStr: string;
  totalCalls: number;
  succeededCalls: number;
  failedCalls: number;
  kvPutCount: number;
  failedLogs: any[];
  flagWarnings: string[];
  crawlerWarnings: string[];
}

function getKvUsageColor(kvPutPercent: number): string {
  if (kvPutPercent >= 80) return '#dc2626';
  if (kvPutPercent >= 50) return '#d97706';
  return '#059669';
}

function buildDailySummaryHtml(data: DailySummaryEmailData): string {
  const kvPutPercent = Math.min(
    100,
    Math.round((data.kvPutCount / KV_FREE_TIER_DAILY_WRITE_LIMIT) * 100),
  );
  const kvUsageColor = getKvUsageColor(kvPutPercent);
  const failBg = data.failedCalls > 0 ? '#fef2f2' : '#f9fafb';
  const failBorder = data.failedCalls > 0 ? '#fee2e2' : '#f3f4f6';
  const failLabelColor = data.failedCalls > 0 ? '#991b1b' : '#9ca3af';
  const failNumColor = data.failedCalls > 0 ? '#dc2626' : '#9ca3af';

  return `
        <!DOCTYPE html>
        <html>
        <head>
          <meta charset="utf-8">
          <title>F1 Wiki Bot Daily Summary</title>
        </head>
        <body style="margin: 0; padding: 20px 0; background-color: #f6f8fa; font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif;">
          <table align="center" border="0" cellpadding="0" cellspacing="0" width="100%" style="max-width: 600px; margin: 0 auto; background-color: #ffffff; border-radius: 12px; overflow: hidden; box-shadow: 0 4px 12px rgba(0, 0, 0, 0.05); border: 1px solid #e1e4e8;">
            <tr>
              <td style="padding: 32px 24px; background: linear-gradient(135deg, #1f2937 0%, #111827 100%); text-align: center;">
                <h1 style="margin: 0; color: #ffffff; font-size: 22px; font-weight: 700; letter-spacing: -0.5px;">F1 Wiki Bot</h1>
                <p style="margin: 4px 0 0 0; color: #9ca3af; font-size: 14px;">Daily API Call Summary</p>
              </td>
            </tr>
            <tr>
              <td style="padding: 32px 24px;">
                <p style="margin: 0 0 20px 0; color: #4b5563; font-size: 14px; text-align: right;"><strong>Date:</strong> ${data.pacificDateStr} (Pacific Time)</p>
                <h2 style="margin: 0 0 16px 0; color: #1f2937; font-size: 18px; font-weight: 600; border-bottom: 1px solid #e5e7eb; padding-bottom: 8px;">Executive Summary</h2>
                <table border="0" cellpadding="0" cellspacing="0" width="100%" style="margin-bottom: 24px; width: 100%;">
                  <tr>
                    <td width="30%" style="padding: 16px; background-color: #f3f4f6; border-radius: 8px; text-align: center; border: 1px solid #e5e7eb;">
                      <div style="color: #4b5563; font-size: 11px; font-weight: 600; text-transform: uppercase; letter-spacing: 0.5px;">Attempted</div>
                      <div style="color: #1f2937; font-size: 28px; font-weight: 700; margin-top: 4px;">${data.totalCalls}</div>
                    </td>
                    <td width="5%"></td>
                    <td width="30%" style="padding: 16px; background-color: #ecfdf5; border-radius: 8px; text-align: center; border: 1px solid #d1fae5;">
                      <div style="color: #065f46; font-size: 11px; font-weight: 600; text-transform: uppercase; letter-spacing: 0.5px;">Succeeded</div>
                      <div style="color: #059669; font-size: 28px; font-weight: 700; margin-top: 4px;">${data.succeededCalls}</div>
                    </td>
                    <td width="5%"></td>
                    <td width="30%" style="padding: 16px; background-color: ${failBg}; border-radius: 8px; text-align: center; border: 1px solid ${failBorder};">
                      <div style="color: ${failLabelColor}; font-size: 11px; font-weight: 600; text-transform: uppercase; letter-spacing: 0.5px;">Failed</div>
                      <div style="color: ${failNumColor}; font-size: 28px; font-weight: 700; margin-top: 4px;">${data.failedCalls}</div>
                    </td>
                  </tr>
                </table>
                <h2 style="margin: 24px 0 12px 0; color: #1f2937; font-size: 18px; font-weight: 600; border-bottom: 1px solid #e5e7eb; padding-bottom: 8px;">KV Usage</h2>
                <table border="0" cellpadding="0" cellspacing="0" width="100%" style="margin-bottom: 24px; width: 100%;">
                  <tr>
                    <td style="padding: 16px; background-color: #f3f4f6; border-radius: 8px; text-align: center; border: 1px solid #e5e7eb;">
                      <div style="color: #4b5563; font-size: 11px; font-weight: 600; text-transform: uppercase; letter-spacing: 0.5px;">KV Writes Today</div>
                      <div style="color: ${kvUsageColor}; font-size: 28px; font-weight: 700; margin-top: 4px;">${data.kvPutCount}</div>
                      <div style="color: #6b7280; font-size: 12px; margin-top: 4px;">${kvPutPercent}% of ${KV_FREE_TIER_DAILY_WRITE_LIMIT} free-tier daily limit</div>
                    </td>
                  </tr>
                </table>
                ${buildFailedLogsSection(data.failedLogs)}
                ${buildWarningListSection({ title: 'Warnings (Unknown Test Driver Flags)', warnings: data.flagWarnings })}
                ${buildWarningListSection({ title: 'Warnings (F1.com Crawler Failures)', warnings: data.crawlerWarnings })}
              </td>
            </tr>
            <tr>
              <td style="padding: 24px; background-color: #f9fafb; border-top: 1px solid #e5e7eb; text-align: center;">
                <p style="margin: 0; color: #9ca3af; font-size: 11px;">This is an automated report generated by the F1 Fandom Cloudflare Worker.</p>
              </td>
            </tr>
          </table>
        </body>
        </html>
      `;
}

interface KvJsonArrayRequest {
  kv: any;
  key: string;
}

async function readJsonArrayFromKv({ kv, key }: KvJsonArrayRequest): Promise<any[]> {
  const raw = await kv.get(key);
  return raw ? JSON.parse(raw) : [];
}

interface ResendSummaryEmailRequest {
  resendApiKey: string;
  pacificDateStr: string;
  html: string;
}

async function sendResendSummaryEmail({
  resendApiKey,
  pacificDateStr,
  html,
}: ResendSummaryEmailRequest): Promise<Response> {
  return fetch('https://api.resend.com/emails', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${resendApiKey}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      from: 'F1 Wiki Bot <onboarding@resend.dev>',
      to: 'f1@christran.io',
      subject: `F1 Bot Daily API Summary - ${pacificDateStr}`,
      html,
    }),
  });
}

function canSendDailySummary(env: any): boolean {
  if (!env.F1_WIKI_STATE || !env.RESEND_API_KEY) return false;
  return getCurrentPacificHour() >= 6;
}

export async function checkAndSendDailySummary(env: any): Promise<void> {
  if (!canSendDailySummary(env)) return;
  const kv = env.F1_WIKI_STATE;
  const resendApiKey = env.RESEND_API_KEY;

  const pacificDateStr = getPacificDateString();
  const lastSentKey = 'last_summary_email_sent_date';
  if ((await kv.get(lastSentKey)) === pacificDateStr) return;

  console.log(`Sending daily API call summary for ${pacificDateStr} Pacific Time...`);
  const logsKey = 'proxy_daily_logs';
  const [logs, flagWarnings, crawlerWarnings, kvPutCount] = await Promise.all([
    readJsonArrayFromKv({ kv, key: logsKey }),
    readJsonArrayFromKv({ kv, key: 'missing_test_driver_flags' }),
    readJsonArrayFromKv({ kv, key: 'f1_crawler_failures' }),
    getDailyKvPutCount(kv, pacificDateStr),
  ]);

  const succeededCalls = logs.filter((l) => l.success).length;
  const html = buildDailySummaryHtml({
    pacificDateStr,
    totalCalls: logs.length,
    succeededCalls,
    failedCalls: logs.length - succeededCalls,
    kvPutCount,
    failedLogs: logs.filter((l) => !l.success),
    flagWarnings,
    crawlerWarnings,
  });

  const mailRes = await sendResendSummaryEmail({ resendApiKey, pacificDateStr, html });
  if (!mailRes.ok) {
    console.error(`Failed to send daily summary email: ${mailRes.status} ${await mailRes.text()}`);
    return;
  }

  console.log('Daily summary email sent successfully!');
  await trackedKvPut(kv, lastSentKey, pacificDateStr);
  await kv.delete(logsKey);
  await kv.delete('missing_test_driver_flags');
  await kv.delete('f1_crawler_failures');
  console.log('Cleared API call logs and warning keys in KV.');
}
