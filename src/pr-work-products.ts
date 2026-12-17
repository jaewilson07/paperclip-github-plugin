/**
 * Auto-attach a GitHub pull request to the Paperclip issue it names, as a `pull_request` work product.
 *
 * The plugin SDK has no work-product API, so writes go through the host REST API behind the narrow
 * `WorkProductClient` interface. Tests drive `attachPullRequestWorkProducts` with a fake client.
 *
 * Rules:
 * - A PR names an issue when its title, body or head branch contains `<PREFIX>-<n>` (case-insensitive,
 *   on word boundaries, so `feat/dat-3171-x` matches and `XDAT-1` does not). The prefix is the
 *   company's issue prefix, never hard-coded.
 * - Identifiers resolve inside the company only. Unknown or foreign identifiers attach nothing.
 * - Dedupe is by normalized PR URL against every `pull_request` work product on the issue. Only records
 *   this plugin created (`metadata.source`) are ever updated; a record attached by hand is left alone.
 * - Failures are returned, never thrown, so one bad PR cannot stop a sync.
 */

export const PR_WORK_PRODUCT_SOURCE = 'paperclip-github-plugin';

export interface PullRequestSnapshot {
  /** `owner/name`. */
  repository: string;
  number: number;
  url: string;
  title: string;
  body?: string | null;
  headRef?: string | null;
  state: 'open' | 'closed';
  merged: boolean;
  draft: boolean;
}

export type WorkProductStatus = 'draft' | 'active' | 'merged' | 'closed';

export interface WorkProductRecord {
  id: string;
  type: string;
  url?: string | null;
  title?: string | null;
  status?: string | null;
  metadata?: Record<string, unknown> | null;
}

export interface ResolvedIssue {
  id: string;
  companyId: string;
}

export interface WorkProductClient {
  /** Resolve an identifier such as `DAT-12`. Null when the host does not show it to this company. */
  resolveIssue(identifier: string): Promise<ResolvedIssue | null>;
  listWorkProducts(issueId: string): Promise<WorkProductRecord[]>;
  createWorkProduct(issueId: string, input: NewPullRequestWorkProduct): Promise<void>;
  updateWorkProduct(workProductId: string, patch: { title?: string; status?: WorkProductStatus }): Promise<void>;
}

export interface NewPullRequestWorkProduct {
  type: 'pull_request';
  provider: 'github';
  externalId: string;
  title: string;
  url: string;
  status: WorkProductStatus;
  metadata: { source: typeof PR_WORK_PRODUCT_SOURCE; repository: string; number: number };
}

