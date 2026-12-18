import type { Source } from "../types.ts";

/**
 * A chat service (Matrix, Discord, Slack, ...). It stores messages, and applies
 * edits and deletions to messages it has stored before.
 */
export interface ChatSource extends Source {
  readonly category: "chat";
}
