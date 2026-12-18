import { afterEach, describe, expect, it } from "vite-plus/test";
import { Store } from "../src/db.ts";
import { createForgejoSource } from "../src/sources/git/forgejo.ts";
import { createMatrixSource, toMessage, type MatrixEvent } from "../src/sources/chat/matrix.ts";
import { truncateBody } from "../src/sources/body.ts";
import type { SourceContext } from "../src/sources/types.ts";

const start = Date.parse("2026-09-01T00:00:00Z");
const date = new Date(start).toISOString();
const dbs: Store[] = [];
afterEach(() => {
  for (const db of dbs.splice(0)) db.close();
});

function setup(respond: (url: URL) => { data: unknown; link?: string }) {
  const db = new Store(":memory:");
  dbs.push(db);
  const ctx: SourceContext = {
    env: { TOKEN: "dummy" },
    now: () => new Date(start),
    log: () => {},
    http: {
      async getJson<T>(url: string | URL) {
        const { data, link } = respond(new URL(url));
        return { data: data as T, headers: new Headers(link ? { link } : {}) };
      },
    },
  };
  return { ctx, store: db.forSource("test"), sql: db.db };
}

describe("truncateBody", () => {
  it("counts omitted code points, not UTF-16 code units", () => {
    expect(truncateBody("日😀本🚀", 2)).toBe("日😀…[truncated 2 chars]");
    expect(truncateBody("日😀", 2)).toBe("日😀");
    expect(truncateBody("test", 0)).toBe("…[truncated 4 chars]");
    expect(truncateBody("test")).toBe("test");
  });
});

const git = {
  id: "test",
  type: "forgejo",
  baseUrl: "https://git.example",
  tokenEnv: "TOKEN",
  repos: ["org/repo"] as [string],
} as const;
const common = {
  user: { login: "alice" },
  body: "日😀本🚀",
  html_url: "https://git.example/org/repo/issues/1",
  created_at: date,
  updated_at: date,
};
const comment = { ...common, id: 42, issue_url: common.html_url };
const bot = { login: "BOT" };