export interface AttachResult {
  created: string[];
  updated: string[];
  skipped: string[];
  errors: Array<{ identifier: string; message: string }>;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** Distinct, upper-cased identifiers for `prefix` found in the PR's title, body and branch. */
export function extractIssueIdentifiers(
  pr: Pick<PullRequestSnapshot, 'title' | 'body' | 'headRef'>,
  issuePrefix: string
): string[] {
  const prefix = issuePrefix.trim();
  if (!prefix) return [];
  const pattern = new RegExp(`(?<![A-Za-z0-9])${escapeRegExp(prefix)}-(\\d+)(?![A-Za-z0-9])`, 'gi');
  const found = new Set<string>();
  for (const text of [pr.title, pr.body, pr.headRef]) {
    if (!text) continue;
    for (const match of text.matchAll(pattern)) {
      found.add(`${prefix.toUpperCase()}-${Number(match[1])}`);
    }
  }
  return [...found];
}

/** Lower-cases the host and path, drops query, fragment, trailing slash and a `/files`-style suffix. */
export function normalizePullRequestUrl(url: string | null | undefined): string | null {
  if (!url) return null;
  try {
    const parsed = new URL(url.trim());
    const match = /^\/([^/]+)\/([^/]+)\/pull\/(\d+)/i.exec(parsed.pathname);
    if (!match) return null;
    return `${parsed.hostname.toLowerCase()}/${match[1]!.toLowerCase()}/${match[2]!.toLowerCase()}/pull/${Number(match[3])}`;
  } catch {
    return null;
  }
}

export function workProductStatusForPullRequest(pr: Pick<PullRequestSnapshot, 'state' | 'merged' | 'draft'>): WorkProductStatus {
  if (pr.merged) return 'merged';
  if (pr.state === 'closed') return 'closed';
  return pr.draft ? 'draft' : 'active';
}

function workProductTitle(pr: PullRequestSnapshot): string {
  const repoName = pr.repository.split('/')[1] ?? pr.repository;
  return `${repoName} PR #${pr.number}: ${pr.title}`;
}

export async function attachPullRequestWorkProducts(params: {
  pr: PullRequestSnapshot;
  companyId: string;
  issuePrefix: string;
  client: WorkProductClient;
}): Promise<AttachResult> {
  const { pr, companyId, issuePrefix, client } = params;
  const result: AttachResult = { created: [], updated: [], skipped: [], errors: [] };
  const prKey = normalizePullRequestUrl(pr.url);
  if (!prKey) return result;

  const status = workProductStatusForPullRequest(pr);
  const title = workProductTitle(pr);

  for (const identifier of extractIssueIdentifiers(pr, issuePrefix)) {
    try {
      const issue = await client.resolveIssue(identifier);
      if (!issue || issue.companyId !== companyId) {
        result.skipped.push(identifier);
        continue;
      }

      const existing = (await client.listWorkProducts(issue.id)).find(
        (product) => product.type === 'pull_request' && normalizePullRequestUrl(product.url) === prKey
      );

      if (!existing) {
        await client.createWorkProduct(issue.id, {
          type: 'pull_request',
          provider: 'github',
          externalId: String(pr.number),
          title,
          url: pr.url,
          status,
          metadata: { source: PR_WORK_PRODUCT_SOURCE, repository: pr.repository, number: pr.number }
        });
        result.created.push(identifier);
        continue;
      }

      if (existing.metadata?.source !== PR_WORK_PRODUCT_SOURCE) {
        result.skipped.push(identifier);
        continue;
      }

      const patch: { title?: string; status?: WorkProductStatus } = {};
      if (existing.status !== status) patch.status = status;
      if (existing.title !== title) patch.title = title;
      if (Object.keys(patch).length === 0) {
        result.skipped.push(identifier);
        continue;
      }
      await client.updateWorkProduct(existing.id, patch);
      result.updated.push(identifier);
    } catch (error) {
      result.errors.push({ identifier, message: error instanceof Error ? error.message : String(error) });
    }
  }

  return result;
}

/** Minimal GitHub reads the discovery pass needs. The real implementation wraps Octokit. */
export interface PullRequestSource {
  /** Repositories the token can read, newest push first. Stops paging once `pushedAt < since`. */
  listRepositoriesPushedSince(since: string): Promise<string[]>;
  /** Pull requests in `repository` (any state) updated at or after `since`. */
  listPullRequestsUpdatedSince(repository: string, since: string): Promise<PullRequestSnapshot[]>;
}

export interface DiscoveryResult extends AttachResult {
  repositoriesScanned: number;
  pullRequestsScanned: number;
}

/**
 * Scan every readable repository, mapped or not, for pull requests updated since `since`, and attach
 * each one. Never maps a repo, imports issues or creates issues.
 */
export async function discoverAndAttachPullRequests(params: {
  source: PullRequestSource;
  companyId: string;
  issuePrefix: string;
  client: WorkProductClient;
  since: string;
}): Promise<DiscoveryResult> {
  const total: DiscoveryResult = {
    created: [], updated: [], skipped: [], errors: [], repositoriesScanned: 0, pullRequestsScanned: 0
  };
  const repositories = await params.source.listRepositoriesPushedSince(params.since);
  for (const repository of repositories) {
    total.repositoriesScanned += 1;
    let pulls: PullRequestSnapshot[];
    try {
      pulls = await params.source.listPullRequestsUpdatedSince(repository, params.since);
    } catch (error) {
      total.errors.push({ identifier: repository, message: error instanceof Error ? error.message : String(error) });
      continue;
    }
    for (const pr of pulls) {
      total.pullRequestsScanned += 1;
      const one = await attachPullRequestWorkProducts({
        pr, companyId: params.companyId, issuePrefix: params.issuePrefix, client: params.client
      });
      total.created.push(...one.created);
      total.updated.push(...one.updated);
      total.skipped.push(...one.skipped);
      total.errors.push(...one.errors);
    }
  }
  return total;
}
