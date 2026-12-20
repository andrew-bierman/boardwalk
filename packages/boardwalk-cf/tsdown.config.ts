import { defineConfig } from "tsdown";

export default defineConfig({
  entry: {
    index: "src/index.ts",
    do: "src/do/board-do.ts",
    sync: "src/sync/index.ts",
  },
  format: "esm",
  dts: true,
  clean: true,
  fixedExtension: false,
  deps: {
    neverBundle: ["cloudflare:workers"],
  },
});
