import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

/** Resolve adjacent packaged assets from the loaded bundle, never from process.cwd(). */
export function lambdaArtifactPaths(moduleUrl: string, executable: string) {
  if (!/^[A-Za-z0-9._-]+$/.test(executable) || executable === "." || executable === "..") throw new TypeError("native artifact name must be a basename");
  const root = dirname(fileURLToPath(moduleUrl));
  return { root, manifestPath: resolve(root, "native", "artifact-manifest.json"), executablePath: resolve(root, "native", executable) };
}
