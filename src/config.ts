import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, resolve } from "node:path";
import { Ajv } from "ajv";
import type { DevDigestConfig, Source } from "./config.gen.ts";

export type { DevDigestConfig, ForgejoSource, MatrixSource, Source } from "./config.gen.ts";

export const DEFAULT_BACKFILL_DAYS = 90;

export interface LoadedConfig {
  databasePath: string;
  sources: Source[];
}

const schema: unknown = JSON.parse(
  readFileSync(new URL("../schema/config.schema.json", import.meta.url), "utf8"),
);
const validate = new Ajv({ allErrors: true, strict: true }).compile<DevDigestConfig>(
  schema as object,
);

export function loadConfig(path: string): LoadedConfig {
  const absolute = resolve(path);
  let value: unknown;
  try {
    value = JSON.parse(readFileSync(absolute, "utf8"));
  } catch (error) {
    throw new Error(`cannot read config ${absolute}: ${(error as Error).message}`);
  }
  return parseConfig(value, dirname(absolute));
}

export function parseConfig(value: unknown, baseDir: string): LoadedConfig {
  if (!validate(value)) {
    const details = (validate.errors ?? [])
      .map((e) => `  ${e.instancePath || "/"} ${e.message ?? "is invalid"}`)
      .join("\n");
    throw new Error(`invalid config:\n${details}`);
  }

  const seen = new Set<string>();
  for (const source of value.sources) {
    if (seen.has(source.id)) throw new Error(`invalid config: duplicate source id "${source.id}"`);
    seen.add(source.id);
  }

  return {
    databasePath: resolvePath(value.database, baseDir),
    sources: value.sources,
  };
}

function resolvePath(path: string, baseDir: string): string {
  if (path === "~" || path.startsWith("~/")) return resolve(homedir(), path.slice(2));
  return isAbsolute(path) ? path : resolve(baseDir, path);
}
