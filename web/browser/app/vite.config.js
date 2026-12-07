import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import { fileURLToPath } from "node:url";

const backend = process.env.P18_API_TARGET ?? "http://127.0.0.1:8000";
const backendAssets = [
  "/ui.js",
  "/candidate-range.js",
  "/canonical-result.js",
  "/local-time-resolver.js",
  "/solve-config.js",
  "/run-schedule.js",
  "/cpu-worker-pool.js",
  "/upload-queue.js",
  "/lease-renewal-controller.js",
  "/assigned-unit-backend.js",
  "/evaluator-worker.js",
  "/wasm-completion-pool.js",
  "/wasm-completion-worker.js",
  "/solver.wgsl",
  "/solver-search.wgsl",
  "/wasm",
];

function localServiceProxy() {
  const proxy = {
    target: backend,
    changeOrigin: true,
    configure(server) {
      server.on("proxyReq", request => request.setHeader("origin", backend));
    },
  };
  return Object.fromEntries(["/api", ...backendAssets].map(path => [path, proxy]));
}

export default defineConfig({
  root: fileURLToPath(new URL(".", import.meta.url)),
  plugins: [react()],
  server: {
    host: "0.0.0.0",
    port: 5174,
    strictPort: true,
    allowedHosts: [".ngrok-free.app"],
    proxy: localServiceProxy(),
  },
});
