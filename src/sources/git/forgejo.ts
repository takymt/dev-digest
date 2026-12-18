import type { ForgejoSource as ForgejoConfig } from "../../config.ts";
import { DEFAULT_BACKFILL_DAYS } from "../../config.ts";
import type { SourceStore } from "../../db.ts";
import { nextLink } from "../../http.ts";
import type { Comment, Item, SyncStats } from "../../model.ts";
import { truncateBody } from "../body.ts";
import { CURSOR_OVERLAP_MS, readToken, type SourceContext } from "../types.ts";
import type { GitSource } from "./types.ts";

// Forgejo API v1 (also served by Gitea). Only the fields we read are typed.
interface ApiUser {
  login: string;
}
interface ApiRepo {
  full_name: string;
  has_issues: boolean;
  has_pull_requests: boolean;
}
interface ApiIssue {
  number: number;
  title: string;
  body: string;
  state: "open" | "closed";
  user: ApiUser | null;
  labels: { name: string }[] | null;
  assignees: ApiUser[] | null;
  html_url: string;
  created_at: string;
  updated_at: string;
  closed_at: string | null;
  pull_request: { merged: boolean } | null;
  repository: { full_name: string };
}
interface ApiComment {
  id: number;
  body: string;
  user: ApiUser | null;
  html_url: string;
  issue_url: string;
  pull_request_url: string;
  created_at: string;
  updated_at: string;
}
interface ApiReview {
  id: number;
  body: string;
  state: string;
  user: ApiUser | null;
  html_url: string;
  comments_count: number;
  submitted_at: string;
  updated_at: string;
}
interface ApiReviewComment {
  id: number;
  body: string;
  path: string;
  user: ApiUser | null;
  html_url: string;
  created_at: string;
  updated_at: string;
}

/**
 * Splits `owner/*` and `owner/name` selectors. A repository whose owner is already
 * selected with `owner/*` is dropped. Owner names compare case-insensitively.
 */
export function splitRepoSelectors(selectors: string[]): { owners: string[]; repos: string[] } {
  const owners = selectors.filter((s) => s.endsWith("/*")).map((s) => s.slice(0, -2));
  const covered = new Set(owners.map((owner) => owner.toLowerCase()));
  const repos = selectors.filter(
    (s) => !s.endsWith("/*") && !covered.has(s.split("/")[0]!.toLowerCase()),
  );
  return { owners, repos };
}

export function createForgejoSource(config: ForgejoConfig, ctx: SourceContext): GitSource {
  const base = config.baseUrl.replace(/\/+$/, "");
  const excluded = new Set(config.excludeAuthors?.map((login) => login.toLowerCase()));
  const included = (row: Item | Comment) => !row.author || !excluded.has(row.author.toLowerCase());
  function limitBody<T extends { body: string }>(entry: T): T {
    if (!entry.body || config.maxBodyLength === undefined) return entry;
    return { ...entry, body: truncateBody(entry.body, config.maxBodyLength) };
  }
  const headers: Record<string, string> = config.tokenEnv
    ? { authorization: `token ${readToken(ctx.env, config.tokenEnv)}` }
    : {};

  const apiRoot = `${base}/api/v1`;

  /**
   * Instances behind a proxy may advertise another origin (their ROOT_URL) in Link
   * headers. Keep the request, and the token, on the configured base URL.
   */
  function rebase(link: string, current: URL): URL {
    const resolved = new URL(link, current);
    const index = resolved.pathname.indexOf("/api/v1/");
    if (index < 0) throw new Error("Unexpected Forgejo pagination link");
    return new URL(
      `${apiRoot}${resolved.pathname.slice(index + "/api/v1".length)}${resolved.search}`,
    );
  }

  async function getAll<T>(path: string, query: Record<string, string> = {}): Promise<T[]> {
    const url = new URL(`${apiRoot}${path}`);
    for (const [key, value] of Object.entries(query)) url.searchParams.set(key, value);
    url.searchParams.set("limit", "50");
    const results: T[] = [];
    let next: URL | undefined = url;
    const seen = new Set<string>();
    while (next) {
      if (next.origin !== url.origin) throw new Error("Cross-origin Forgejo pagination link");
      if (seen.has(next.href)) throw new Error("Repeated Forgejo pagination link");
      seen.add(next.href);
      const page: { data: T[]; headers: Headers } = await ctx.http.getJson<T[]>(next.href, headers);
      results.push(...page.data);
      const link = nextLink(page.headers);
      next = link ? rebase(link, next) : undefined;
    }
    return results;
  }

  function sinceFor(cursor: string | undefined, startedAt: Date): string {
    return new Date(
      cursor
        ? Date.parse(cursor) - CURSOR_OVERLAP_MS
        : startedAt.getTime() - (config.backfillDays ?? DEFAULT_BACKFILL_DAYS) * 86_400_000,
    ).toISOString();
  }

  return {
    id: config.id,
    category: "git",
    async sync(store: SourceStore): Promise<SyncStats> {
      const stats = { items: 0, comments: 0 };
      const { owners, repos } = splitRepoSelectors(config.repos);
      const targets = [
        // One search request covers every repository of an owner.
        ...owners.map((owner) => ({
          label: `${owner}/*`,
          path: "/repos/issues/search",
          query: { owner },
        })),
        ...repos.map((repo) => ({ label: repo, path: `/repos/${repo}/issues`, query: {} })),
      ];

      // Each selector keeps its own cursor, so a repository added to the config later
      // is backfilled on its own.
      for (const target of targets) {
        const scope = `updated_since:${target.label}`;
        const startedAt = ctx.now();
        const since = sinceFor(store.getCursor(scope), startedAt);

        const issues = await getAll<ApiIssue>(target.path, {
          ...target.query,
          state: "all",
          since,
        });
        const items = issues.map((issue) => toItem(config.id, limitBody(issue)));
        const kept = items.filter(included);
        store.upsertItems(kept);
        stats.items += kept.length;
        ctx.log(`${target.label}: ${kept.length} updated issues/pulls`);

        // A filtered PR or review can still have comments from other authors.
        for (const pull of items.filter((item) => item.kind === "pull")) {
          const path = `/repos/${pull.repo}/pulls/${pull.number}/reviews`;
          const reviews = await getAll<ApiReview>(path);
          const rows: Comment[] = [];
          for (const review of reviews) {
            if (review.state === "PENDING") continue;
            rows.push(toReview(config.id, pull.key, limitBody(review)));
            if (review.comments_count > 0) {
              const inline = await getAll<ApiReviewComment>(`${path}/${review.id}/comments`);
              rows.push(...inline.map((c) => toReviewComment(config.id, pull.key, limitBody(c))));
            }
          }
          const reviewsToSave = rows.filter(included);
          store.upsertComments(reviewsToSave);
          stats.comments += reviewsToSave.length;
        }

        store.setCursor(scope, startedAt.toISOString());
      }

      // Editing a comment need not update its parent issue. Discover even quiet repos.
      for (const owner of owners) {
        const listed = await getAll<ApiRepo>(`/users/${encodeURIComponent(owner)}/repos`);
        for (const repo of listed) {
          if (repo.has_issues === false && repo.has_pull_requests === false) continue;
          repos.push(repo.full_name);
        }
      }
      for (const repo of new Set(repos)) {
        const scope = `comments_since:${repo}`;
        const startedAt = ctx.now();
        const since = sinceFor(store.getCursor(scope), startedAt);
        const comments = (await getAll<ApiComment>(`/repos/${repo}/issues/comments`, { since }))
          .flatMap((comment) => toComment(config.id, repo, limitBody(comment)) ?? [])
          .filter(included);
        store.upsertComments(comments);
        stats.comments += comments.length;
        store.setCursor(scope, startedAt.toISOString());
      }
      return stats;
    },
  };
}

