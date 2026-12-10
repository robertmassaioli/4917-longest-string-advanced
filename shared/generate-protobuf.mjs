import { execFileSync } from "node:child_process";
import { mkdir, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import protocGenJs from "protoc-gen-js";

const root = dirname(fileURLToPath(import.meta.url));
const protocVersion = execFileSync("protoc", ["--version"], { encoding: "utf8" }).trim();
if (protocVersion !== "libprotoc 36.2") throw new Error(`Expected protoc 36.2, found ${protocVersion}`);
const sources = ["transport.proto", "runs.proto"].map(name => join(root, "proto/longest_string/v1", name));
const output = join(root, "generated/proto");
const temp = `${output}-tmp`;
await rm(temp, { recursive: true, force: true });
await mkdir(temp, { recursive: true });
execFileSync("protoc", [
  `--plugin=protoc-gen-js=${protocGenJs}`,
  `--proto_path=${join(root, "proto")}`,
  `--js_out=import_style=commonjs,binary:${temp}`,
  ...sources,
], { stdio: "inherit" });
await rm(output, { recursive: true, force: true });
await mkdir(dirname(output), { recursive: true });
await rename(temp, output);
await writeFile(join(output, "package.json"), '{"type":"commonjs"}\n');
console.log(`Generated Protobuf JS in ${resolve(output)} using protoc ${protocVersion}`);
