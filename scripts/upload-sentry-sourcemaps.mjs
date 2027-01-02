#!/usr/bin/env node
/**
 * Emits the Worker bundle + sourcemaps, injects Sentry Debug IDs, uploads
 * sourcemaps to Sentry, and deploys the injected bundle with `--no-bundle`
 * ONLY when SENTRY_AUTH_TOKEN is set.
 *
 * When SENTRY_AUTH_TOKEN is unset, this script logs a skip message and exits
 * 0 immediately without building, injecting, uploading, or deploying
 * (including when `--dry-run` is passed).
 *
 * Environment variables:
 *   SENTRY_AUTH_TOKEN  Required to run (exits 0 with a message if unset)
 *   SENTRY_ORG         Sentry org slug (default: "synverse")
 *   SENTRY_PROJECT     Sentry project slug (default: "f1-fandom")
 *   SENTRY_RELEASE     Optional explicit release identifier
 *
 * Flags:
 *   --dry-run          Emit bundle + Debug-ID-injected sourcemaps without uploading or deploying
 *   --skip-deploy      Inject Debug IDs and upload sourcemaps from an existing .wrangler/sentry-dist directory
 */
import { execFileSync, spawnSync } from 'node:child_process';
import { rmSync } from 'node:fs';
import path from 'node:path';

const DEFAULT_ORG = 'synverse';
const DEFAULT_PROJECT = 'f1-fandom';
const WRANGLER_CONFIG = 'wrangler.toml';
const OUT_DIR = path.resolve(process.cwd(), '.wrangler', 'sentry-dist');

function resolveGitSha() {
  try {
    return execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
  } catch {
    return '';
  }
}

const authToken = process.env.SENTRY_AUTH_TOKEN?.trim();
if (!authToken) {
  console.log('[sentry] SENTRY_AUTH_TOKEN is not set; skipping sourcemap upload.');
  process.exit(0);
}

const args = new Set(process.argv.slice(2));
const dryRun = args.has('--dry-run');
const skipDeploy = args.has('--skip-deploy');
const org = process.env.SENTRY_ORG?.trim() || DEFAULT_ORG;
const project = process.env.SENTRY_PROJECT?.trim() || DEFAULT_PROJECT;
const release =
  process.env.SENTRY_RELEASE?.trim() ||
  process.env.GITHUB_SHA?.trim() ||
  process.env.WORKERS_CI_COMMIT_SHA?.trim() ||
  resolveGitSha();

const isWin = process.platform === 'win32';
const binDir = path.resolve(process.cwd(), 'node_modules', '.bin');
const wranglerBin = path.join(binDir, isWin ? 'wrangler.cmd' : 'wrangler');
const sentryBin = path.join(binDir, isWin ? 'sentry.cmd' : 'sentry');

function run(cmd, cmdArgs, env = process.env) {
  const command = isWin && cmd.includes(' ') ? `"${cmd}"` : cmd;
  const result = spawnSync(command, cmdArgs, {
    stdio: 'inherit',
    env,
    shell: isWin,
  });
  if (result.error) {
    throw result.error;
  }
  if (result.status !== 0) {
    process.exit(result.status ?? 1);
  }
}

try {
  if (!skipDeploy) {
    run(wranglerBin, ['deploy', '--dry-run', `--outdir=${OUT_DIR}`]);
  }

  // Inject Debug IDs BEFORE uploading and deploying so runtime stack traces match uploaded sourcemaps.
  run(sentryBin, ['sourcemaps', 'inject', OUT_DIR], {
    ...process.env,
    SENTRY_AUTH_TOKEN: authToken,
    SENTRY_ORG: org,
    SENTRY_PROJECT: project,
  });

  if (dryRun) {
    console.log(
      `[sentry] Dry run complete; Debug-ID-injected sourcemaps emitted to ${OUT_DIR} (upload/deploy skipped).`,
    );
    process.exit(0);
  }

  const sentryArgs = ['sourcemaps', 'upload', OUT_DIR, '--no-rewrite'];
  if (release) {
    sentryArgs.push('--release', release);
  }

  run(sentryBin, sentryArgs, {
    ...process.env,
    SENTRY_AUTH_TOKEN: authToken,
    SENTRY_ORG: org,
    SENTRY_PROJECT: project,
  });

  if (!skipDeploy) {
    // Deploy the exact Debug-ID-injected Worker bundle.
    const deployArgs = [
      'deploy',
      path.join(OUT_DIR, 'index.js'),
      '--config',
      WRANGLER_CONFIG,
      '--no-bundle',
    ];
    if (release) {
      deployArgs.push('--var', `SENTRY_RELEASE:${release}`);
    }
    run(wranglerBin, deployArgs);
  }
} finally {
  if (!dryRun && !skipDeploy) {
    rmSync(OUT_DIR, { recursive: true, force: true });
  }
}
