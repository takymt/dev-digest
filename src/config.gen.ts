// Generated from schema/config.schema.json by `pnpm gen:types`. Do not edit.

export type Source = ForgejoSource | MatrixSource;
/**
 * Stable ID stored with every collected row. Keep it unchanged for the lifetime of the data.
 */
export type SourceId = string;
/**
 * Skip posts by these Forgejo logins or full Matrix user IDs.
 */
export type ExcludeAuthors = string[];
/**
 * Keep this many Unicode code points before appending a truncation notice. Omit for unlimited text.
 */
export type MaxBodyLength = number;
/**
 * How many days back the first sync reaches. Defaults to 90.
 */
export type BackfillDays = number;

/**
 * dev-digest configuration.
 */
export interface DevDigestConfig {
  $schema?: string;
  /**
   * SQLite database path. A leading ~ expands to the home directory; relative paths resolve from the config file.
   */
  database: string;
  /**
   * @minItems 1
   */
  sources: [Source, ...Source[]];
}
export interface ForgejoSource {
  id: SourceId;
  type: "forgejo";
  /**
   * Instance URL, e.g. https://codeberg.org
   */
  baseUrl: string;
  /**
   * Environment variable holding a read-only access token. Omit to read public data anonymously.
   */
  tokenEnv?: string;
  excludeAuthors?: ExcludeAuthors;
  maxBodyLength?: MaxBodyLength;
  /**
   * Repositories whose issues and pull requests are collected: owner/name, or owner/* for every repository of an organization or user.
   *
   * @minItems 1
   */
  repos: [string, ...string[]];
  backfillDays?: BackfillDays;
}
export interface MatrixSource {
  id: SourceId;
  type: "matrix";
  /**
   * Client-server API base URL of your homeserver, e.g. https://matrix.org
   */
  homeserver: string;
  /**
   * Environment variable holding the access token of an account that has joined the rooms.
   */
  tokenEnv: string;
  excludeAuthors?: ExcludeAuthors;
  maxBodyLength?: MaxBodyLength;
  /**
   * Room IDs (!id or !id:server) or aliases (#alias:server).
   *
   * @minItems 1
   */
  rooms: [string, ...string[]];
  backfillDays?: BackfillDays;
}
