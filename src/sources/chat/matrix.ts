import type { MatrixSource as MatrixConfig } from "../../config.ts";
import { DEFAULT_BACKFILL_DAYS } from "../../config.ts";
import type { MessageRef, SourceStore } from "../../db.ts";
import { HttpError } from "../../http.ts";
import type { Message, SyncStats } from "../../model.ts";
import { truncateBody } from "../body.ts";
import { CURSOR_OVERLAP_MS, readToken, type SourceContext } from "../types.ts";
import type { ChatSource } from "./types.ts";

// Matrix client-server API v3. Only the fields we read are typed.
export interface MatrixEvent {
  event_id: string;
  type: string;
  sender: string;
  origin_server_ts: number;
  state_key?: string;
  redacts?: string;
  unsigned?: { redacted_because?: unknown; "m.relations"?: Record<string, unknown> };
  content: {
    body?: unknown;
    formatted_body?: unknown;
    msgtype?: string;
    displayname?: unknown;
    redacts?: string;
    "m.new_content"?: { body?: unknown; formatted_body?: unknown };
    "m.relates_to"?: {
      rel_type?: string;
      event_id?: string;
      "m.in_reply_to"?: { event_id?: string };
    };
  };
}
interface MessagesResponse {
  chunk: MatrixEvent[];
  state?: MatrixEvent[];
  end?: string;
}

export interface Channel {
  id: string;
  name: string | null;
}

export function createMatrixSource(config: MatrixConfig, ctx: SourceContext): ChatSource {
  const base = `${config.homeserver.replace(/\/+$/, "")}/_matrix/client/v3`;
  const excluded = new Set(config.excludeAuthors);
  const headers = { authorization: `Bearer ${readToken(ctx.env, config.tokenEnv)}` };
  const get = <T>(path: string) => ctx.http.getJson<T>(`${base}${path}`, headers);

  async function resolveChannel(room: string): Promise<Channel> {
    const id = room.startsWith("#")
      ? (await get<{ room_id: string }>(`/directory/room/${encodeURIComponent(room)}`)).data.room_id
      : room;
    let name: string | null = room.startsWith("#") ? room : null;
    try {
      const state = await get<{ name?: string }>(
        `/rooms/${encodeURIComponent(id)}/state/m.room.name`,
      );
      name = state.data.name || name;
    } catch (error) {
      if (!(error instanceof HttpError && error.status === 404)) throw error;
    }
    return { id, name };
  }

  /** Pages backwards from the newest event until `stopTs`. Returns events oldest first. */
  async function fetchSince(roomId: string, stopTs: number) {
    const events: MatrixEvent[] = [];
    const members = new Map<string, string>();
    const filter = encodeURIComponent(JSON.stringify({ lazy_load_members: true }));
    const seen = new Set<string>();
    let from: string | undefined;
    for (;;) {
      const query = `dir=b&limit=100&filter=${filter}${from ? `&from=${encodeURIComponent(from)}` : ""}`;
      const { data } = await get<MessagesResponse>(
        `/rooms/${encodeURIComponent(roomId)}/messages?${query}`,
      );
      for (const member of data.state ?? []) {
        if (member.type === "m.room.member" && typeof member.content.displayname === "string") {
          members.set(member.state_key ?? member.sender, member.content.displayname);
        }
      }
      let reachedStop = false;
      for (const event of data.chunk) {
        if (event.origin_server_ts < stopTs) {
          reachedStop = true;
          break;
        }
        events.push(event);
      }
      if (reachedStop || !data.end) break;
      if (seen.has(data.end)) {
        // Some servers mark the start of history with an empty page and the same token.
        if (data.chunk.length === 0) break;
        throw new Error("Repeated Matrix pagination token");
      }
      seen.add(data.end);
      from = data.end;
    }
    events.sort((a, b) => a.origin_server_ts - b.origin_server_ts);
    return { events, members };
  }

  async function isRedacted(target: MessageRef): Promise<boolean> {
    try {
      const { data } = await get<MatrixEvent>(
        `/rooms/${encodeURIComponent(target.channelId)}/event/${encodeURIComponent(target.id)}`,
      );
      return data.unsigned?.redacted_because !== undefined;
    } catch (error) {
      if (error instanceof HttpError && error.status === 404) return false;
      throw error;
    }
  }

  return {
    id: config.id,
    category: "chat",
    async sync(store: SourceStore): Promise<SyncStats> {
      const stats = { messages: 0, edits: 0, deletions: 0, skipped: 0 };
      const backfillFrom =
        ctx.now().getTime() - (config.backfillDays ?? DEFAULT_BACKFILL_DAYS) * 86_400_000;

      for (const room of config.rooms) {
        const channel = await resolveChannel(room);
        const scope = `room:${channel.id}`;
        const cursor = store.getCursor(scope);
        const stopTs = cursor ? Number(cursor) - CURSOR_OVERLAP_MS : backfillFrom;
        const { events, members } = await fetchSince(channel.id, stopTs);

        const messages: Message[] = [];
        let encrypted = 0;
        for (const event of events) {
          if (event.type === "m.room.encrypted") encrypted++;
          if (excluded.has(event.sender)) continue;
          const message = toMessage(config.id, channel, event, members, config.maxBodyLength);
          if (message) messages.push(message);
        }
        store.upsertMessages(messages);
        stats.messages += messages.length;

        // Edits and redactions point at earlier events, so apply them after storing.
        for (const event of events) {
          if (event.unsigned?.redacted_because !== undefined && event.type === "m.room.message") {
            if (store.deleteMessage({ id: event.event_id, channelId: channel.id }))
              stats.deletions++;
            continue;
          }
          const relation = event.content["m.relates_to"];
          if (
            event.type === "m.room.message" &&
            !excluded.has(event.sender) &&
            relation?.rel_type === "m.replace" &&
            relation.event_id
          ) {
            // Anyone in a room can send an edit event; only the original author's count.
            const body = event.content["m.new_content"]?.body;
            const edited = store.editMessage(
              { id: relation.event_id, channelId: channel.id, authorId: event.sender },
              typeof body === "string" ? truncateBody(body, config.maxBodyLength) : null,
              new Date(event.origin_server_ts).toISOString(),
              event.event_id,
            );
            if (edited) stats.edits++;
          } else if (event.type === "m.room.redaction") {
            // Unauthorized redaction events can still appear in the timeline, so ask the
            // server whether the target was actually redacted before dropping it.
            const id = event.redacts ?? event.content.redacts;
            const target = id ? { id, channelId: channel.id } : undefined;
            if (target && store.hasMessageEvent(target) && (await isRedacted(target))) {
              if (store.deleteMessage(target)) stats.deletions++;
            }
          }
        }

        stats.skipped += encrypted;
        if (encrypted > 0) {
          ctx.log(
            `${room}: skipped ${encrypted} encrypted events (end-to-end encryption is not supported)`,
          );
        }
        ctx.log(`${room}: ${messages.length} messages`);

        const newest = events.at(-1)?.origin_server_ts;
        if (newest !== undefined && (!cursor || newest > Number(cursor))) {
          store.setCursor(scope, String(newest));
        }
      }
      return stats;
    },
  };
}

