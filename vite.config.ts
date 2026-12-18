import { defineConfig } from "vite-plus";

export default defineConfig({
  lint: {
    options: {
      typeAware: true,
      typeCheck: true,
    },
  },
  fmt: {
    printWidth: 100,
    ignorePatterns: ["src/config.gen.ts"],
  },
  test: {
    include: ["test/**/*.test.ts"],
  },
});
