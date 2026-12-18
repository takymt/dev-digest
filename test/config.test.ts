import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vite-plus/test";
import { parseConfig } from "../src/config.ts";

const example: unknown = JSON.parse(readFileSync("config.example.json", "utf8"));

describe("parseConfig", () => {
  it("accepts the example and expands ~", () => {
    const config = parseConfig(example, "/tmp");
    expect(config.databasePath).toBe(join(homedir(), ".local/share/dev-digest/project-name.db"));
    expect(config.sources.map((source) => source.type)).toEqual(["forgejo", "matrix"]);
  });

  it("rejects unknown source types", () => {
    const config = {
      database: "x.db",
      sources: [{ id: "a", type: "gitlab", baseUrl: "https://x" }],
    };
    expect(() => parseConfig(config, "/tmp")).toThrow(/invalid config/);
  });

  it("allows domainless room IDs and source-specific limits", () => {
    const source = {
      id: "chat",
      type: "matrix",
      homeserver: "https://example.org",
      tokenEnv: "TOKEN",
      rooms: ["!abc-_1", "!room:example.org", "#alias:example.org"],
      excludeAuthors: ["@bot:example.org"],
      maxBodyLength: 0,
    };
    expect(parseConfig({ database: "x", sources: [source] }, "/tmp").sources).toEqual([source]);
    expect(() =>
      parseConfig({ database: "x", sources: [{ ...source, rooms: ["#alias"] }] }, "/tmp"),
    ).toThrow(/invalid config/);
  });

  it.each([
    { maxBodyLength: -1 },
    { maxBodyLength: 1.5 },
    { excludeAuthors: [""] },
    { excludeAuthors: "bot" },
  ])("rejects invalid source options %j", (options) => {
    const source = {
      id: "git",
      type: "forgejo",
      baseUrl: "https://example.org",
      repos: ["org/*"],
      ...options,
    };
    expect(() => parseConfig({ database: "x", sources: [source] }, "/tmp")).toThrow(
      /invalid config/,
    );
  });

  it("rejects duplicate source ids", () => {
    const source = { id: "a", type: "forgejo", baseUrl: "https://x", repos: ["o/*"] };
    expect(() => parseConfig({ database: "x.db", sources: [source, source] }, "/tmp")).toThrow(
      /duplicate source id/,
    );
  });

  it.each(["org", "org/", "org/*/x", "*/repo", "org/re*po"])("rejects repo selector %s", (repo) => {
    const source = { id: "a", type: "forgejo", baseUrl: "https://x", repos: [repo] };
    expect(() => parseConfig({ database: "x.db", sources: [source] }, "/tmp")).toThrow(
      /invalid config/,
    );
  });
});