export function toItem(sourceId: string, issue: ApiIssue): Item {
  const repo = issue.repository.full_name;
  const isPull = issue.pull_request != null;
  return {
    sourceId,
    key: `${repo}#${issue.number}`,
    kind: isPull ? "pull" : "issue",
    repo,
    number: issue.number,
    title: issue.title,
    body: issue.body || null,
    state: isPull && issue.pull_request?.merged ? "merged" : issue.state,
    author: issue.user?.login ?? null,
    labels: (issue.labels ?? []).map((label) => label.name),
    assignees: (issue.assignees ?? []).map((user) => user.login),
    url: issue.html_url,
    createdAt: issue.created_at,
    updatedAt: issue.updated_at,
    closedAt: issue.closed_at,
    raw: issue,
  };
}

/** Returns undefined when the comment's issue cannot be identified. */
export function toComment(
  sourceId: string,
  repo: string,
  comment: ApiComment,
): Comment | undefined {
  const match = /(?:\/([^/]+\/[^/]+))?\/(?:issues|pulls)\/(\d+)$/.exec(
    comment.pull_request_url || comment.issue_url,
  );
  if (!match) return undefined;
  // An explicit selector may use different casing than the canonical item key.
  const canonical = match[1]?.toLowerCase() === repo.toLowerCase() ? match[1] : repo;
  return {
    sourceId,
    id: `comment:${comment.id}`,
    itemKey: `${canonical}#${match[2]}`,
    kind: "comment",
    state: null,
    path: null,
    author: comment.user?.login ?? null,
    body: comment.body || null,
    url: comment.html_url,
    createdAt: comment.created_at,
    updatedAt: comment.updated_at,
    raw: comment,
  };
}

function toReview(sourceId: string, itemKey: string, review: ApiReview): Comment {
  return {
    sourceId,
    id: `review:${review.id}`,
    itemKey,
    kind: "review",
    state: review.state,
    path: null,
    author: review.user?.login ?? null,
    body: review.body || null,
    url: review.html_url,
    createdAt: review.submitted_at,
    updatedAt: review.updated_at,
    raw: review,
  };
}

function toReviewComment(sourceId: string, itemKey: string, comment: ApiReviewComment): Comment {
  return {
    sourceId,
    id: `review_comment:${comment.id}`,
    itemKey,
    kind: "review_comment",
    state: null,
    path: comment.path,
    author: comment.user?.login ?? null,
    body: comment.body || null,
    url: comment.html_url,
    createdAt: comment.created_at,
    updatedAt: comment.updated_at,
    raw: comment,
  };
}
