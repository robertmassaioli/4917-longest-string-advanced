import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { FileObjectStore } from "../../src/stores/file-object-store.ts";
import { validateObjectRef } from "../../../../coordinator/core/object-store.ts";

test("local object store is immutable, content addressed, and verifies every read", async context => {
  const directory = await mkdtemp(join(tmpdir(), "proposal18-objects-"));
  context.after(() => rm(directory, { recursive: true, force: true }));
  const store = new FileObjectStore(directory);
  const value = new TextEncoder().encode("immutable checkpoint bytes");
  const first = await store.put(value);
  const duplicate = await store.put(value);
  assert.deepEqual(duplicate, first);
  assert.deepEqual(Buffer.from(await store.read(first)), Buffer.from(value));
  const path = join(directory, first.sha256.slice(0, 2), first.sha256);
  await writeFile(path, "tampered");
  await assert.rejects(store.read(first), /length does not match/);
  await assert.rejects(store.put(value), /length does not match/);
  await writeFile(path, Buffer.alloc(value.byteLength));
  await assert.rejects(store.read(first), /SHA-256/);
  await assert.rejects(store.put(value), /SHA-256/);
});

test("object references and local object sizes are validated", async context => {
  const directory = await mkdtemp(join(tmpdir(), "proposal18-object-limits-"));
  context.after(() => rm(directory, { recursive: true, force: true }));
  const store = new FileObjectStore(directory, 8);
  await assert.rejects(store.put(new Uint8Array(9)), /limit/);
  assert.throws(() => validateObjectRef({ version: 1, sha256: "../".padEnd(64, "0"), length: 0 }), /invalid/);
  assert.throws(() => validateObjectRef({ version: 2, sha256: "a".repeat(64), length: 0 }), /invalid/);
  const ref = await store.put(new Uint8Array([1, 2]));
  await assert.rejects(store.read({ ...ref, length: 9 }), /limit/);
  const bytes = await readFile(join(directory, ref.sha256.slice(0, 2), ref.sha256));
  assert.deepEqual(bytes, Buffer.from([1, 2]));
});
