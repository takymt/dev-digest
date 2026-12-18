import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { Comment, Item, Message, SyncStats } from "./model.ts";

// Each entry upgrades the schema by one version (tracked in PRAGMA user_version).
const MIGRATIONS = [
  `
  CREATE TABLE items (
    source_id  TEXT NOT NULL,
    key        TEXT NOT NULL,
    kind       TEXT NOT NULL CHECK (kind IN ('issue', 'pull')),
    repo       TEXT NOT NULL,
    number     INTEGER NOT NULL,
    title      TEXT NOT NULL,
    body       TEXT,
    state      TEXT NOT NULL,
    author     TEXT,
    labels     TEXT NOT NULL,
    assignees  TEXT NOT NULL,
    url        TEXT NOT NULL,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    closed_at  TEXT,
    raw        TEXT NOT NULL,
    synced_at  TEXT NOT NULL,
    PRIMARY KEY (source_id, key)
  );
  CREATE INDEX items_updated_at ON items (updated_at);

  CREATE TABLE comments (
    source_id  TEXT NOT NULL,
    id         TEXT NOT NULL,
    item_key   TEXT NOT NULL,
    kind       TEXT NOT NULL CHECK (kind IN ('comment', 'review', 'review_comment')),
    state      TEXT,
    path       TEXT,
    author     TEXT,
    body       TEXT,
    url        TEXT NOT NULL,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    raw        TEXT NOT NULL,
    synced_at  TEXT NOT NULL,
    PRIMARY KEY (source_id, id)
  );
  CREATE INDEX comments_item ON comments (source_id, item_key);
  CREATE INDEX comments_updated_at ON comments (updated_at);

  CREATE TABLE messages (
    source_id    TEXT NOT NULL,
    id           TEXT NOT NULL,
    channel_id   TEXT NOT NULL,
    channel_name TEXT,
    thread_id    TEXT,
    reply_to     TEXT,
    author_id    TEXT NOT NULL,
    author_name  TEXT,
    body         TEXT,
    url          TEXT NOT NULL,
    created_at   TEXT NOT NULL,
    edited_at    TEXT,
    deleted      INTEGER NOT NULL DEFAULT 0,
    raw          TEXT NOT NULL,
    synced_at    TEXT NOT NULL,
    PRIMARY KEY (source_id, id)
  );
  CREATE INDEX messages_channel ON messages (source_id, channel_id, created_at);
  CREATE INDEX messages_thread ON messages (source_id, thread_id);

  CREATE TABLE cursors (
    source_id  TEXT NOT NULL,
    scope      TEXT NOT NULL,
    value      TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    PRIMARY KEY (source_id, scope)
  );

  CREATE TABLE sync_runs (
    id          INTEGER PRIMARY KEY,
    source_id   TEXT NOT NULL,
    started_at  TEXT NOT NULL,
    finished_at TEXT,
    status      TEXT NOT NULL CHECK (status IN ('running', 'ok', 'error')),
    stats       TEXT,
    error       TEXT
  );

  -- Full-text search (trigram: substring matches, works for Japanese too).
  CREATE VIRTUAL TABLE items_fts USING fts5 (
    title, body, content = 'items', content_rowid = 'rowid', tokenize = 'trigram'
  );
  CREATE TRIGGER items_fts_insert AFTER INSERT ON items BEGIN
    INSERT INTO items_fts (rowid, title, body) VALUES (new.rowid, new.title, new.body);
  END;
  CREATE TRIGGER items_fts_update AFTER UPDATE ON items BEGIN
    INSERT INTO items_fts (items_fts, rowid, title, body) VALUES ('delete', old.rowid, old.title, old.body);
    INSERT INTO items_fts (rowid, title, body) VALUES (new.rowid, new.title, new.body);
  END;
  CREATE TRIGGER items_fts_delete AFTER DELETE ON items BEGIN
    INSERT INTO items_fts (items_fts, rowid, title, body) VALUES ('delete', old.rowid, old.title, old.body);
  END;

  CREATE VIRTUAL TABLE comments_fts USING fts5 (
    body, content = 'comments', content_rowid = 'rowid', tokenize = 'trigram'
  );
  CREATE TRIGGER comments_fts_insert AFTER INSERT ON comments BEGIN
    INSERT INTO comments_fts (rowid, body) VALUES (new.rowid, new.body);
  END;
  CREATE TRIGGER comments_fts_update AFTER UPDATE ON comments BEGIN
    INSERT INTO comments_fts (comments_fts, rowid, body) VALUES ('delete', old.rowid, old.body);
    INSERT INTO comments_fts (rowid, body) VALUES (new.rowid, new.body);
  END;
  CREATE TRIGGER comments_fts_delete AFTER DELETE ON comments BEGIN
    INSERT INTO comments_fts (comments_fts, rowid, body) VALUES ('delete', old.rowid, old.body);
  END;

  CREATE VIRTUAL TABLE messages_fts USING fts5 (
    body, content = 'messages', content_rowid = 'rowid', tokenize = 'trigram'
  );
  CREATE TRIGGER messages_fts_insert AFTER INSERT ON messages BEGIN
    INSERT INTO messages_fts (rowid, body) VALUES (new.rowid, new.body);
  END;
  CREATE TRIGGER messages_fts_update AFTER UPDATE ON messages BEGIN
    INSERT INTO messages_fts (messages_fts, rowid, body) VALUES ('delete', old.rowid, old.body);
    INSERT INTO messages_fts (rowid, body) VALUES (new.rowid, new.body);
  END;
  CREATE TRIGGER messages_fts_delete AFTER DELETE ON messages BEGIN
    INSERT INTO messages_fts (messages_fts, rowid, body) VALUES ('delete', old.rowid, old.body);
  END;
  `,
  `
  UPDATE messages SET raw = '{}' WHERE deleted = 1;

  -- Save the original version on first edit, then one row per replacement event.
  CREATE TABLE message_versions (
    source_id  TEXT NOT NULL,
    event_id   TEXT NOT NULL,
    message_id TEXT NOT NULL,
    body       TEXT,
    edited_at  TEXT,
    deleted    INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (source_id, event_id)
  );
  CREATE INDEX message_versions_latest
    ON message_versions (source_id, message_id, deleted, edited_at DESC, event_id DESC);
  `,
];

