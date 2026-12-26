import { build } from "vite";
await build({
  configFile: false,
  build: {
    target: "node22",
    ssr: "src/node-server.ts",
    outDir: "build",
    emptyOutDir: false,
    rollupOptions: { output: { entryFileNames: "index-http.js" } },
  },
});
