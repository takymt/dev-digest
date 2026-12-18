import type { Source as SourceConfig } from "../config.ts";
import { createMatrixSource } from "./chat/matrix.ts";
import { createForgejoSource } from "./git/forgejo.ts";
import type { Source, SourceContext } from "./types.ts";

export function createSource(config: SourceConfig, ctx: SourceContext): Source {
  switch (config.type) {
    case "forgejo":
      return createForgejoSource(config, ctx);
    case "matrix":
      return createMatrixSource(config, ctx);
  }
}