export interface MessageRef {
  id: string;
  channelId: string;
}

/** Write access scoped to one source, handed to adapters. */
export interface SourceStore {
  upsertItems(items: Item[]): void;
  upsertComments(comments: Comment[]): void;
  upsertMessages(messages: Message[]): void;
  /**
   * Applies an edit to a stored message. Only edits by the message's own author in the
   * same channel apply; returns false otherwise or when the message is unknown.
   */
  editMessage(
    target: MessageRef & { authorId: string },
    body: string | null,
    editedAt: string,
    eventId: string,
  ): boolean;
  hasMessageEvent(target: MessageRef): boolean;
  /** Erase a message and its versions, or retract just one replacement event. */
  deleteMessage(target: MessageRef): boolean;
  getCursor(scope: string): string | undefined;
  setCursor(scope: string, value: string): void;
}

export class Store {
  readonly db: DatabaseSync;

  constructor(path: string) {
    if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true });
    this.db = new DatabaseSync(path);
    this.db.exec("PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000;");
    this.migrate();
  }

  close(): void {
    this.db.close();
  }

  private migrate(): void {
    const row = this.db.prepare("PRAGMA user_version").get() as { user_version: number };
    for (let version = row.user_version; version < MIGRATIONS.length; version++) {
      this.transaction(() => {
        this.db.exec(MIGRATIONS[version]!);
        this.db.exec(`PRAGMA user_version = ${version + 1}`);
      });
    }
  }

  transaction<T>(fn: () => T): T {
    this.db.exec("BEGIN");
    try {
      const result = fn();
      this.db.exec("COMMIT");
      return result;
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  startRun(sourceId: string): number {
    const result = this.db
      .prepare("INSERT INTO sync_runs (source_id, started_at, status) VALUES (?, ?, 'running')")
      .run(sourceId, now());
    return Number(result.lastInsertRowid);
  }

  finishRun(runId: number, outcome: { stats: SyncStats } | { error: string }): void {
    this.db
      .prepare(
        "UPDATE sync_runs SET finished_at = ?, status = ?, stats = ?, error = ? WHERE id = ?",
      )
      .run(
        now(),
        "error" in outcome ? "error" : "ok",
        "stats" in outcome ? JSON.stringify(outcome.stats) : null,
        "error" in outcome ? outcome.error : null,
        runId,
      );
  }

  forSource(sourceId: string): SourceStore {
    const db = this.db;
    const upsertItem = db.prepare(`
      INSERT INTO items (source_id, key, kind, repo, number, title, body, state, author, labels,
                         assignees, url, created_at, updated_at, closed_at, raw, synced_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT (source_id, key) DO UPDATE SET
        kind = excluded.kind, repo = excluded.repo, number = excluded.number,
        title = excluded.title, body = excluded.body, state = excluded.state,
        author = excluded.author, labels = excluded.labels, assignees = excluded.assignees,
        url = excluded.url, created_at = excluded.created_at, updated_at = excluded.updated_at,
        closed_at = excluded.closed_at, raw = excluded.raw, synced_at = excluded.synced_at`);
    const upsertComment = db.prepare(`
      INSERT INTO comments (source_id, id, item_key, kind, state, path, author, body, url,
                            created_at, updated_at, raw, synced_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT (source_id, id) DO UPDATE SET
        item_key = excluded.item_key, kind = excluded.kind, state = excluded.state,
        path = excluded.path, author = excluded.author, body = excluded.body, url = excluded.url,
        created_at = excluded.created_at, updated_at = excluded.updated_at, raw = excluded.raw,
        synced_at = excluded.synced_at`);
    // Re-fetching an old event must not undo an edit or deletion applied later,
    // so body and the deleted flag are only replaced while the row is untouched.
    const upsertMessage = db.prepare(`
      INSERT INTO messages (source_id, id, channel_id, channel_name, thread_id, reply_to,
                            author_id, author_name, body, url, created_at, raw, synced_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT (source_id, id) DO UPDATE SET
        channel_id = excluded.channel_id, channel_name = excluded.channel_name,
        thread_id = excluded.thread_id, reply_to = excluded.reply_to,
        author_id = excluded.author_id, author_name = excluded.author_name,
        body = CASE WHEN messages.edited_at IS NULL
                    THEN excluded.body ELSE messages.body END,
        url = excluded.url, created_at = excluded.created_at, raw = excluded.raw,
        synced_at = excluded.synced_at WHERE messages.deleted = 0`);
    const editable = db.prepare(`
      SELECT 1 FROM messages WHERE source_id = ? AND id = ? AND channel_id = ?
        AND author_id = ? AND deleted = 0`);
    const saveOriginal = db.prepare(`
      INSERT OR IGNORE INTO message_versions (source_id, event_id, message_id, body, edited_at)
      SELECT source_id, id, id, body, edited_at FROM messages WHERE source_id = ? AND id = ?`);
    const saveEdit = db.prepare(`
      INSERT OR IGNORE INTO message_versions (source_id, event_id, message_id, body, edited_at)
      VALUES (?, ?, ?, ?, ?)`);
    const refreshMessage = db.prepare(`
      UPDATE messages SET (body, edited_at) = (
        SELECT body, edited_at FROM message_versions
        WHERE source_id = messages.source_id AND message_id = messages.id AND deleted = 0
        ORDER BY edited_at DESC, event_id DESC LIMIT 1
      ), synced_at = ? WHERE source_id = ? AND id = ?`);
    const findMessage = db.prepare(`
      SELECT id FROM messages WHERE source_id = ? AND channel_id = ? AND deleted = 0
        AND id = COALESCE((SELECT message_id FROM message_versions
          WHERE source_id = ? AND event_id = ? AND deleted = 0), ?)`);
    function messageForEvent({ id, channelId }: MessageRef) {
      return findMessage.get(sourceId, channelId, sourceId, id, id)?.id as string | undefined;
    }
    const retractEdit = db.prepare(`
      UPDATE message_versions SET deleted = 1, body = NULL WHERE source_id = ? AND event_id = ?`);
    const eraseVersions = db.prepare(
      "DELETE FROM message_versions WHERE source_id = ? AND message_id = ?",
    );
    const deleteMessage = db.prepare(`
      UPDATE messages SET body = NULL, raw = '{}', deleted = 1, synced_at = ?
      WHERE source_id = ? AND id = ? AND channel_id = ?`);
    const getCursor = db.prepare("SELECT value FROM cursors WHERE source_id = ? AND scope = ?");
    const setCursor = db.prepare(`
      INSERT INTO cursors (source_id, scope, value, updated_at) VALUES (?, ?, ?, ?)
      ON CONFLICT (source_id, scope) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`);

    return {
      upsertItems: (items) =>
        this.transaction(() => {
          const syncedAt = now();
          for (const i of items) {
            upsertItem.run(
              sourceId,
              i.key,
              i.kind,
              i.repo,
              i.number,
              i.title,
              i.body,
              i.state,
              i.author,
              JSON.stringify(i.labels),
              JSON.stringify(i.assignees),
              i.url,
              i.createdAt,
              i.updatedAt,
              i.closedAt,
              JSON.stringify(i.raw),
              syncedAt,
            );
          }
        }),
      upsertComments: (comments) =>
        this.transaction(() => {
          const syncedAt = now();
          for (const c of comments) {
            upsertComment.run(
              sourceId,
              c.id,
              c.itemKey,
              c.kind,
              c.state,
              c.path,
              c.author,
              c.body,
              c.url,
              c.createdAt,
              c.updatedAt,
              JSON.stringify(c.raw),
              syncedAt,
            );
          }
        }),
      upsertMessages: (messages) =>
        this.transaction(() => {
          const syncedAt = now();
          for (const m of messages) {
            upsertMessage.run(
              sourceId,
              m.id,
              m.channelId,
              m.channelName,
              m.threadId,
              m.replyTo,
              m.authorId,
              m.authorName,
              m.body,
              m.url,
              m.createdAt,
              JSON.stringify(m.raw),
              syncedAt,
            );
          }
        }),
      editMessage: ({ id, channelId, authorId }, body, editedAt, eventId) =>
        this.transaction(() => {
          if (!editable.get(sourceId, id, channelId, authorId)) return false;
          saveOriginal.run(sourceId, id);
          if (!saveEdit.run(sourceId, eventId, id, body, editedAt).changes) return false;
          refreshMessage.run(now(), sourceId, id);
          return true;
        }),
      hasMessageEvent: (target) => messageForEvent(target) !== undefined,
      deleteMessage: (target) =>
        this.transaction(() => {
          const messageId = messageForEvent(target);
          if (!messageId) return false;
          if (messageId === target.id) {
            eraseVersions.run(sourceId, messageId);
            deleteMessage.run(now(), sourceId, messageId, target.channelId);
          } else {
            // Keep the event ID so an overlapping sync cannot replay a retracted edit.
            retractEdit.run(sourceId, target.id);
            refreshMessage.run(now(), sourceId, messageId);
          }
          return true;
        }),
      getCursor: (scope) =>
        (getCursor.get(sourceId, scope) as { value: string } | undefined)?.value,
      setCursor: (scope, value) => {
        setCursor.run(sourceId, scope, value, now());
      },
    };
  }
}

function now(): string {
  return new Date().toISOString();
}