describe("Forgejo sync", () => {
  it.each(["org/repo", "org/*"])(
    "syncs comment-only edits with %s and retries failed pages",
    async (selector) => {
      let hour = 0;
      const since: (string | null)[] = [];
      const { ctx, store, sql } = setup((url) => {
        if (url.pathname.endsWith("/users/org/repos")) {
          return url.searchParams.has("page")
            ? { data: [{ full_name: "org/repo" }] }
            : { data: [], link: '<?page=2>; rel="next"' };
        }
        if (!url.pathname.endsWith("/issues/comments")) return { data: [] };
        since.push(url.searchParams.get("since"));
        if (hour === 1) throw new Error("unavailable");
        return {
          data: [
            {
              ...comment,
              issue_url: "https://git.example/api/v1/repos/Org/Repo/issues/1",
              body: hour === 0 ? "before" : "after",
            },
          ],
        };
      });
      ctx.now = () => new Date(start + hour * 3600000);
      const source = createForgejoSource({ ...git, repos: [selector] }, ctx);
      await source.sync(store);
      hour++;
      await expect(source.sync(store)).rejects.toThrow("unavailable");
      hour++;
      await source.sync(store);
      expect(since).toEqual([
        "2026-06-03T00:00:00.000Z",
        "2026-08-31T23:50:00.000Z",
        "2026-08-31T23:50:00.000Z",
      ]);
      expect(sql.prepare("SELECT item_key, body FROM comments").all()).toEqual([
        { item_key: "Org/Repo#1", body: "after" },
      ]);
    },
  );

  it("keeps pagination on the configured base URL when Link advertises another origin", async () => {
    const calls: string[] = [];
    const { ctx, store } = setup((url) => {
      calls.push(url.href);
      if (url.pathname.endsWith("/repos/org/repo/issues") && !url.searchParams.has("page")) {
        return {
          data: [],
          link: '<http://root-url.example/api/v1/repos/org/repo/issues?page=2>; rel="next"',
        };
      }
      return { data: [] };
    });
    await createForgejoSource(git, ctx).sync(store);
    expect(calls).toContain(`${git.baseUrl}/api/v1/repos/org/repo/issues?page=2`);
    expect(calls.every((href) => href.startsWith(`${git.baseUrl}/api/v1/`))).toBe(true);
  });

  it("refuses a Link outside the API before making a second request", async () => {
    const calls: string[] = [];
    const { ctx, store } = setup((url) => {
      calls.push(url.origin);
      return { data: [], link: '<https://elsewhere.example/page>; rel="next"' };
    });
    await expect(createForgejoSource(git, ctx).sync(store)).rejects.toThrow("Unexpected");
    expect(calls).toEqual([git.baseUrl]);
    expect(store.getCursor("updated_since:org/repo")).toBeUndefined();
  });

  it("filters each author independently and bounds items, comments, reviews and raw JSON", async () => {
    const issue = {
      ...common,
      repository: { full_name: "org/repo" },
      number: 1,
      title: "title",
      state: "open",
      closed_at: null,
    };
    const review = { ...common, id: 7, state: "APPROVED", submitted_at: date, comments_count: 0 };
    const { ctx, store, sql } = setup((url) => {
      if (url.pathname.endsWith("/issues"))
        return {
          data: [
            issue,
            { ...issue, number: 2, user: bot },
            { ...issue, number: 3, user: bot, pull_request: { merged: false } },
            { ...issue, number: 4, pull_request: { merged: false } },
          ],
        };
      if (url.pathname.endsWith("/issues/comments"))
        return { data: [comment, { ...comment, id: 43, user: bot }] };
      if (url.pathname.endsWith("/4/reviews")) return { data: [] };
      if (url.pathname.endsWith("/3/reviews"))
        return { data: [review, { ...review, id: 8, user: bot, comments_count: 2 }] };
      if (url.pathname.endsWith("/8/comments"))
        return {
          data: [
            { ...common, id: 9, path: "a.ts" },
            { ...common, id: 10, user: bot, path: "a.ts" },
          ],
        };
      throw new Error(url.href);
    });
    const source = createForgejoSource({ ...git, excludeAuthors: ["bot"], maxBodyLength: 2 }, ctx);
    expect(await source.sync(store)).toEqual({ items: 2, comments: 3 });
    const rows = sql
      .prepare(`SELECT kind, body, json_extract(raw, '$.body') AS original FROM items
      UNION ALL SELECT kind, body, json_extract(raw, '$.body') FROM comments ORDER BY kind`)
      .all();
    expect(rows).toEqual(
      ["comment", "issue", "pull", "review", "review_comment"].map((kind) => ({
        kind,
        body: "日😀…[truncated 2 chars]",
        original: "日😀…[truncated 2 chars]",
      })),
    );
    expect(
      sql.prepare("SELECT rowid FROM comments_fts WHERE comments_fts MATCH 'truncated'").all(),
    ).toHaveLength(3);
  });
});

const chat = {
  id: "test",
  type: "matrix",
  tokenEnv: "TOKEN",
  homeserver: "https://chat.example",
  rooms: ["!room"] as [string],
} as const;
function message(id: string, minute: number, body: string): MatrixEvent {
  return {
    event_id: id,
    type: "m.room.message",
    sender: "@alice:x",
    origin_server_ts: start + minute * 60000,
    content: { body },
  };
}
function edit(id: string, minute: number, body: string): MatrixEvent {
  return {
    ...message(id, minute, "* " + body),
    content: {
      "m.new_content": { body },
      "m.relates_to": { rel_type: "m.replace", event_id: "$a" },
    },
  };
}
function redact(id: string, minute: number): MatrixEvent {
  return {
    ...message("$r" + minute, minute, ""),
    type: "m.room.redaction",
    content: { redacts: id },
  };
}

