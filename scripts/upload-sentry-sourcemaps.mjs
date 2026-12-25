#!/usr/bin/env node
/**
 * Builds/deploys the Worker with Wrangler and uploads sourcemaps to Sentry
 * ONLY when SENTRY_AUTH_TOKEN is set. Skips cleanly otherwise.
 *
 * Environment variables:
 *   SENTRY_AUTH_TOKEN  Required to upload sourcemaps (skips cleanly if unset)
 *   SENTRY_ORG         Sentry org slug (default: "synverse")
 *   SENTRY_PROJECT     Sentry project slug (default: "f1-fandom")
 *   SENTRY_RELEASE     Optional explicit release identifier
 *
 * Flags:
 *   --dry-run          Emit bundle + sourcemaps without deploying or uploading
 *   --skip-deploy      Upload sourcemaps from an existing .wrangler/sentry-dist directory
 */
import { spawnSync } from "node:child_process";
import { rmSync } from "node:fs";
import path from "node:path";

const DEFAULT_ORG = "synverse";
const DEFAULT_PROJECT = "f1-fandom";
const WRANGLER_CONFIG = "wrangler.toml";
const OUT_DIR = path.resolve(process.cwd(), ".wrangler", "sentry-dist");

const authToken = process.env.SENTRY_AUTH_TOKEN?.trim();
if (!authToken) {
  console.log("[sentry] SENTRY_AUTH_TOKEN is not set; skipping sourcemap upload.");
  process.exit(0);
}

const args = new Set(process.argv.slice(2));
const dryRun = args.has("--dry-run");
const skipDeploy = args.has("--skip-deploy");
const org = process.env.SENTRY_ORG?.trim() || DEFAULT_ORG;
const project = process.env.SENTRY_PROJECT?.trim() || DEFAULT_PROJECT;
const release = process.env.SENTRY_RELEASE?.trim();

const binDir = path.resolve(process.cwd(), "node_modules", ".bin");
const wranglerBin = path.join(binDir, "wrangler");
const sentryBin = path.join(binDir, "sentry");

function run(cmd, cmdArgs, env = process.env) {
  const result = spawnSync(cmd, cmdArgs, { stdio: "inherit", env });
  if (result.error) {
    throw result.error;
  }
  if (result.status !== 0) {
    process.exit(result.status ?? 1);
  }
}

try {
  if (!skipDeploy) {
    run(wranglerBin, ["deploy", "--dry-run", `--outdir=${OUT_DIR}`]);
  }

  // Inject Debug IDs BEFORE uploading and deploying so runtime stack traces match uploaded sourcemaps.
  run(sentryBin, ["sourcemaps", "inject", OUT_DIR], {
    ...process.env,
    SENTRY_AUTH_TOKEN: authToken,
    SENTRY_ORG: org,
    SENTRY_PROJECT: project,
  });

  if (dryRun) {
    console.log(`[sentry] Dry run complete; Debug-ID-injected sourcemaps emitted to ${OUT_DIR} (upload/deploy skipped).`);
    process.exit(0);
  }

  const sentryArgs = ["sourcemaps", "upload", OUT_DIR, "--no-rewrite"];
  if (release) {
    sentryArgs.push("--release", release);
  }

  run(sentryBin, sentryArgs, {
    ...process.env,
    SENTRY_AUTH_TOKEN: authToken,
    SENTRY_ORG: org,
    SENTRY_PROJECT: project,
  });

  if (!skipDeploy) {
    // Deploy the exact Debug-ID-injected Worker bundle.
    run(wranglerBin, ["deploy", path.join(OUT_DIR, "index.js"), "--config", WRANGLER_CONFIG, "--no-bundle"]);
  }
} finally {
  if (!dryRun && !skipDeploy) {
    rmSync(OUT_DIR, { recursive: true, force: true });
  }
}
