import type { LoadedConfig } from "./config.ts";
import type { Store } from "./db.ts";
import type { HttpClient } from "./http.ts";
import type { SyncStats } from "./model.ts";
import { createSource } from "./sources/index.ts";

export interface SyncResult {
  sourceId: string;
  stats?: SyncStats;
  error?: string;
  ms: number;
}

/** Syncs each source in turn; one failing source does not stop the others. */
export async function syncAll(
  config: LoadedConfig,
  store: Store,
  deps: { http: HttpClient; env: Record<string, string | undefined>; log: (line: string) => void },
  only: string[] = [],
): Promise<SyncResult[]> {
  const unknown = only.filter((id) => !config.sources.some((source) => source.id === id));
  if (unknown.length > 0) throw new Error(`unknown source: ${unknown.join(", ")}`);

  const results: SyncResult[] = [];
  for (const sourceConfig of config.sources) {
    if (only.length > 0 && !only.includes(sourceConfig.id)) continue;
    const started = performance.now();
    const runId = store.startRun(sourceConfig.id);
    const log = (line: string) => deps.log(`[${sourceConfig.id}] ${line}`);
    try {
      const source = createSource(sourceConfig, {
        http: deps.http,
        env: deps.env,
        now: () => new Date(),
        log,
      });
      const stats = await source.sync(store.forSource(sourceConfig.id));
      store.finishRun(runId, { stats });
      results.push({ sourceId: sourceConfig.id, stats, ms: performance.now() - started });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      store.finishRun(runId, { error: message });
      results.push({ sourceId: sourceConfig.id, error: message, ms: performance.now() - started });
    }
  }
  return results;
}
