import { PracticeSessionData } from './f1-api';
import { bufferKvWarning } from './kv-ops';

const SESSION_ARTICLE_KEYWORDS: Record<string, string[]> = {
  FP1: [
    'fp1',
    'free-practice-1',
    'first-practice',
    'practice-1',
    'practice-one',
    'free-practice-one',
  ],
  FP2: [
    'fp2',
    'free-practice-2',
    'second-practice',
    'practice-2',
    'practice-two',
    'free-practice-two',
  ],
  FP3: [
    'fp3',
    'free-practice-3',
    'third-practice',
    'practice-3',
    'practice-three',
    'free-practice-three',
  ],
  'Sprint Qualifying': [
    'sprint-qualifying',
    'sprint-shootout',
    'sprint-quali',
    'sprint-qualifying-1',
    'sq1',
  ],
};

export async function appendKvWarning(kv: any, key: string, message: string): Promise<void> {
  if (!kv) return;
  bufferKvWarning(key, message);
}

export async function logCrawlerFailure(kv: any, message: string): Promise<void> {
  await appendKvWarning(kv, 'f1_crawler_failures', message);
}

function formatPracticeSessionContext(
  label: string,
  results: Record<string, PracticeSessionData> | null,
): string {
  if (!results || Object.keys(results).length === 0) return '';
  let section = `### ${label} Results:\n`;
  const sorted = Object.values(results).sort(
    (a, b) => parseInt(a.position, 10) - parseInt(b.position, 10),
  );
  for (const r of sorted) {
    section += `Pos ${r.position}: No. ${r.number} ${r.driverName} (${r.teamName}) - Time: ${r.time}\n`;
  }
  return section + '\n';
}

function formatEntryListContext(drivers: any[]): string {
  if (!drivers || drivers.length === 0) return '';
  const lines = drivers.map(
    (d) => `- No. ${d.permanentNumber || 'TBA'}: ${d.givenName} ${d.familyName} (${d.nationality})`,
  );
  return `### Entry List (Drivers and Teams):\n${lines.join('\n')}\n\n`;
}

function formatStandingsContext(driverStandings?: any[]): string {
  if (!driverStandings || driverStandings.length === 0) return '';
  const lines = driverStandings
    .slice(0, 10)
    .map((s, idx) => `${idx + 1}. ${s.Driver.givenName} ${s.Driver.familyName}: ${s.points} pts`);
  return `### Driver Championship Standings (Pre-Race):\n${lines.join('\n')}\n\n`;
}

function formatQualifyingContext(qualiResults: any[]): string {
  if (!qualiResults || qualiResults.length === 0) return '';
  const lines = qualiResults.map((q, idx) => {
    const time = q.Q3 || q.Q2 || q.Q1 || 'No Time';
    return `Pos ${idx + 1}: No. ${q.number} ${q.driver.givenName} ${q.driver.familyName} (${q.constructor.name}) - Time: ${time}`;
  });
  return `### Qualifying Results:\n${lines.join('\n')}\n\n`;
}

function formatSprintQualiRow(q: any, idx: number): string {
  const parts = [
    q.Q1 ? `SQ1: ${q.Q1}` : '',
    q.Q2 ? `SQ2: ${q.Q2}` : '',
    q.Q3 ? `SQ3: ${q.Q3}` : '',
  ].filter(Boolean);
  const best = q.Q3 || q.Q2 || q.Q1 || 'No Time';
  const detail = parts.length > 0 ? ` (${parts.join(', ')})` : '';
  return `Pos ${idx + 1}: No. ${q.number} ${q.driver.givenName} ${q.driver.familyName} (${q.constructor.name}) - Best: ${best}${detail}`;
}

function formatSprintQualiContext(sprintQualiResults?: any[]): string {
  if (!sprintQualiResults || sprintQualiResults.length === 0) return '';
  const lines = sprintQualiResults.map(formatSprintQualiRow);
  return `### Sprint Qualifying Results:\n${lines.join('\n')}\n\n`;
}

