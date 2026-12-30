#!/usr/bin/env node
// Check whether a main-branch deployment candidate may still be built or published.
// Runs before `pnpm install` in lightweight workflow jobs, so it imports only Node built-ins.

import { execFile } from 'node:child_process';
import { appendFileSync, realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { evaluateDeployCurrent, validateSha } from './lib/deploy-current.mjs';

const execFileAsync = promisify(execFile);
const REPO_PATTERN = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const ENV_PATTERN = /^[A-Za-z0-9_.-]+$/;
const RETRYABLE = /HTTP 5\d\d|timed out|timeout|ECONNRESET|connection reset|stream error|\bEOF\b|broken pipe|TLS handshake/i;

const COMPARE_WITH_FILES_JQ = 'if type == "object" then {status, ahead_by, behind_by, files: (if (.files | type) == "array" then [.files[] | if type == "object" then {filename, status, previous_filename} else . end] else .files end)} else . end';
const COMPARE_STATUS_ONLY_JQ = 'if type == "object" then {status, ahead_by, behind_by} else . end';

function parseBoolEnv(name, raw) {
  if (raw === undefined || raw === '' || raw === 'false') return false;
  if (raw === 'true') return true;
  throw new Error(`Invalid ${name} value: ${JSON.stringify(raw)}`);
}

function parseArgs(argv, env) {
  const options = {
    strict: parseBoolEnv('DEPLOY_STRICT', env.DEPLOY_STRICT),
    checkLive: false,
    repo: env.GITHUB_REPOSITORY ?? '',
    candidate: env.GITHUB_SHA ?? '',
    mainOverride: null,
    liveOverride: undefined,
    environment: 'github-pages',
    writeOutput: Boolean(env.GITHUB_OUTPUT),
    json: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--strict') {
      options.strict = true;
    } else if (arg === '--check-live') {
      options.checkLive = true;
    } else if (arg === '--no-output') {
      options.writeOutput = false;
    } else if (arg === '--json') {
      options.json = true;
    } else if (arg === '--repo' && i + 1 < argv.length) {
      options.repo = argv[++i];
    } else if (arg === '--candidate' && i + 1 < argv.length) {
      options.candidate = argv[++i];
    } else if (arg === '--main' && i + 1 < argv.length) {
      options.mainOverride = argv[++i];
    } else if (arg === '--live' && i + 1 < argv.length) {
      options.liveOverride = argv[++i];
      options.checkLive = true;
    } else if (arg === '--environment' && i + 1 < argv.length) {
      options.environment = argv[++i];
    } else {
      throw new Error(`Unknown or incomplete option: ${arg}`);
    }
  }
  if (!REPO_PATTERN.test(options.repo)) {
    throw new Error(`Invalid repository: ${JSON.stringify(options.repo)}`);
  }
  if (!ENV_PATTERN.test(options.environment)) {
    throw new Error(`Invalid deployment environment: ${JSON.stringify(options.environment)}`);
  }
  options.candidate = validateSha(options.candidate, 'candidate');
  if (options.mainOverride !== null) {
    options.mainOverride = validateSha(options.mainOverride, 'main');
  }
  if (options.liveOverride !== undefined && options.liveOverride !== 'none') {
    options.liveOverride = validateSha(options.liveOverride, 'deployed');
  }
  return options;
}

async function ghApiJson(path, jq) {
  const args = ['api', path];
  if (jq) args.push('--jq', jq);
  for (let attempt = 1; ; attempt += 1) {
    try {
      const { stdout } = await execFileAsync('gh', args, { maxBuffer: 64 * 1024 * 1024 });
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
  const options = parseArgs(argv, env);
  const decision = await evaluateDeployCurrent({
    candidate: options.candidate,
    strict: options.strict,
    checkLive: options.checkLive,
    getMainSha: async () => {
      if (options.mainOverride !== null) return options.mainOverride;
      const ref = await ghApiJson(`repos/${options.repo}/git/ref/heads/main`);
      return ref?.object?.sha;
    },
    compare: (base, head, { requireFiles }) => ghApiJson(
      `repos/${options.repo}/compare/${base}...${head}?per_page=1`,
      requireFiles ? COMPARE_WITH_FILES_JQ : COMPARE_STATUS_ONLY_JQ,
    ),
    getDeployments: async () => {
      if (options.liveOverride === 'none') return [];
      if (options.liveOverride !== undefined) return [{ sha: options.liveOverride }];
      // The newest deployment record for `github-pages` is used regardless of status:
      // `deploy` only starts after `deploy-workers` has already updated every Worker host,
      // and a `failure` status can also follow a successful Pages deploy whose post-deploy
      // smoke check failed. Requiring candidate >= newest deployment prevents rollbacks
      // while still allowing retries of that commit (identical) or newer commits (ahead).
      return ghApiJson(
        `repos/${options.repo}/deployments?environment=${encodeURIComponent(options.environment)}&per_page=1`,
      );
    },
  });

  if (decision.current && options.writeOutput && env.GITHUB_OUTPUT) {
    appendFileSync(env.GITHUB_OUTPUT, 'current=true\n', 'utf8');
  }
  if (options.json) {
    console.log(JSON.stringify({ candidate: options.candidate, ...decision }));
  } else if (decision.current) {
    console.log(`Deployment candidate ${options.candidate.slice(0, 9)} is current: ${decision.reason}`);
  } else {
    console.log(`::notice::Skipping deployment of ${options.candidate.slice(0, 9)}: ${decision.reason}`);
  }
  return decision;
}

if (process.argv[1] && realpathSync(fileURLToPath(import.meta.url)) === realpathSync(process.argv[1])) {
  runCli().catch((error) => {
    console.error(`::error::${error.message}`);
    process.exitCode = 1;
  });
}
