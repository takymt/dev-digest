// Source-independent shapes stored in the database. Every adapter converts its API
// responses into these, and keeps the original response in `raw`.

/** An issue or pull/merge request on a git host. */
export interface Item {
  sourceId: string;
  /** `owner/repo#number`, unique within a source. */
  key: string;
  kind: "issue" | "pull";
  repo: string;
  number: number;
  title: string;
  body: string | null;
  /** `open`, `closed` or `merged`. */
  state: string;
  author: string | null;
  labels: string[];
  assignees: string[];
  url: string;
  createdAt: string;
  updatedAt: string;
  closedAt: string | null;
  raw: unknown;
}

/** A discussion entry attached to an item. */
export interface Comment {
  sourceId: string;
  /** Prefixed with its kind so ids from different endpoints never collide. */
  id: string;
  itemKey: string;
  kind: "comment" | "review" | "review_comment";
  /** Review verdict such as `APPROVED`; null for plain comments. */
  state: string | null;
  /** File path for review comments on code. */
  path: string | null;
  author: string | null;
  body: string | null;
  url: string;
  createdAt: string;
  updatedAt: string;
  raw: unknown;
}

/** A chat message. */
export interface Message {
  sourceId: string;
  id: string;
  channelId: string;
  channelName: string | null;
  threadId: string | null;
  replyTo: string | null;
  authorId: string;
  authorName: string | null;
  body: string | null;
  url: string;
  createdAt: string;
  raw: unknown;
}

export interface SyncStats {
  items?: number;
  comments?: number;
  messages?: number;
  edits?: number;
  deletions?: number;
  skipped?: number;
}