function formatSprintContext(sprintResults: any[]): string {
  if (!sprintResults || sprintResults.length === 0) return '';
  const lines = sprintResults.map(
    (r, idx) =>
      `Pos ${idx + 1}: No. ${r.number} ${r.driver.givenName} ${r.driver.familyName} (${r.constructor.name}) - Points: ${r.points}`,
  );
  return `### Sprint Race Results:\n${lines.join('\n')}\n\n`;
}

function formatRaceContext(raceResults: any[]): string {
  if (!raceResults || raceResults.length === 0) return '';
  const lines = raceResults.map((r, idx) => {
    const timeStr = r.Time ? r.Time.time : r.status;
    return `Pos ${idx + 1}: No. ${r.number} ${r.driver.givenName} ${r.driver.familyName} (${r.constructor.name}) - Time/Status: ${timeStr}, Points: ${r.points}`;
  });
  const fl = raceResults.find((r) => r.FastestLap?.rank === '1');
  if (fl?.FastestLap) {
    lines.push(
      `Fastest Lap: No. ${fl.number} ${fl.driver.givenName} ${fl.driver.familyName} - Time: ${fl.FastestLap.Time.time} on lap ${fl.FastestLap.lap}`,
    );
  }
  return `### Main Race Results:\n${lines.join('\n')}\n\n`;
}

function formatAllPracticeContexts(practiceResults?: {
  fp1?: Record<string, PracticeSessionData> | null;
  fp2?: Record<string, PracticeSessionData> | null;
  fp3?: Record<string, PracticeSessionData> | null;
}): string {
  if (!practiceResults) return '';
  return (
    formatPracticeSessionContext('FP1', practiceResults.fp1 ?? null) +
    formatPracticeSessionContext('FP2', practiceResults.fp2 ?? null) +
    formatPracticeSessionContext('FP3', practiceResults.fp3 ?? null)
  );
}

export interface PromptContextInput {
  race: any;
  drivers: any[];
  standings: {
    driverStandings?: any[];
    constructorStandings?: any[];
  };
  qualiResults: any[];
  sprintResults: any[];
  raceResults: any[];
  practiceResults?: {
    fp1?: Record<string, PracticeSessionData> | null;
    fp2?: Record<string, PracticeSessionData> | null;
    fp3?: Record<string, PracticeSessionData> | null;
  };
  sprintQualiResults?: any[];
}

export function generatePromptContext(input: PromptContextInput): string {
  const {
    race,
    drivers,
    standings,
    qualiResults,
    sprintResults,
    raceResults,
    practiceResults,
    sprintQualiResults,
  } = input;
  const header =
    `Race: ${race.season} Round ${race.round} - ${race.raceName}\n` +
    `Circuit: ${race.Circuit.circuitName} in ${race.Circuit.Location.locality}, ${race.Circuit.Location.country}\n\n`;

  return (
    header +
    formatEntryListContext(drivers) +
    formatAllPracticeContexts(practiceResults) +
    formatStandingsContext(standings.driverStandings) +
    formatQualifyingContext(qualiResults) +
    formatSprintQualiContext(sprintQualiResults) +
    formatSprintContext(sprintResults) +
    formatRaceContext(raceResults)
  );
}

const QUALI_SEGMENTS = new Set(['q1', 'q2', 'q3']);

function isQualiSection(nameLower: string): boolean {
  return QUALI_SEGMENTS.has(nameLower) || nameLower.includes('qualifying');
}

