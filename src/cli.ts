import { parseArgs } from "node:util";
import { loadConfig } from "./config.ts";
import { Store } from "./db.ts";
import { createHttpClient } from "./http.ts";
import { syncAll } from "./sync.ts";

const USAGE = `Usage: dev-digest sync [--config <path>] [--source <id>]...

  --config  Config file (default: $DEV_DIGEST_CONFIG, then ./config.json)
  --source  Sync only this source id; repeatable`;

async function main(argv: string[]): Promise<number> {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      config: { type: "string" },
      source: { type: "string", multiple: true },
      help: { type: "boolean", short: "h" },
    },
  });
  if (values.help || positionals[0] !== "sync" || positionals.length > 1) {
    console.error(USAGE);
    return values.help ? 0 : 2;
  }

  const config = loadConfig(values.config ?? process.env.DEV_DIGEST_CONFIG ?? "config.json");
  const store = new Store(config.databasePath);
  try {
    const results = await syncAll(
      config,
      store,
      { http: createHttpClient(), env: process.env, log: (line) => console.error(line) },
      values.source,
    );
    for (const result of results) {
      const seconds = (result.ms / 1000).toFixed(1);
      if (result.error) {
        console.error(`[${result.sourceId}] failed after ${seconds}s: ${result.error}`);
      } else {
        const counts = Object.entries(result.stats ?? {})
          .map(([key, value]) => `${key}=${value}`)
          .join(" ");
        console.error(`[${result.sourceId}] ok in ${seconds}s: ${counts}`);
      }
    }
    return results.some((result) => result.error) ? 1 : 0;
  } finally {
    store.close();
  }
}

main(process.argv.slice(2)).then(
  (code) => {
    process.exitCode = code;
  },
  (error: unknown) => {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  },
);
