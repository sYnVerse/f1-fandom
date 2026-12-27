/**
 * Runs every unit test script in scripts/verify-*.ts in an isolated process
 * and prints a summary. Fails if any script fails or if a verify-*.ts file
 * exists on disk without being registered in this runner.
 */
import { spawnSync } from 'node:child_process';
import { readdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';

const require = createRequire(import.meta.url);
const tsxCli = require.resolve('tsx/cli');
const scriptsDir = path.resolve(process.cwd(), 'scripts');

const UNIT_TEST_SCRIPTS: readonly string[] = [
  'verify-sync-kv.ts',
  'verify-career-standings-owner.ts',
  'verify-career-stint.ts',
  'verify-wikitext-parse.ts',
  'verify-infobox-update.ts',
  'verify-career-placeholder.ts',
  'verify-legacy-kv.ts',
  'verify-stats-sync.ts',
  'verify-jolpica-cache.ts',
  'verify-practice-sessions.ts',
  'verify-llm-reporter.ts',
  'verify-kv-ops.ts',
  'verify-wiki-edit-retry.ts',
  'verify-entry-list-sync.ts',
  'verify-fia-pdf-parser.ts',
  'verify-openf1-sync.ts',
  'verify-latest-data.ts',
  'verify-wiki-domain-allowlist.ts',
  'verify-security-hardening.ts',
  'verify-statsf1.ts',
  'verify-publish-guard.ts',
  'verify-http-router.ts',
  'verify-sentry.ts',
];

// Guard against accidentally leaving new verify-*.ts scripts unwired
const onDisk = readdirSync(scriptsDir)
  .filter((f) => /^verify-.*\.ts$/.test(f))
  .sort();
const registered = new Set(UNIT_TEST_SCRIPTS);
const unregistered = onDisk.filter((f) => !registered.has(f));
if (unregistered.length > 0) {
  console.error(
    `ERROR: Unregistered verification script(s) in scripts/: ${unregistered.join(', ')}\n` +
      `Add them to UNIT_TEST_SCRIPTS in scripts/run-unit-tests.ts.`,
  );
  process.exit(1);
}

interface Result {
  script: string;
  ok: boolean;
  ms: number;
  exitCode: number | null;
}

const results: Result[] = [];
const suiteStart = Date.now();

for (const script of UNIT_TEST_SCRIPTS) {
  const fullPath = path.join(scriptsDir, script);
  console.log(`\n=== Running ${script} ===`);
  const t0 = Date.now();
  const proc = spawnSync(process.execPath, [tsxCli, fullPath], {
    stdio: 'inherit',
    env: process.env,
  });
  const ms = Date.now() - t0;
  const ok = proc.status === 0;
  results.push({ script, ok, ms, exitCode: proc.status });
}

const totalMs = Date.now() - suiteStart;
const failed = results.filter((r) => !r.ok);

console.log('\n=== Unit Test Summary ===');
for (const r of results) {
  const status = r.ok ? 'PASS' : `FAIL (exit ${r.exitCode ?? 'signal'})`;
  console.log(`  [${status}] ${r.script} (${r.ms}ms)`);
}
console.log(
  `\n${results.length - failed.length}/${results.length} suites passed in ${(totalMs / 1000).toFixed(2)}s`,
);

if (failed.length > 0) {
  console.error(`Failed suites: ${failed.map((f) => f.script).join(', ')}`);
  process.exit(1);
}