function formatSectionTemplateInstructions(sectionName: string): Record<string, string> {
  return {
    background: `
The "Background" section should describe:
- The context of the race in the season (e.g. which round of the championship it is, who is leading the championship).
- Any driver lineup changes or entry list updates based on the entries.
- Focus on the pre-race championship narrative and context.`,
    practice: `
The "${sectionName}" section should summarize this free practice session:
- Mention the fastest times and top performers.
- Highlight any incidents, spins, mechanical issues, or driver feedback reported in the official session context.
- Note any notable team or tyre performance trends visible from the results.
- Describe any test driver appearances if relevant.`,
    sprintQualiSegment: `
The "${sectionName}" section should summarize the events and eliminations in this segment of sprint qualifying:
- Mention the top times and drivers.
- List which drivers were eliminated in this session and the gap or circumstances, if visible.
- Highlight the battle at the cutoff zone.`,
    sprintQualiFull: `
The "Sprint Qualifying" section should summarize the full sprint qualifying session (SQ1, SQ2, and SQ3):
- Mention the sprint pole position sitter and their fastest time.
- Summarize eliminations and key battles in each segment (SQ1, SQ2, SQ3) based on the provided results.
- Highlight notable gaps, incidents, or circumstances visible from the classification data.`,
    quali: `
The "${sectionName}" section should summarize the events and eliminations in this segment of qualifying:
- Mention the top times and drivers.
- List which drivers were eliminated in this session and the gap or circumstances, if visible.
- Highlight the battle at the cutoff zone.`,
    sprint: `
The "Sprint Report" section should summarize the Sprint race:
- The starting lineup / pole.
- The key position changes, the winner, and podium finishers (top 3) or points scorers (top 8).
- Any retirements or significant incidents.`,
    race: `
The "Race Report" section should summarize the main Grand Prix race:
- Mention the winner, second, and third place finishers.
- Describe the key battles, position changes, or strategy highlights (if implied by grid vs finish).
- Detail who set the fastest lap.
- List any retirements and the reason/status if provided in the results.`,
  };
}

const SECTION_KEY_BY_NAME: Record<string, string> = {
  background: 'background',
  fp1: 'practice',
  fp2: 'practice',
  fp3: 'practice',
  sq1: 'sprintQualiSegment',
  sq2: 'sprintQualiSegment',
  sq3: 'sprintQualiSegment',
  'sprint report': 'sprint',
  sprint: 'sprint',
  'race report': 'race',
  race: 'race',
};

function classifySectionKey(nameLower: string): string | null {
  const exact = SECTION_KEY_BY_NAME[nameLower];
  if (exact) return exact;
  if (nameLower.includes('sprint qualifying')) return 'sprintQualiFull';
  if (isQualiSection(nameLower)) return 'quali';
  return null;
}

function resolveSectionInstructions(sectionName: string): string {
  const key = classifySectionKey(sectionName.toLowerCase());
  if (!key) return '';
  return formatSectionTemplateInstructions(sectionName)[key] ?? '';
}

export function getPromptForSection(sectionName: string, context: string): string {
  const baseInstructions = `You are a professional F1 sports journalist writing content for the F1 Fandom Wiki.
Based on the provided race weekend data context, write a factual, neutral, and detailed section titled "${sectionName}" for the Grand Prix article.
Follow these rules strictly:
- Do NOT output any headings, titles, intro text, or markdown decorators like "Here is the section:". Output ONLY the wikitext content of the section.
- Use standard Wikipedia/Wikitext formatting:
  - Link driver names on their first occurrence using double square brackets, e.g., [[Max Verstappen]] or [[Carlos Sainz, Jr.]] (make sure to use correct wiki names).
  - Use wikitext flags and templates where appropriate.
  - Link constructor names, e.g., [[McLaren]], [[Scuderia Ferrari|Ferrari]], [[Red Bull Racing|Red Bull]], etc.
  - Do NOT invent or hallucinate any details. Rely ONLY on the provided session results and facts.
- Keep the tone encyclopedic, concise, and professional. Write 1 to 3 paragraphs depending on the detail needed.`;

  return `${baseInstructions}\n${resolveSectionInstructions(sectionName)}\n\n### Race Weekend Data Context:\n${context}`;
}

function extractArticleLinks(html: string): string[] {
  const links: string[] = [];
  const linkRegex = /href="(\/en\/latest\/article\/[^"]+)"/gi;
  let match;
  while ((match = linkRegex.exec(html)) !== null) {
    const path = match[1];
    if (!links.includes(path)) {
      links.push(path);
    }
  }
  return links;
}

function scoreArticleRelevance(slug: string, sessionName: string): number {
  const keywords = SESSION_ARTICLE_KEYWORDS[sessionName] || [];
  const slugLower = slug.toLowerCase();
  let score = 0;
  for (const kw of keywords) {
    if (slugLower.includes(kw)) score += 2;
  }
  if (slugLower.includes('lap-by-lap') || slugLower.includes('report')) score += 1;
  return score;
}

