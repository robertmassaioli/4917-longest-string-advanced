/** Immutable, content-addressed object identity shared across coordinator adapters. */
export interface ObjectRef {
  version: 1;
  sha256: string;
  length: number;
}

export interface ObjectStore {
  put(bytes: Uint8Array): Promise<ObjectRef>;
  read(ref: ObjectRef): Promise<Uint8Array>;
}

export function validateObjectRef(value: unknown): ObjectRef {
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw new TypeError("object reference must be an object");
  const ref = value as Record<string, unknown>;
  if (ref.version !== 1 || typeof ref.sha256 !== "string" || !/^[a-f0-9]{64}$/.test(ref.sha256) ||
      !Number.isSafeInteger(ref.length) || (ref.length as number) < 0) {
    throw new TypeError("object reference has an invalid version, SHA-256 digest, or byte length");
  }
  return { version: 1, sha256: ref.sha256, length: ref.length as number };
}