/** Converts a timeline event to a message; edits, redactions and other events yield undefined. */
export function toMessage(
  sourceId: string,
  channel: Channel,
  event: MatrixEvent,
  members: Map<string, string>,
  maxBodyLength?: number,
): Message | undefined {
  if (event.type !== "m.room.message" || event.unsigned?.redacted_because !== undefined)
    return undefined;
  const relation = event.content["m.relates_to"];
  if (relation?.rel_type === "m.replace") return undefined;

  const replyTo = relation?.["m.in_reply_to"]?.event_id ?? null;
  const body = typeof event.content.body === "string" ? event.content.body : null;
  const text = body !== null && replyTo ? stripReplyFallback(body) : body;
  const raw = { ...event, content: { ...event.content } };
  // A bundled replacement is a second copy of an edit which may later be redacted.
  const relations = event.unsigned?.["m.relations"];
  if (relations?.["m.replace"]) {
    const kept = { ...relations };
    delete kept["m.replace"];
    raw.unsigned = { ...event.unsigned, "m.relations": kept };
  }
  if (maxBodyLength !== undefined) {
    const replacement = raw.content["m.new_content"];
    if (replacement) raw.content["m.new_content"] = { ...replacement };
    for (const content of [raw.content, raw.content["m.new_content"]]) {
      if (!content) continue;
      for (const key of ["body", "formatted_body"] as const) {
        const value = content[key];
        if (typeof value === "string") content[key] = truncateBody(value, maxBodyLength);
      }
    }
  }
  return {
    sourceId,
    id: event.event_id,
    channelId: channel.id,
    channelName: channel.name,
    threadId: relation?.rel_type === "m.thread" ? (relation.event_id ?? null) : null,
    replyTo,
    authorId: event.sender,
    authorName: members.get(event.sender) ?? null,
    body: text === null ? null : truncateBody(text, maxBodyLength),
    url: `https://matrix.to/#/${encodeURIComponent(channel.id)}/${encodeURIComponent(event.event_id)}`,
    createdAt: new Date(event.origin_server_ts).toISOString(),
    raw,
  };
}

/** Removes the quoted "> <@user> ..." block that clients prepend to replies. */
export function stripReplyFallback(body: string): string {
  const lines = body.split("\n");
  let i = 0;
  while (i < lines.length && lines[i]!.startsWith(">")) i++;
  if (i === 0) return body;
  if (lines[i] === "") i++;
  return lines.slice(i).join("\n");
}
