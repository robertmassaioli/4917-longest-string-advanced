import { createHash } from "node:crypto";
import { GetObjectCommand, PutObjectCommand } from "@aws-sdk/client-s3";
import { validateObjectRef, type ObjectRef } from "../../coordinator/core/object-store.ts";
import type { WinnerReplayObjectStore } from "../../coordinator/core/winner-replay.ts";

export const MAX_REPLAY_OBJECT_BYTES = 32 * 1024 * 1024;
export interface S3ObjectClient { send(command: unknown): Promise<any>; }

async function boundedBytes(body: unknown, maximum: number): Promise<Uint8Array> {
  if (body instanceof Uint8Array) {
    if (body.byteLength > maximum) throw new RangeError("S3 replay object exceeds byte limit");
    return new Uint8Array(body);
  }
  const stream = body as AsyncIterable<Uint8Array> | undefined;
  if (!stream || typeof stream[Symbol.asyncIterator] !== "function") throw new TypeError("S3 replay object body is not a byte stream");
  const chunks: Uint8Array[] = []; let length = 0;
  for await (const chunk of stream) {
    if (!(chunk instanceof Uint8Array)) throw new TypeError("S3 replay object returned a non-byte chunk");
    length += chunk.byteLength;
    if (length > maximum) throw new RangeError("S3 replay object exceeds byte limit");
    chunks.push(chunk);
  }
  const bytes = new Uint8Array(length); let offset = 0;
  for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
  return bytes;
}
function reference(bytes: Uint8Array): ObjectRef {
  return { version: 1, sha256: createHash("sha256").update(bytes).digest("hex"), length: bytes.byteLength };
}
function verify(ref: ObjectRef, bytes: Uint8Array): void {
  if (ref.length !== bytes.byteLength || ref.sha256 !== createHash("sha256").update(bytes).digest("hex"))
    throw new Error("S3 replay object failed immutable SHA-256/length verification");
}
function keyFor(ref: ObjectRef): string { return `winner-replay/sha256/${ref.sha256.slice(0, 2)}/${ref.sha256}`; }

/** Content-addressed, immutable S3 checkpoint store. Every read and duplicate put is verified. */
export class S3WinnerReplayObjectStore implements WinnerReplayObjectStore {
  readonly #client: S3ObjectClient; readonly #bucket: string; readonly #maxBytes: number;
  constructor(options: { client: S3ObjectClient; bucket: string; maxBytes?: number }) {
    if (!options.bucket.trim()) throw new TypeError("checkpoint bucket is required");
    this.#client = options.client; this.#bucket = options.bucket; this.#maxBytes = options.maxBytes ?? MAX_REPLAY_OBJECT_BYTES;
    if (!Number.isSafeInteger(this.#maxBytes) || this.#maxBytes < 1 || this.#maxBytes > MAX_REPLAY_OBJECT_BYTES) throw new RangeError("S3 byte cap must be between 1 and 32 MiB");
  }
  async put(input: Uint8Array): Promise<ObjectRef> {
    if (!(input instanceof Uint8Array) || input.byteLength < 1 || input.byteLength > this.#maxBytes) throw new RangeError("checkpoint bytes must be non-empty and within the hard S3 byte cap");
    const bytes = new Uint8Array(input), ref = reference(bytes), key = keyFor(ref);
    try {
      await this.#client.send(new PutObjectCommand({ Bucket: this.#bucket, Key: key, Body: bytes, ContentLength: bytes.byteLength,
        ContentType: "application/octet-stream", IfNoneMatch: "*", Metadata: { sha256: ref.sha256, length: String(ref.length) } }));
    } catch (error) {
      const status = (error as any)?.$metadata?.httpStatusCode;
      const name = (error as any)?.name;
      if (!(status === 412 || name === "PreconditionFailed" || name === "ConditionalRequestConflict")) throw error;
      // Content address alone is not enough: verify any pre-existing object before reusing it.
      const existing = await this.read(ref);
      verify(ref, existing);
      if (existing.byteLength !== bytes.byteLength || !Buffer.from(existing).equals(Buffer.from(bytes))) throw new Error("duplicate immutable S3 key contains different bytes");
    }
    return ref;
  }
  async read(value: ObjectRef): Promise<Uint8Array> {
    const ref = validateObjectRef(value);
    if (ref.length > this.#maxBytes) throw new RangeError("checkpoint reference exceeds the hard S3 byte cap");
    const result = await this.#client.send(new GetObjectCommand({ Bucket: this.#bucket, Key: keyFor(ref) }));
    if (result.ContentLength !== undefined && result.ContentLength > this.#maxBytes) throw new RangeError("S3 replay object exceeds byte limit");
    const bytes = await boundedBytes(result.Body, this.#maxBytes);
    verify(ref, bytes);
    return bytes;
  }
}