describe("Matrix sync", () => {
  it("continues through empty pages, excludes senders and truncates raw text and HTML", async () => {
    const a = message("$a", 0, "一😀三四");
    a.content.formatted_body = "abcdef";
    const { ctx, sql, store } = setup((url) => {
      if (url.pathname.endsWith("m.room.name")) return { data: {} };
      switch (url.searchParams.get("from")) {
        case null:
          return {
            data: { chunk: [{ ...message("$bot", 60, "bot"), sender: "@bot:x" }], end: "one" },
          };
        case "one":
          return { data: { chunk: [], end: "two" } };
        case "two":
          return { data: { chunk: [a] } };
        default:
          throw new Error(url.href);
      }
    });
    await createMatrixSource({ ...chat, excludeAuthors: ["@bot:x"], maxBodyLength: 2 }, ctx).sync(
      store,
    );
    expect(store.getCursor("room:!room")).toBe(String(start + 3600000));
    expect(
      sql
        .prepare(`SELECT id, body, json_extract(raw,'$.content.body') AS raw_body,
      json_extract(raw,'$.content.formatted_body') AS html FROM messages`)
        .all(),
    ).toEqual([
      {
        id: "$a",
        body: "一😀…[truncated 2 chars]",
        raw_body: "一😀…[truncated 2 chars]",
        html: "ab…[truncated 4 chars]",
      },
    ]);
  });

  it("fails on a pagination loop without advancing the cursor", async () => {
    const { ctx, store } = setup(() => ({
      data: { chunk: [message("$a", 0, "loop")], end: "same" },
    }));
    await expect(createMatrixSource(chat, ctx).sync(store)).rejects.toThrow("Repeated Matrix");
    expect(store.getCursor("room:!room")).toBeUndefined();
  });

  it("treats an empty page with a repeated token as the start of history", async () => {
    const { ctx, store, sql } = setup((url) => {
      if (url.pathname.includes("/state/")) return { data: {} };
      return url.searchParams.has("from")
        ? { data: { chunk: [], end: "same" } }
        : { data: { chunk: [message("$a", 0, "first")], end: "same" } };
    });
    await createMatrixSource(chat, ctx).sync(store);
    expect(sql.prepare("SELECT id FROM messages").all()).toEqual([{ id: "$a" }]);
    expect(store.getCursor("room:!room")).toBe(String(start));
  });

  it("ignores edits from a newly excluded author but still processes redactions", async () => {
    let chunk = [message("$a", 0, "first")];
    const { ctx, store, sql } = setup((url) => {
      if (url.pathname.includes("/event/")) return { data: { unsigned: { redacted_because: {} } } };
      if (url.pathname.includes("/state/")) return { data: {} };
      return { data: { chunk } };
    });
    await createMatrixSource(chat, ctx).sync(store);
    const filtered = createMatrixSource({ ...chat, excludeAuthors: ["@alice:x"] }, ctx);
    chunk = [edit("$e", 20, "hidden")];
    await filtered.sync(store);
    expect(sql.prepare("SELECT body FROM messages").get()?.body).toBe("first");
    expect(sql.prepare("SELECT * FROM message_versions").all()).toEqual([]);
    chunk = [redact("$a", 40)];
    await filtered.sync(store);
    expect(sql.prepare("SELECT body,deleted FROM messages").get()).toEqual({
      body: null,
      deleted: 1,
    });
  });

  it("reverts verified edits, ignores stale replays, and scrubs deleted text and versions", async () => {
    const original = message("$a", 0, "first");
    original.unsigned = {
      "m.relations": { "m.replace": { content: { body: "never store this copy" } } },
    };
    const first = edit("$e1", 20, "second");
    const second = edit("$e2", 40, "third");
    let chunk: MatrixEvent[] = [];
    let confirmed = true;
    const { ctx, sql, store } = setup((url) => {
      if (url.pathname.includes("/event/"))
        return { data: confirmed ? { unsigned: { redacted_because: {} } } : {} };
      if (url.pathname.includes("/state/")) return { data: {} };
      return { data: { chunk } };
    });
    const source = createMatrixSource({ ...chat, maxBodyLength: 3 }, ctx);
    const sync = async (...events: MatrixEvent[]) => {
      chunk = events;
      await source.sync(store);
      return sql.prepare("SELECT body FROM messages").get()?.body;
    };
    expect(await sync(original)).toBe("fir…[truncated 2 chars]");
    expect(sql.prepare("SELECT raw FROM messages").get()?.raw).not.toContain("never store");
    expect(await sync(first)).toBe("sec…[truncated 3 chars]");
    expect(await sync(second)).toBe("thi…[truncated 2 chars]");
    confirmed = false;
    expect(await sync(redact("$e2", 41))).toBe("thi…[truncated 2 chars]");
    confirmed = true;
    expect(await sync(redact("$e2", 42))).toBe("sec…[truncated 3 chars]");
    expect(await sync(second)).toBe("sec…[truncated 3 chars]");
    expect(await sync(redact("$e1", 43))).toBe("fir…[truncated 2 chars]");
    expect(await sync(redact("$a", 44))).toBeNull();
    store.upsertMessages([toMessage("test", { id: "!room", name: null }, original, new Map())!]);
    expect(sql.prepare("SELECT body, raw, deleted FROM messages").get()).toEqual({
      body: null,
      raw: "{}",
      deleted: 1,
    });
    expect(sql.prepare("SELECT * FROM message_versions").all()).toEqual([]);
    expect(
      sql.prepare("SELECT rowid FROM messages_fts WHERE messages_fts MATCH 'truncated'").all(),
    ).toEqual([]);
  });
});
