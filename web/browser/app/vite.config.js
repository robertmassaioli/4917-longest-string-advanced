import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import { build } from "esbuild";
import { fileURLToPath } from "node:url";
import { resolve } from "node:path";

const backend = process.env.P18_API_TARGET ?? "http://127.0.0.1:8000";
const publicOrigin = process.env.P18_PUBLIC_ORIGIN ? new URL(process.env.P18_PUBLIC_ORIGIN) : undefined;
const protobufDirectory = resolve(fileURLToPath(new URL("../../../shared/generated/proto/longest_string/v1", import.meta.url)));
const backendAssets = [
  "/run-api.js",
  "/run-configuration.js",
  "/run-configuration-storage.js",
  "/protobuf-api.js",
  "/candidate-batch-planner.js",
  "/candidate-range.js",
  "/canonical-result.js",
  "/local-time-resolver.js",
  "/solve-config.js",
  "/run-schedule.js",
  "/cpu-worker-pool.js",
  "/upload-queue.js",
  "/assigned-unit-backend.js",
  "/evaluator-worker.js",
  "/prefix-replay-worker.js",
  "/prefix-replay-pool.js",
  "/wasm-completion-pool.js",
  "/wasm-completion-worker.js",
  "/wide-gpu-reduction.js",
  "/assigned-cpu-progress.js",
  "/solver.wgsl",
  "/solver-search.wgsl",
  "/solver-search-wide.wgsl",
  "/solver-search-wide-tiled.wgsl",
  "/machine.js",
  "/machine.wasm",
  "/wasm",
];

function localServiceProxy() {
  const proxy = {
    target: backend,
    changeOrigin: true,
    configure(server) {
      server.on("proxyReq", (request, incomingRequest) => {
        const forwardedHost = incomingRequest.headers["x-forwarded-host"] ?? incomingRequest.headers.host;
        const forwardedProto = incomingRequest.headers["x-forwarded-proto"];
        const isConfiguredPublicOrigin = publicOrigin && typeof forwardedHost === "string" &&
          forwardedHost.toLowerCase() === publicOrigin.host.toLowerCase() &&
          forwardedProto === publicOrigin.protocol.slice(0, -1);

        if (isConfiguredPublicOrigin) {
          request.setHeader("host", publicOrigin.host);
          request.setHeader("x-forwarded-host", publicOrigin.host);
          request.setHeader("x-forwarded-proto", publicOrigin.protocol.slice(0, -1));
          request.setHeader("origin", publicOrigin.origin);
        } else {
          request.setHeader("origin", backend);
        }
      });
    },
  };
  return Object.fromEntries(["/api", ...backendAssets].map(path => [path, proxy]));
}

// protoc-gen-js emits CommonJS. The Node service can import that file directly,
// but Vite's dev server serves this workspace file as ESM, where its default
// export does not exist. Bundle the generated module and google-protobuf into a
// browser ESM module at the Vite boundary.
function generatedProtobufEsm() {
  return {
    name: "generated-protobuf-esm",
    enforce: "pre",
    async load(id) {
      const modulePath = resolve(id.split("?", 1)[0]);
      if (!modulePath.startsWith(`${protobufDirectory}/`) || !modulePath.endsWith("_pb.js")) return null;
      const result = await build({
        entryPoints: [modulePath],
        bundle: true,
        format: "esm",
        platform: "browser",
        target: "es2022",
        write: false,
      });
      return result.outputFiles[0].text;
    },
  };
}

export default defineConfig({
  root: fileURLToPath(new URL(".", import.meta.url)),
  plugins: [generatedProtobufEsm(), react()],
  server: {
    host: "0.0.0.0",
    port: 5174,
    strictPort: true,
    allowedHosts: [".ngrok-free.app", ".rmdev.uk"],
    proxy: localServiceProxy(),
  },
});