export function stripHtmlTags(input: string): string {
  let prev: string;
  let result = input;
  do {
    prev = result;
    result = result.replace(/<[^>]*>/g, '');
  } while (result !== prev);
  return result.replace(/</g, '').replace(/>/g, '');
}

function collectMatchingParagraphs(html: string, pattern: RegExp): string[] {
  const paragraphs: string[] = [];
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(html)) !== null) {
    const text = stripHtmlTags(match[1]).replace(/\s+/g, ' ').trim();
    if (text.length > 20) paragraphs.push(text);
  }
  return paragraphs;
}

function extractArticleText(html: string): string {
  const f1Paragraphs = collectMatchingParagraphs(
    html,
    /<p[^>]*class="[^"]*f1-paragraph[^"]*"[^>]*>([\s\S]*?)<\/p>/gi,
  );
  if (f1Paragraphs.length > 0) return f1Paragraphs.join('\n\n');

  const articleMatch = html.match(/<article[^>]*>([\s\S]*?)<\/article>/i);
  if (!articleMatch) return '';
  return collectMatchingParagraphs(articleMatch[1], /<p[^>]*>([\s\S]*?)<\/p>/gi).join('\n\n');
}

const F1COM_HEADERS = {
  'User-Agent':
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
  Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
};

async function fetchHtmlOrThrow(url: string, label: string): Promise<string> {
  const res = await fetch(url, { headers: F1COM_HEADERS });
  if (!res.ok) {
    throw new Error(`Failed to fetch ${label} (${url}): HTTP ${res.status}`);
  }
  return res.text();
}

function pickBestArticleLink(raceHtml: string, racingKey: string, sessionName: string): string {
  const articleLinks = extractArticleLinks(raceHtml);
  if (articleLinks.length === 0) {
    throw new Error(`No article links found on F1.com race page for ${racingKey}`);
  }
  const ranked = articleLinks
    .map((link) => ({ link, score: scoreArticleRelevance(link, sessionName) }))
    .filter((item) => item.score > 0)
    .sort((a, b) => b.score - a.score);
  if (ranked.length === 0) {
    throw new Error(
      `No relevant ${sessionName} article found on F1.com race page for ${racingKey}`,
    );
  }
  return ranked[0].link;
}

export async function fetchF1comSessionArticle(
  year: number,
  racingKey: string,
  sessionName: string,
): Promise<string> {
  const racePageUrl = `https://www.formula1.com/en/racing/${year}/${racingKey}`;
  const raceHtml = await fetchHtmlOrThrow(racePageUrl, 'F1.com race page');
  const bestLink = pickBestArticleLink(raceHtml, racingKey, sessionName);
  const articleUrl = `https://www.formula1.com${bestLink}`;
  const articleHtml = await fetchHtmlOrThrow(articleUrl, 'F1.com article');
  const text = extractArticleText(articleHtml);
  if (!text) {
    throw new Error(`No article text extracted from ${articleUrl}`);
  }
  return text;
}

function getFirstCandidateText(data: any): string | undefined {
  if (!Array.isArray(data?.candidates)) return undefined;
  const firstCandidate = data.candidates[0];
  if (!Array.isArray(firstCandidate?.content?.parts)) return undefined;
  return firstCandidate.content.parts[0]?.text;
}

function extractGeminiText(data: any): string {
  const text = getFirstCandidateText(data);
  if (!text) throw new Error('Empty response from Gemini API');
  return String(text).trim();
}

async function callGemini(apiKey: string, prompt: string): Promise<string> {
  const url = `https://generativelanguage.googleapis.com/v1beta/models/gemini-flash-latest:generateContent?key=${apiKey}`;
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ contents: [{ parts: [{ text: prompt }] }] }),
  });
  if (!res.ok) {
    throw new Error(`Gemini API error: ${res.status} ${await res.text()}`);
  }
  return extractGeminiText(await res.json());
}

