import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { GetObjectCommand, PutObjectCommand } from "@aws-sdk/client-s3";
import { S3WinnerReplayObjectStore } from "./s3-winner-replay-object-store.ts";

const sha = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
const ref = (bytes: Uint8Array) => ({ version: 1 as const, sha256: sha(bytes), length: bytes.byteLength });
const stream = async function* (chunks: Uint8Array[]) { for (const chunk of chunks) yield chunk; };
const interruptedStream = async function* (chunk: Uint8Array[]) { yield chunk; throw new Error("S3 response stream interrupted"); };

class FakeS3 {
  readonly objects = new Map<string, Uint8Array>();
  corrupt = false;
  omitLength = false;
  interrupted = false;
  async send(command: unknown): Promise<any> {
    if (command instanceof PutObjectCommand) {
      const input = command.input;
      const key = `${input.Bucket}/${input.Key}`;
      if (this.objects.has(key)) throw Object.assign(new Error("already exists"), { name: "PreconditionFailed", $metadata: { httpStatusCode: 412 } });
      this.objects.set(key, new Uint8Array(input.Body as Uint8Array)); return {};
    }
    assert.ok(command instanceof GetObjectCommand);
    const key = `${command.input.Bucket}/${command.input.Key}`;
    const bytes = this.objects.get(key); if (!bytes) throw Object.assign(new Error("missing"), { name: "NoSuchKey" });
    const data = this.corrupt ? new Uint8Array([...bytes, 0]) : bytes;
    return { ...(this.omitLength ? {} : { ContentLength: data.byteLength }), Body: this.interrupted ? interruptedStream(data.subarray(0, 3)) : stream([data.subarray(0, 3), data.subarray(3)]) };
  }
}

test("S3 checkpoint storage is content addressed, immutable and verifies duplicate objects", async () => {
  const client = new FakeS3(), objects = new S3WinnerReplayObjectStore({ client, bucket: "checkpoints" });
  const bytes = Buffer.from("checkpoint payload");
  assert.deepEqual(await objects.put(bytes), ref(bytes));
  assert.deepEqual(Buffer.from(await objects.read(ref(bytes))), bytes);
  assert.deepEqual(await objects.put(bytes), ref(bytes), "a duplicate key is read back and verified");
  client.corrupt = true;
  await assert.rejects(() => objects.put(bytes), /immutable SHA-256\/length verification/);
  await assert.rejects(() => objects.read(ref(bytes)), /immutable SHA-256\/length verification/);
});

test("S3 reads enforce the hard byte cap even when a stream omits ContentLength", async () => {
  const client = new FakeS3(), bytes = Buffer.from("abcdefg"), oversized = Buffer.from("abcdefgh"); client.omitLength = true;
  client.objects.set(`checkpoints/winner-replay/sha256/${sha(bytes).slice(0, 2)}/${sha(bytes)}`, oversized);
  const objects = new S3WinnerReplayObjectStore({ client, bucket: "checkpoints", maxBytes: 7 });
  await assert.rejects(() => objects.read(ref(bytes)), /exceeds byte limit/);
  await assert.rejects(() => objects.put(oversized), /hard S3 byte cap/);
});

test("interrupted S3 reads never return a partial checkpoint", async () => {
  const client = new FakeS3(), bytes = Buffer.from("checkpoint");
  client.objects.set(`checkpoints/winner-replay/sha256/${sha(bytes).slice(0, 2)}/${sha(bytes)}`, bytes);
  client.interrupted = true;
  const objects = new S3WinnerReplayObjectStore({ client, bucket: "checkpoints" });
  await assert.rejects(() => objects.read(ref(bytes)), /stream interrupted/);
});
