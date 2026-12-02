import type { GithubAppConfig, ReviewerConfig } from '../../agents/common/src/config.js';
import { getRepositoryInstallationOctokit, type GithubAuth } from '../../agents/common/src/github-auth.js';
import { listReviewers } from './reviewers.js';

export interface CheckReconciliationDependencies {
  readonly repos?: readonly string[];
  readonly authForRepo?: (app: GithubAppConfig, repo: string) => Promise<GithubAuth>;
  readonly before?: Date;
}

export interface CheckReconciliationResult {
  readonly completed: number;
  readonly failedRepos: number;
}

/**
 * Fail Revuto checks started before this daemon began serving webhooks.
 * GitHub uses whole seconds, so checks in the boundary second are preserved.
 */
export async function reconcileStaleReviewChecks(
  config: ReviewerConfig,
  deps: CheckReconciliationDependencies = {},
): Promise<CheckReconciliationResult> {
  const app = config.github.app;
  if (!app) return { completed: 0, failedRepos: 0 };
  const cutoff = Math.floor((deps.before ?? new Date()).getTime() / 1000) * 1000;

  const repos = deps.repos ?? listReviewers(config).map((reviewer) => reviewer.repo);
  const authForRepo = deps.authForRepo ?? getRepositoryInstallationOctokit;
  let completed = 0;
  let failedRepos = 0;

  for (const repoSlug of repos) {
    const [owner, repo, extra] = repoSlug.split('/');
    if (!owner || !repo || extra) continue;
    if (app.allowedOwners.length > 0 && !app.allowedOwners.some((candidate) => candidate.toLowerCase() === owner.toLowerCase())) {
      continue;
    }

    try {
      const auth = await authForRepo(app, repoSlug);
      const pulls = await auth.octokit.paginate(auth.octokit.pulls.list, {
        owner,
        repo,
        state: 'open',
        per_page: 100,
      });
      for (const pull of pulls) {
        const checks = await auth.octokit.paginate(auth.octokit.checks.listForRef, {
          owner,
          repo,
          ref: pull.head.sha,
          check_name: app.checkName,
          filter: 'all',
          per_page: 100,
        });
        for (const check of checks) {
          if (check.status !== 'in_progress' || check.name !== app.checkName || check.app?.id !== app.appId) continue;
          if (!(Date.parse(check.started_at ?? '') < cutoff)) continue;
          await auth.octokit.checks.update({
            owner,
            repo,
            check_run_id: check.id,
            name: app.checkName,
            status: 'completed',
            conclusion: 'failure',
            completed_at: new Date().toISOString(),
            details_url: pull.html_url,
            output: {
              title: 'Revuto review was interrupted',
              summary: 'The daemon restarted before this review check completed. Retry the review on this pull request head.',
            },
          });
          completed++;
        }
      }
    } catch (err) {
      failedRepos++;
      console.error(`[checks] could not reconcile ${repoSlug}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  return { completed, failedRepos };
}
