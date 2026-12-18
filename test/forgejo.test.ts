import { describe, expect, it } from "vite-plus/test";
import { splitRepoSelectors } from "../src/sources/git/forgejo.ts";

describe("splitRepoSelectors", () => {
  it("drops repositories already covered by owner/*", () => {
    expect(splitRepoSelectors(["Org/*", "org/a", "other/b"])).toEqual({
      owners: ["Org"],
      repos: ["other/b"],
    });
  });
});
