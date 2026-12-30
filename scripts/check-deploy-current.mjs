#!/usr/bin/env node
// Check whether a main-branch deployment candidate may still be built or published.
// Runs before `pnpm install` in lightweight workflow jobs, so it imports only Node built-ins.

import { execFile } from 'node:child_process';
import { appendFileSync, realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { DEPLOYMENT_ENVIRONMENTS, evaluateDeployCurrent, validateSha } from './lib/deploy-current.mjs';

const execFileAsync = promisify(execFile);
const REPO_PATTERN = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const RETRYABLE = /HTTP 5\d\d|timed out|timeout|ECONNRESET|connection reset|stream error|\bEOF\b|broken pipe|TLS handshake/i;

function parseBoolEnv(name, raw) {
  if (raw === undefined || raw === '' || raw === 'false') return false;
  if (raw === 'true') return true;
  throw new Error(`Invalid ${name} value: ${JSON.stringify(raw)}`);
}

function parseConfig(argv, env) {
  let checkLive = false;
  for (const arg of argv) {
    if (arg === '--check-live') {
      checkLive = true;
    } else {
      throw new Error(`Unknown option: ${arg}`);
    }
  }
  const repo = env.GITHUB_REPOSITORY ?? '';
  if (!REPO_PATTERN.test(repo)) {
    throw new Error(`Invalid repository: ${JSON.stringify(repo)}`);
  }
  return {
    repo,
    candidate: validateSha(env.GITHUB_SHA, 'candidate'),
    strict: parseBoolEnv('DEPLOY_STRICT', env.DEPLOY_STRICT),
    checkLive,
    outputPath: env.GITHUB_OUTPUT ?? '',
  };
}

async function ghApiJson(path) {
  for (let attempt = 1; ; attempt += 1) {
    try {
      const { stdout } = await execFileAsync('gh', ['api', path], { maxBuffer: 128 * 1024 * 1024 });
      try {
        return JSON.parse(stdout);
      } catch (error) {
        throw new Error(`Malformed JSON from gh api ${path}: ${error.message}`);
      }
    } catch (error) {
      if (attempt >= 3 || !RETRYABLE.test(error.stderr ?? '')) {
        const detail = (error.stderr || error.message || String(error)).trim().split('\n')[0];
        throw new Error(`GitHub API request failed (${path}): ${detail}`);
      }
      await new Promise((resolve) => setTimeout(resolve, 1500 * attempt));
    }
  }
}

async function runCli(argv = process.argv.slice(2), env = process.env) {
  const { repo, candidate, strict, checkLive, outputPath } = parseConfig(argv, env);
  const decision = await evaluateDeployCurrent({
    candidate,
    strict,
    checkLive,
    environments: DEPLOYMENT_ENVIRONMENTS,
    getMainSha: async () => {
      const ref = await ghApiJson(`repos/${repo}/git/ref/heads/main`);
      return ref?.object?.sha;
    },
    compare: (base, head) => ghApiJson(`repos/${repo}/compare/${base}...${head}?per_page=1`),
    getDeployments: (environment) => ghApiJson(
      `repos/${repo}/deployments?environment=${encodeURIComponent(environment)}&ref=main&per_page=1`,
    ),
  });

  if (decision.current && outputPath) {
    appendFileSync(outputPath, 'current=true\n', 'utf8');
  }
  if (decision.current) {
    console.log(`Deployment candidate ${candidate.slice(0, 9)} is current: ${decision.reason}`);
  } else {
    console.log(`::notice::Skipping deployment of ${candidate.slice(0, 9)}: ${decision.reason}`);
  }
}

if (process.argv[1] && realpathSync(fileURLToPath(import.meta.url)) === realpathSync(process.argv[1])) {
  runCli().catch((error) => {
    console.error(`::error::${error.message}`);
    process.exitCode = 1;
  });
}
