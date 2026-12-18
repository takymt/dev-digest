import type { Source } from "../types.ts";

/**
 * A git host (Forgejo, GitHub, GitLab, ...). It stores issues and pull/merge requests
 * as items, and their comments and reviews as comments.
 */
export interface GitSource extends Source {
  readonly category: "git";
}
