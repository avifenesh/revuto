#!/usr/bin/env node
/**
 * revuto CLI. Commands:
 *   revuto daemon                 start the scheduler (review/learn/decay per repo)
 *   revuto add <owner/repo>       register a repo (minimal; `init` adds onboarding)
 *   revuto list                   list registered reviewers
 *   revuto review <owner/repo> <pr> [--force] [--final]   review one PR now
 *   revuto learn <owner/repo>     run one learn pass now
 *   revuto decay <owner/repo>     run decay now
 *   revuto approve <owner/repo> <skill-slug>   activate a draft skill
 */
import cron from 'node-cron';
import { closeSync, fchmodSync, mkdirSync, openSync, readFileSync, writeFileSync, writeSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { homedir } from 'node:os';
import { resolve, dirname, join } from 'node:path';
import { loadConfig, defaultVaultPath, type ReviewerConfig } from '../../agents/common/src/config.js';
import { engineRoot } from '../../agents/common/src/engine-root.js';
import { githubAuthForRepo } from '../../agents/common/src/github-auth.js';
import { openStore } from '../../agents/common/src/store/open.js';
import {
  isRepositorySlug,
  listReviewers,
  readReviewer,
  writeReviewer,
  removeReviewer,
  setPaused,
  setSchedule,
} from './reviewers.js';
import { reviewOnePr, reviewRepo, learnRepo, decayRepo } from './jobs.js';
import { startDaemon } from './scheduler.js';
import { startWebhookServer } from './github-webhook.js';
import { runQueuedForRepo } from './repo-queue.js';
import { reapReviewWorktrees } from '../../agents/common/src/review-worktree.js';
import { runInit } from './init.js';
import { brokenChains, doctorOk, modelStatus, runDoctor } from './doctor.js';
import { isJob } from './types.js';
import { applyModelOverrides, extractModelOverrideArgs, modelOverrideUsage } from './model-overrides.js';
import { reconcileStaleReviewChecks } from './check-reconciliation.js';
import { REVIEW_EXIT, reviewExitCode } from './review-check.js';
import type { SurrealStore } from '../../agents/common/src/store/surreal-store.js';

function usage(): void {
  console.log(`revuto <command>

  init-config [--local]           write a starter revuto.config.json into the vault (~/revuto or $REVUTO_VAULT); --local writes it to the current dir
  daemon                          start the scheduler and configured GitHub App webhook
  doctor                          ping model endpoints + store backend + GitHub token
  init <owner/repo> [maxPRs]      clone + onboard + backfill PRs + write textbook + register
  add <owner/repo>                register a repo (no onboarding)
  remove <owner/repo> [--purge]   unregister a repo (--purge also deletes skills + sqlite memory)
  pause <owner/repo>              stop scheduling this repo (until resume)
  resume <owner/repo>             re-enable scheduling
  cron <owner/repo> <job> <expr>  set a per-repo cron for review|learn|decay ("clear" to reset to default)
  trigger <owner/repo> [job]      run review|learn|decay now (default: review)
  list                            list registered reviewers
  review <owner/repo> <pr> [--force] [--final]
                                  review one specific PR now; --final allows one review
                                  of the current head after review.maxRounds is used up
                                  (once per head SHA; below the cap it is a normal round)
                                  exit: 0 passed, 2 blocking concerns, 3 refused or not run
                                  (round cap, final already used, daily limit, draft,
                                  head already reviewed), 1 review failed or error
  learn <owner/repo>              run one learn pass now
  decay <owner/repo>              run decay now
  approve <owner/repo> <slug>     activate a draft skill

${modelOverrideUsage().trimEnd()}
`);
}

function requireReviewer(config: ReviewerConfig, repo: string) {
  const settings = readReviewer(config, repo) ?? { repo };
  return { config, settings };
}

async function cmdAdd(config: ReviewerConfig, repo: string): Promise<void> {
  if (!isRepositorySlug(repo)) throw new Error('usage: revuto add <owner/repo>');
  const auth = await githubAuthForRepo(config.github, repo);
  // Keep an existing login: reviews posted under it (a personal token, before the App) stay revuto's.
  const botLogin = readReviewer(config, repo)?.botLogin
    ?? auth.login ?? (await auth.octokit.users.getAuthenticated()).data.login;
  writeReviewer(config, { ...(readReviewer(config, repo) ?? {}), repo, botLogin });
  console.log(`registered ${repo} (botLogin=${botLogin}). Skills + memory will live in ${config.vaultPath}.`);
}

/**
 * Make sure ~/.config/revuto/env holds REVUTO_SURREAL_PASSWORD, so the store never
 * runs on the root/root default. Returns the file when it generated one.
 */
function ensureSurrealPassword(): string | null {
  const envFile = join(homedir(), '.config', 'revuto', 'env');
  if (process.env.REVUTO_SURREAL_PASSWORD) return null;
  mkdirSync(dirname(envFile), { recursive: true, mode: 0o700 });
  // One descriptor for the read and the append, so nothing can swap the file in between.
  const fd = openSync(envFile, 'a+', 0o600);
  try {
    const current = readFileSync(fd, 'utf8');
    if (/^\s*REVUTO_SURREAL_PASSWORD\s*=\s*\S/m.test(current)) return null;
    writeSync(fd, `${current && !current.endsWith('\n') ? '\n' : ''}REVUTO_SURREAL_PASSWORD=${randomBytes(24).toString('hex')}\n`);
    fchmodSync(fd, 0o600);
  } finally {
    closeSync(fd);
  }
  return envFile;
}

async function main(): Promise<void> {
  const parsed = extractModelOverrideArgs(process.argv.slice(2));
  const [cmd, ...args] = parsed.args;
  const config = (): ReviewerConfig => applyModelOverrides(loadConfig(), parsed);
  switch (cmd) {
    case 'init-config': {
      const vault = defaultVaultPath();
      const dest = args.includes('--local') ? resolve('revuto.config.json') : join(vault, 'revuto.config.json');
      const cfg = JSON.parse(readFileSync(join(engineRoot(), 'revuto.config.example.json'), 'utf8'));
      cfg.vaultPath = vault;
      mkdirSync(dirname(dest), { recursive: true });
      // Exclusive create (wx) — no exists pre-check, so there is no TOCTOU window.
      // EEXIST (file already there, or created concurrently) means "leave it".
      try {
        writeFileSync(dest, JSON.stringify(cfg, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
        console.log(`wrote ${dest}\nedit models, then: revuto doctor`);
        if (args.includes('--local')) console.log(`revuto reads it only with REVUTO_CONFIG=${dest}`);
        const envFile = ensureSurrealPassword();
        if (envFile) console.log(`generated a SurrealDB root password in ${envFile}; start the store with scripts/surreal-start.sh`);
      } catch (e: any) {
        if (e && e.code === 'EEXIST') {
          console.log(`${dest} already exists — leaving it`);
        } else {
          throw e;
        }
      }
      break;
    }
    case 'daemon': {
      const cfg = config();
      const before = new Date();
      const app = cfg.github.app;
      const server = app ? await startWebhookServer(cfg) : undefined;
      try {
        if (app) {
          console.log(`webhook listening on http://${app.host}:${app.port}${app.path}`);
          const reconciled = await reconcileStaleReviewChecks(cfg, { before });
          if (reconciled.completed > 0 || reconciled.failedRepos > 0) {
            console.log(`check reconciliation: completed=${reconciled.completed} failed_repos=${reconciled.failedRepos}`);
          }
        }
        await reapReviewWorktrees(cfg);
        startDaemon(cfg);
        console.log('daemon running. Ctrl-C to stop');
      } catch (error) {
        server?.close();
        server?.closeAllConnections();
        throw error;
      }
      break;
    }
    case 'init': {
      const repo = args[0];
      if (!isRepositorySlug(repo)) throw new Error('usage: revuto init <owner/repo> [maxPRs]');
      const maxPRs = args[1] ? parseInt(args[1], 10) : undefined;
      console.log(JSON.stringify(await runInit({ config: config(), repo, maxPRs }), null, 2));
      break;
    }
    case 'doctor': {
      const report = await runDoctor(config());
      console.log(`github: ${report.github.ok ? `ok (login=${report.github.login})` : `FAIL — ${report.github.error}`}`);
      console.log(`store:  ${report.store.ok ? `ok (${report.store.backend}, ${report.store.ms}ms)` : `FAIL (${report.store.backend}) — ${report.store.error}`}`);
      const broken = brokenChains(report.models);
      for (const m of report.models) {
        const label = m.api ? `${m.kind}/${m.api}` : m.kind;
        const status = { ok: 'ok  ', warn: 'warn', fail: 'FAIL' }[modelStatus(m, broken)];
        console.log(`${status} [${label}] ${m.roles.join('+')} → ${m.model} @ ${m.baseURL} (${m.ms}ms)${m.error ? ` — ${m.error}` : ''}`);
      }
      if (broken.length) console.log(`no working model for: ${broken.join(', ')}`);
      if (!doctorOk(report)) process.exitCode = 1;
      break;
    }
    case 'add':
      await cmdAdd(config(), args[0]);
      break;
    case 'list': {
      const cfg = config();
      const rs = listReviewers(cfg);
      // --json emits the reviewer list as machine-readable JSON (for the eigen
      // working-station's Revuto connector). The default stays human-formatted.
      if (args.includes('--json')) {
        console.log(JSON.stringify(rs, null, 2));
        break;
      }
      if (rs.length === 0) { console.log('no reviewers registered'); break; }
      for (const r of rs) {
        console.log(`${r.repo}  ${r.paused ? 'PAUSED  ' : ''}schedules=${JSON.stringify(r.schedules ?? {})}  allowlist=${r.authorAllowlist?.length ? r.authorAllowlist.join(',') : '(all)'}  autoActivate=${!!r.autoActivate}`);
      }
      break;
    }
    case 'review': {
      const [repo, prArg] = args.filter((a) => !a.startsWith('--'));
      const pr = parseInt(prArg ?? '', 10);
      if (!repo?.includes('/') || !Number.isFinite(pr)) throw new Error('usage: revuto review <owner/repo> <pr> [--force] [--final]');
      const cfg = config();
      const outcome = await reviewOnePr(cfg, repo, pr, { force: args.includes('--force'), final: args.includes('--final') });
      console.log(JSON.stringify(outcome, null, 2));
      const code = reviewExitCode(outcome);
      process.exitCode = code;
      if (code === REVIEW_EXIT.concerns) {
        console.error(`revuto review found blocking concerns on ${repo}#${pr}`);
      } else if (code === REVIEW_EXIT.notRun) {
        console.error(`revuto review not run: ${outcome.result}`);
      } else if (code === REVIEW_EXIT.failed) {
        const reason = outcome.terminal === 'none'
          ? 'review ended without a terminal decision'
          : outcome.postFailures > 0
          ? `posting calls failed (${outcome.postFailures})`
          : outcome.terminal === 'skip_review' && outcome.inspections === 0
          ? 'skipped without inspecting the diff'
          : outcome.terminal === 'skip_review' && outcome.forcedTerminal
          ? 'skipped by forced terminal-only pass'
          : 'review failed';
        console.error(`revuto review failed: ${reason}`);
      }
      break;
    }
    case 'learn': {
      const { config: cfg, settings } = requireReviewer(config(), args[0] ?? '');
      console.log(JSON.stringify(await runQueuedForRepo(cfg, settings.repo, () => learnRepo(cfg, settings)), null, 2));
      break;
    }
    case 'decay': {
      const cfg = config();
      const repo = args[0] ?? '';
      console.log(JSON.stringify(await runQueuedForRepo(cfg, repo, () => decayRepo(cfg, repo)), null, 2));
      break;
    }
    case 'approve': {
      const repo = args[0]; const slug = args[1];
      if (!repo?.includes('/') || !slug) throw new Error('usage: revuto approve <owner/repo> <skill-slug>');
      const store = await openStore(config(), repo);
      try {
        console.log((await store.setSkillStatus(slug, 'active')) ? `activated ${slug}` : `no skill "${slug}" in ${repo}`);
      } finally {
        await store.close();
      }
      break;
    }
    case 'remove': {
      const repo = args[0];
      if (!repo?.includes('/')) throw new Error('usage: revuto remove <owner/repo> [--purge]');
      const purge = args.includes('--purge');
      const cfg = config();
      // SurrealDB memory lives in the server. Drop it before unregistering, so a failed
      // drop leaves the repo registered and `remove --purge` can simply be run again.
      if (purge && cfg.store.backend === 'surreal' && readReviewer(cfg, repo)) {
        const store = await openStore(cfg, repo);
        try { await (store as SurrealStore).dropDatabase(); } finally { await store.close(); }
      }
      const ok = removeReviewer(cfg, repo, { purge });
      console.log(ok ? `removed ${repo}${purge ? ' (skills and memory purged)' : ''}` : `not registered: ${repo}`);
      break;
    }
    case 'pause':
    case 'resume': {
      const repo = args[0];
      if (!repo?.includes('/')) throw new Error(`usage: revuto ${cmd} <owner/repo>`);
      const ok = setPaused(config(), repo, cmd === 'pause');
      console.log(ok ? `${cmd}d ${repo} (the running daemon picks it up within a second)` : `not registered: ${repo}`);
      break;
    }
    case 'cron': {
      const repo = args[0]; const job = args[1] ?? ''; const expr = args.slice(2).join(' ').trim();
      if (!repo?.includes('/') || !isJob(job) || !expr) {
        throw new Error('usage: revuto cron <owner/repo> <review|learn|decay> "<cron-expr>" | clear');
      }
      const clear = expr === 'clear' || expr === '-';
      if (!clear && !cron.validate(expr)) throw new Error(`invalid cron expression: "${expr}"`);
      const ok = setSchedule(config(), repo, job, clear ? null : expr);
      console.log(ok ? `${repo} ${job} cron ${clear ? 'cleared (uses config default)' : `set to "${expr}"`} — the running daemon picks it up within a second` : `not registered: ${repo}`);
      break;
    }
    case 'trigger': {
      const repo = args[0]; const job = args[1] ?? 'review';
      if (!repo?.includes('/') || !isJob(job)) throw new Error('usage: revuto trigger <owner/repo> <review|learn|decay>');
      const cfg = config();
      const settings = readReviewer(cfg, repo) ?? { repo };
      const res = job === 'review' ? await reviewRepo(cfg, settings, { force: true }) : await runQueuedForRepo(cfg, repo, async () => {
        if (job === 'learn') return learnRepo(cfg, settings);
        return decayRepo(cfg, repo);
      });
      console.log(JSON.stringify(res, null, 2));
      break;
    }
    default:
      usage();
      if (cmd && cmd !== 'help') process.exitCode = 1;
  }
}

// A stray rejection (a webhook handler, a timer) is logged, not fatal: one bad
// request must not take down the daemon and every in-flight review with it.
process.on('unhandledRejection', (reason) => {
  console.error(`[revuto] unhandled rejection: ${reason instanceof Error ? reason.message : String(reason)}`);
});

main().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exitCode = 1;
});