async function callOpenAI(apiKey: string, prompt: string): Promise<string> {
  const res = await fetch('https://api.openai.com/v1/chat/completions', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${apiKey}`,
    },
    body: JSON.stringify({
      model: 'gpt-4o-mini',
      messages: [{ role: 'user', content: prompt }],
      temperature: 0.2,
    }),
  });
  if (!res.ok) {
    throw new Error(`OpenAI API error: ${res.status} ${await res.text()}`);
  }
  const data = (await res.json()) as any;
  const text = data.choices?.[0]?.message?.content;
  if (!text) throw new Error('Empty response from OpenAI API');
  return text.trim();
}

async function callWorkersAI(aiBinding: any, prompt: string): Promise<string> {
  if (!aiBinding) throw new Error('Cloudflare AI binding not available');
  const response = (await aiBinding.run('@cf/meta/llama-3-8b-instruct', {
    messages: [{ role: 'user', content: prompt }],
  })) as any;
  const text = response.response;
  if (!text) throw new Error('Empty response from Workers AI');
  return text.trim();
}

const ALL_LLM_PROVIDERS = ['gemini', 'openai', 'workers-ai'] as const;

function getProviderOrder(env: any): string[] {
  const primary =
    env.LLM_PROVIDER ||
    (env.GEMINI_API_KEY ? 'gemini' : env.OPENAI_API_KEY ? 'openai' : 'workers-ai');
  return [primary, ...ALL_LLM_PROVIDERS.filter((p) => p !== primary)];
}

const LLM_PROVIDER_HANDLERS: Record<string, (env: any, prompt: string) => Promise<string>> = {
  gemini: (env, prompt) => {
    if (!env.GEMINI_API_KEY) throw new Error('GEMINI_API_KEY not set');
    return callGemini(env.GEMINI_API_KEY, prompt);
  },
  openai: (env, prompt) => {
    if (!env.OPENAI_API_KEY) throw new Error('OPENAI_API_KEY not set');
    return callOpenAI(env.OPENAI_API_KEY, prompt);
  },
  'workers-ai': (env, prompt) => {
    if (!env.AI) throw new Error('Workers AI binding not set');
    return callWorkersAI(env.AI, prompt);
  },
};

async function invokeLlmProvider(
  provider: string,
  env: any,
  prompt: string,
): Promise<string | null> {
  const handler = LLM_PROVIDER_HANDLERS[provider];
  return handler ? handler(env, prompt) : null;
}

function hasArticleCrawlOptions(options?: {
  year?: number;
  racingKey?: string;
  sessionName?: string;
}): options is { year: number; racingKey: string; sessionName: string } {
  return Boolean(options?.year && options?.racingKey && options?.sessionName);
}

async function appendCrawledArticleContext(
  env: any,
  baseContext: string,
  options?: { year?: number; racingKey?: string; sessionName?: string },
): Promise<string> {
  if (!hasArticleCrawlOptions(options)) {
    return baseContext;
  }
  try {
    const articleText = await fetchF1comSessionArticle(
      options.year,
      options.racingKey,
      options.sessionName,
    );
    return `${baseContext}\n### Official F1.com ${options.sessionName} Article:\n${articleText}\n`;
  } catch (e: any) {
    const warning = `Failed to crawl F1.com ${options.sessionName} article for ${options.racingKey} (${options.year}): ${e.message}`;
    console.warn(warning);
    await logCrawlerFailure(env.F1_WIKI_STATE, warning);
    return baseContext;
  }
}

export async function generateReportForSection(
  env: any,
  sectionName: string,
  promptContext: string,
  options?: {
    year?: number;
    racingKey?: string;
    sessionName?: string;
  },
): Promise<string> {
  const enrichedContext = await appendCrawledArticleContext(env, promptContext, options);
  const prompt = getPromptForSection(sectionName, enrichedContext);

  let lastError: Error | null = null;
  for (const provider of getProviderOrder(env)) {
    try {
      console.log(`Attempting to generate report for ${sectionName} using provider: ${provider}`);
      const output = await invokeLlmProvider(provider, env, prompt);
      if (output !== null) return output;
    } catch (e: any) {
      console.error(`Provider ${provider} failed: ${e.message}`);
      lastError = e;
    }
  }

  throw new Error(
    `All LLM providers failed. Last error: ${lastError ? lastError.message : 'Unknown'}`,
  );
}
