import { createHash, randomUUID } from "node:crypto";
import { link, mkdir, open, unlink, utimes } from "node:fs/promises";
import { readdirSync, statSync, unlinkSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { MAX_REPLAY_CHECKPOINT_BYTES } from "../replay/replay-limits.ts";
import { validateObjectRef, type ObjectRef, type ObjectStore } from "../../../../coordinator/core/object-store.ts";

function sha256(bytes: Uint8Array): string { return createHash("sha256").update(bytes).digest("hex"); }

/** Filesystem-backed immutable store. Final paths are digest-derived and published without replacement. */
export class FileObjectStore implements ObjectStore {
  readonly #root: string;
  readonly #maxBytes: number;

  constructor(root: string, maxBytes = MAX_REPLAY_CHECKPOINT_BYTES) {
    if (!Number.isSafeInteger(maxBytes) || maxBytes <= 0 || maxBytes > MAX_REPLAY_CHECKPOINT_BYTES) {
      throw new RangeError(`object store maxBytes must be from 1 to ${MAX_REPLAY_CHECKPOINT_BYTES}`);
    }
    this.#root = resolve(root);
    this.#maxBytes = maxBytes;
  }

  async put(bytes: Uint8Array): Promise<ObjectRef> {
    if (!(bytes instanceof Uint8Array) || bytes.byteLength > this.#maxBytes) {
      throw new RangeError(`object exceeds the ${this.#maxBytes}-byte store limit`);
    }
    const ref: ObjectRef = { version: 1, sha256: sha256(bytes), length: bytes.byteLength };
    const target = this.#path(ref);
    await mkdir(dirname(target), { recursive: true });
    const temporary = join(dirname(target), `.pending-${randomUUID()}`);
    let handle;
    try {
      handle = await open(temporary, "wx", 0o600);
      await handle.writeFile(bytes);
      await handle.sync();
      await handle.close();
      handle = undefined;
      try {
        await link(temporary, target); // Atomic, no-replace publication on the same filesystem.
        await unlink(temporary);
        const directory = await open(dirname(target), "r");
        try { await directory.sync(); } finally { await directory.close(); }
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
        await this.read(ref); // A digest path may only be reused after full integrity verification.
        // Reusing an object renews its age, so the unreferenced-object sweep's grace covers this put too.
        const now = new Date();
        await utimes(target, now, now);
      }
      return ref;
    } finally {
      if (handle) await handle.close().catch(() => undefined);
      await unlink(temporary).catch(() => undefined);
    }
  }

  async read(value: ObjectRef): Promise<Uint8Array> {
    const ref = validateObjectRef(value);
    if (ref.length > this.#maxBytes) throw new RangeError(`object reference exceeds the ${this.#maxBytes}-byte store limit`);
    const path = this.#path(ref);
    const handle = await open(path, "r");
    try {
      const metadata = await handle.stat();
      if (!metadata.isFile() || metadata.size !== ref.length) throw new Error("stored object length does not match its reference");
      const bytes = Buffer.allocUnsafe(ref.length);
      let offset = 0;
      while (offset < bytes.length) {
        const result = await handle.read(bytes, offset, bytes.length - offset, offset);
        if (result.bytesRead === 0) throw new Error("stored object was truncated during read");
        offset += result.bytesRead;
      }
      const extra = Buffer.allocUnsafe(1);
      if ((await handle.read(extra, 0, 1, ref.length)).bytesRead !== 0) throw new Error("stored object length changed during read");
      if (sha256(bytes) !== ref.sha256) throw new Error("stored object SHA-256 does not match its reference");
      return bytes;
    } finally { await handle.close(); }
  }

  /**
   * Delete objects, and abandoned temporary files, untouched for longer than
   * `olderThanMs` and not referenced (Proposal 046). Synchronous and bounded:
   * at most `limit` deletions per call.
   */
  sweepUnreferenced(isReferenced: (sha256: string) => boolean, olderThanMs: number, limit: number, nowMs = Date.now()):
      { scanned: number; deleted: number; deletedBytes: number } {
    const cutoff = nowMs - olderThanMs;
    let scanned = 0, deleted = 0, deletedBytes = 0;
    let shards: string[];
    try { shards = readdirSync(this.#root); } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return { scanned, deleted, deletedBytes };
      throw error;
    }
    for (const shard of shards) {
      if (!/^[0-9a-f]{2}$/.test(shard)) continue;
      for (const name of readdirSync(join(this.#root, shard))) {
        if (deleted >= limit) return { scanned, deleted, deletedBytes };
        const isObject = /^[0-9a-f]{64}$/.test(name) && name.startsWith(shard);
        if (!isObject && !name.startsWith(".pending-")) continue;
        const path = join(this.#root, shard, name);
        scanned++;
        let metadata;
        try { metadata = statSync(path); } catch { continue; }
        if (!metadata.isFile() || metadata.mtimeMs > cutoff) continue;
        if (isObject && isReferenced(name)) continue;
        try { unlinkSync(path); deleted++; deletedBytes += metadata.size; } catch { /* already gone */ }
      }
    }
    return { scanned, deleted, deletedBytes };
  }

  /** Objects and bytes held, for the storage report (Proposal 046). */
  usage(): { objects: number; bytes: number } {
    let objects = 0, bytes = 0;
    let shards: string[];
    try { shards = readdirSync(this.#root); } catch { return { objects, bytes }; }
    for (const shard of shards) {
      if (!/^[0-9a-f]{2}$/.test(shard)) continue;
      for (const name of readdirSync(join(this.#root, shard))) {
        try { const metadata = statSync(join(this.#root, shard, name)); if (metadata.isFile()) { objects++; bytes += metadata.size; } } catch { /* removed meanwhile */ }
      }
    }
    return { objects, bytes };
  }

  #path(value: ObjectRef): string {
    const ref = validateObjectRef(value);
    return join(this.#root, ref.sha256.slice(0, 2), ref.sha256);
  }
}
