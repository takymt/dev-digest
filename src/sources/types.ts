import type { SourceStore } from "../db.ts";
import type { HttpClient } from "../http.ts";
import type { SyncStats } from "../model.ts";

export interface SourceContext {
  http: HttpClient;
  env: Record<string, string | undefined>;
  now: () => Date;
  /** Progress notes. Never pass collected content here: only counts and identifiers. */
  log: (message: string) => void;
}

export interface Source {
  readonly id: string;
  readonly category: "git" | "chat";
  sync(store: SourceStore): Promise<SyncStats>;
}

/** Re-fetch this far behind a cursor so clock skew and late writes are never missed. */
export const CURSOR_OVERLAP_MS = 10 * 60 * 1000;

export function readToken(env: SourceContext["env"], name: string): string {
  const token = env[name];
  if (!token) throw new Error(`environment variable ${name} is not set`);
  return token;
}
