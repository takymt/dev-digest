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
  it("survive re-fetching the original event", () => {
    const db = new Store(":memory:");
    const store = db.forSource("chat");
    const original = toMessage("chat", channel, event("$1", 1000, { body: "typo" }), new Map())!;
    store.upsertMessages([original]);
    expect(store.editMessage("$1", "fixed", new Date(2000).toISOString())).toBe(true);
    store.upsertMessages([original]);
    expect(db.db.prepare("SELECT body FROM messages WHERE id = '$1'").get()).toEqual({
      body: "fixed",
    });
    expect(store.editMessage("$unknown", "x", new Date(3000).toISOString())).toBe(false);
  });
});

describe("stripReplyFallback", () => {
  it("leaves plain bodies alone", () => {
    expect(stripReplyFallback("hello\n> not a quote")).toBe("hello\n> not a quote");
  });
});
