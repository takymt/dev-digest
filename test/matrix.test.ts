import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vite-plus/test";
import { Store } from "../src/db.ts";
import { stripReplyFallback, toMessage, type MatrixEvent } from "../src/sources/chat/matrix.ts";

const channel = { id: "!room:example.org", name: "devops" };

function event(id: string, ts: number, content: MatrixEvent["content"]): MatrixEvent {
  return {
    event_id: id,
    type: "m.room.message",
    sender: "@a:example.org",
    origin_server_ts: ts,
    content,
  };
}

describe("toMessage", () => {
  it("keeps thread and reply links and drops the reply quote", () => {
    const message = toMessage(
      "chat",
      channel,
      event("$2", 2000, {
        body: "> <@b:example.org> original\n\nanswer",
        "m.relates_to": {
          rel_type: "m.thread",
          event_id: "$root",
          "m.in_reply_to": { event_id: "$1" },
        },
      }),
      new Map([["@a:example.org", "Alice"]]),
    );
    expect(message).toMatchObject({
      threadId: "$root",
      replyTo: "$1",
      authorName: "Alice",
      body: "answer",
    });
  });

  it("ignores edit events", () => {
    const edit = event("$3", 3000, {
      body: "* fixed",
      "m.relates_to": { rel_type: "m.replace", event_id: "$1" },
    });
    expect(toMessage("chat", channel, edit, new Map())).toBeUndefined();
  });
});

describe("message edits", () => {
  it("scrubs deleted raw content when upgrading a v1 database and preserves live rows", () => {
    const dir = mkdtempSync(join(tmpdir(), "dev-digest-"));
    const path = join(dir, "old.db");
    try {
      const old = new Store(path);
      try {
        old
          .forSource("chat")
          .upsertMessages(
            ["deleted", "visible"].map((body) =>
              toMessage("chat", channel, event(body, 1000, { body }), new Map())!,
            ),
          );
        old.db.exec(`DROP TABLE message_versions;
          UPDATE messages SET deleted = 1, body = NULL WHERE id = 'deleted';
          PRAGMA user_version = 1;`);
      } finally {
        old.close();
      }
      const upgraded = new Store(path);
      try {
        expect(
          upgraded.db
            .prepare(`SELECT id, body, json_extract(raw, '$.content.body') AS original
          FROM messages ORDER BY id`)
            .all(),
        ).toEqual([
          { id: "deleted", body: null, original: null },
          { id: "visible", body: "visible", original: "visible" },
        ]);
      } finally {
        upgraded.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("survive re-fetching the original event", () => {
    const db = new Store(":memory:");
    const store = db.forSource("chat");
    const original = toMessage("chat", channel, event("$1", 1000, { body: "typo" }), new Map())!;
    store.upsertMessages([original]);
    const target = { id: "$1", channelId: channel.id, authorId: "@a:example.org" };
    expect(store.editMessage(target, "fixed", new Date(2000).toISOString(), "$edit")).toBe(true);
    store.upsertMessages([original]);
    expect(db.db.prepare("SELECT body FROM messages WHERE id = '$1'").get()).toEqual({
      body: "fixed",
    });
    expect(
      store.editMessage({ ...target, id: "$unknown" }, "x", new Date(3000).toISOString(), "$other"),
    ).toBe(false);
  });

  it("ignore edits by other users or from other rooms", () => {
    const db = new Store(":memory:");
    const store = db.forSource("chat");
    store.upsertMessages([
      toMessage("chat", channel, event("$1", 1000, { body: "original" }), new Map())!,
    ]);
    const at = new Date(2000).toISOString();
    const target = { id: "$1", channelId: channel.id, authorId: "@a:example.org" };
    expect(store.editMessage({ ...target, authorId: "@mallory:example.org" }, "x", at, "$e")).toBe(
      false,
    );
    expect(store.editMessage({ ...target, channelId: "!other:example.org" }, "x", at, "$e")).toBe(
      false,
    );
    expect(store.deleteMessage({ id: "$1", channelId: "!other:example.org" })).toBe(false);
    expect(db.db.prepare("SELECT body FROM messages WHERE id = '$1'").get()).toEqual({
      body: "original",
    });
  });
});

describe("stripReplyFallback", () => {
  it("leaves plain bodies alone", () => {
    expect(stripReplyFallback("hello\n> not a quote")).toBe("hello\n> not a quote");
  });
});
