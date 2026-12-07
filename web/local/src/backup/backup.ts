import { createHash, randomUUID } from "node:crypto";
import Database from "better-sqlite3";
import { createReadStream } from "node:fs";
import { access, copyFile, mkdir, open, readFile, rename, rm, writeFile } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { FileObjectStore } from "../stores/file-object-store.ts";
import { validateObjectRef, type ObjectRef } from "../../../../coordinator/core/object-store.ts";

const FORMAT_VERSION = 1;
const SCHEMA_VERSION = 1;
const PAGE_SIZE = 128;
const MAX_OBJECT_INDEX_LINE_BYTES = 4096;
const HASH = /^[a-f0-9]{64}$/;

type EvaluatorIdentity = { semanticsRevision: string; buildId: string };
interface BackupManifest {
  format: string;
  formatVersion: number;
  schemaVersion: number;
  createdAt: string;
  database: { path: string; sha256: string; size: number };
  objectIndex: { path: string; sha256: string; size: number; count: number };
  evaluators: EvaluatorIdentity[];
  excluded: string[];
}

export interface LocalBackupPaths { databasePath: string; objectDirectory: string }

function sha256(bytes: Uint8Array): string { return createHash("sha256").update(bytes).digest("hex"); }

async function digestFile(path: string): Promise<{ sha256: string; size: number }> {
  const hash = createHash("sha256");
  let size = 0;
  for await (const chunk of createReadStream(path)) { hash.update(chunk); size += chunk.length; }
  return { sha256: hash.digest("hex"), size };
}

async function pathExists(path: string): Promise<boolean> {
  try { await access(path); return true; } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}

function openKnownSchema(path: string): Database.Database {
  const db = new Database(path, { readonly: true, fileMustExist: true });
  try {
    const table = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='replay_jobs'").get();
    if (!table) throw new Error("unsupported local database schema: replay_jobs table is missing");
    const columns = new Set((db.prepare("PRAGMA table_info(replay_jobs)").all() as Array<{ name: string }>).map(c => c.name));
    for (const name of ["replay_id", "checkpoint", "checkpoint_ref_json", "checkpoint_revision"]) {
      if (!columns.has(name)) throw new Error(`unsupported local database schema: replay_jobs.${name} is missing`);
    }
    return db;
  } catch (error) { db.close(); throw error; }
}

function checkIntegrity(db: Database.Database): void {
  const rows = db.pragma("integrity_check") as Array<{ integrity_check: string }>;
  if (rows.length !== 1 || rows[0].integrity_check !== "ok") throw new Error("SQLite integrity check failed");
  const foreignKeys = db.pragma("foreign_key_check") as Array<Record<string, unknown>>;
  if (foreignKeys.length !== 0) throw new Error("SQLite foreign key check failed");
}

function parseRef(raw: string): ObjectRef {
  let value: unknown;
  try { value = JSON.parse(raw); } catch { throw new Error("database contains an invalid checkpoint object reference"); }
  return validateObjectRef(value);
}

async function syncDirectory(path: string): Promise<void> {
  const handle = await open(path, "r");
  try { await handle.sync(); } finally { await handle.close(); }
}

async function writeDurably(path: string, bytes: Uint8Array): Promise<void> {
  const handle = await open(path, "wx", 0o600);
  try { await handle.writeFile(bytes); await handle.sync(); } finally { await handle.close(); }
}

async function publishDirectory(staging: string, destination: string): Promise<void> {
  await rename(staging, destination);
  await syncDirectory(dirname(destination));
}

async function makeBackupContents(databasePath: string, objectDirectory: string, root: string): Promise<BackupManifest> {
  const source = openKnownSchema(databasePath);
  let snapshot: Database.Database | undefined;
  try {
    checkIntegrity(source);
    const databaseFile = join(root, "database.sqlite");
    await source.backup(databaseFile);
    const databaseHandle = await open(databaseFile, "r+");
    try { await databaseHandle.sync(); } finally { await databaseHandle.close(); }
    snapshot = openKnownSchema(databaseFile);
    checkIntegrity(snapshot);
    const objectRoot = join(root, "objects");
    await mkdir(objectRoot, { recursive: true });
    const indexPath = join(root, "objects.ndjson");
    const indexHandle = await open(indexPath, "wx", 0o600);
    const store = new FileObjectStore(objectDirectory);
    const refs = snapshot.prepare(`SELECT DISTINCT checkpoint_ref_json AS ref
      FROM replay_jobs WHERE checkpoint_ref_json IS NOT NULL ORDER BY checkpoint_ref_json LIMIT ? OFFSET ?`);
    let offset = 0;
    let count = 0;
    const indexHash = createHash("sha256");
    let indexSize = 0;
    try {
      for (;;) {
        const rows = refs.all(PAGE_SIZE, offset) as Array<{ ref: string }>;
        if (rows.length === 0) break;
        for (const row of rows) {
          const ref = parseRef(row.ref);
          const bytes = await store.read(ref);
          const relative = `objects/${ref.sha256.slice(0, 2)}/${ref.sha256}`;
          const destination = join(root, relative);
          await mkdir(dirname(destination), { recursive: true });
          await writeDurably(destination, bytes);
          await syncDirectory(dirname(destination));
          await syncDirectory(objectRoot);
          const line = `${JSON.stringify({ ...ref, path: relative })}\n`;
          const encoded = Buffer.from(line);
          await indexHandle.write(encoded);
          indexHash.update(encoded);
          indexSize += encoded.length;
          count++;
        }
        offset += rows.length;
      }
      await indexHandle.sync();
    } finally { await indexHandle.close(); }

    const databaseMetadata = await digestFile(databaseFile);
    const campaignRows = (snapshot.prepare(`SELECT DISTINCT semantics_revision, build_id FROM campaigns
      ORDER BY semantics_revision, build_id`).all() as Array<{ semantics_revision: string; build_id: string }>)
      .map(row => ({ semanticsRevision: row.semantics_revision, buildId: row.build_id }));
    return {
      format: "p18-local-backup", formatVersion: FORMAT_VERSION, schemaVersion: SCHEMA_VERSION,
      createdAt: new Date().toISOString(),
      database: { path: "database.sqlite", ...databaseMetadata },
      objectIndex: { path: "objects.ndjson", sha256: indexHash.digest("hex"), size: indexSize, count },
      evaluators: campaignRows,
      excluded: ["runtime binaries", "browser assets", "secrets"],
    };
  } finally { snapshot?.close(); source.close(); }
}

/** Create an atomic, self-contained local database and referenced checkpoint backup. */
export async function createLocalBackup(options: {
  databasePath: string; objectDirectory: string; destination: string;
}): Promise<{ directory: string }> {
  const destination = resolve(options.destination);
  if (await pathExists(destination)) throw new Error("backup destination already exists");
  const parent = dirname(destination);
  await mkdir(parent, { recursive: true });
  const staging = join(parent, `.${basename(destination)}.pending-${randomUUID()}`);
  await mkdir(staging, { mode: 0o700 });
  try {
    const manifest = await makeBackupContents(resolve(options.databasePath), resolve(options.objectDirectory), staging);
    await writeDurably(join(staging, "manifest.json"), Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`));
    await syncDirectory(staging);
    if (await pathExists(destination)) throw new Error("backup destination already exists");
    await publishDirectory(staging, destination);
    return { directory: destination };
  } catch (error) { await rm(staging, { recursive: true, force: true }); throw error; }
}

async function readAndValidateManifest(directory: string): Promise<BackupManifest> {
  let manifest: BackupManifest;
  try { manifest = JSON.parse(await readFile(join(directory, "manifest.json"), "utf8")) as BackupManifest; }
  catch { throw new Error("backup manifest is missing or invalid"); }
  if (manifest.format !== "p18-local-backup") throw new Error("unknown backup format");
  if (manifest.formatVersion !== FORMAT_VERSION || manifest.schemaVersion !== SCHEMA_VERSION) throw new Error("unknown backup or schema version");
  if (manifest.database?.path !== "database.sqlite" || manifest.objectIndex?.path !== "objects.ndjson") throw new Error("invalid backup manifest paths");
  if (!HASH.test(manifest.database.sha256) || !HASH.test(manifest.objectIndex.sha256) || !Number.isSafeInteger(manifest.database.size) || !Number.isSafeInteger(manifest.objectIndex.size) || !Number.isSafeInteger(manifest.objectIndex.count)) throw new Error("invalid backup manifest metadata");
  const databaseMetadata = await digestFile(join(directory, manifest.database.path));
  if (databaseMetadata.sha256 !== manifest.database.sha256 || databaseMetadata.size !== manifest.database.size) throw new Error("backup database digest or size mismatch");
  const indexMetadata = await digestFile(join(directory, manifest.objectIndex.path));
  if (indexMetadata.sha256 !== manifest.objectIndex.sha256 || indexMetadata.size !== manifest.objectIndex.size) throw new Error("backup object index digest or size mismatch");
  return manifest;
}

async function verifyContents(directory: string): Promise<BackupManifest> {
  const root = resolve(directory);
  const manifest = await readAndValidateManifest(root);
  const db = openKnownSchema(join(root, "database.sqlite"));
  try {
    checkIntegrity(db);
    const expected = db.prepare(`SELECT DISTINCT checkpoint_ref_json AS ref FROM replay_jobs
      WHERE checkpoint_ref_json IS NOT NULL ORDER BY checkpoint_ref_json`);
    const refs = expected.iterate() as Iterable<{ ref: string }>;
    const indexText = createReadStream(join(root, "objects.ndjson"), { encoding: "utf8" });
    let indexCount = 0;
    let expectedIterator = refs[Symbol.iterator]();
    let expectedRow = expectedIterator.next();
    let pending = "";
    const objectStore = new FileObjectStore(join(root, "objects"));
    for await (const chunk of indexText) {
      pending += chunk;
      let newline;
      while ((newline = pending.indexOf("\n")) >= 0) {
        const line = pending.slice(0, newline); pending = pending.slice(newline + 1);
        if (!line) continue;
        if (Buffer.byteLength(line, "utf8") > MAX_OBJECT_INDEX_LINE_BYTES) throw new Error("object index line exceeds maximum length");
        let item: ObjectRef & { path?: string };
        try { item = JSON.parse(line) as ObjectRef & { path?: string }; } catch { throw new Error("invalid object index entry"); }
        const ref = validateObjectRef(item);
        if (item.path !== `objects/${ref.sha256.slice(0, 2)}/${ref.sha256}`) throw new Error("invalid object index path");
        if (expectedRow.done || JSON.stringify(parseRef(expectedRow.value.ref)) !== JSON.stringify(ref)) throw new Error("object index does not match database references");
        expectedRow = expectedIterator.next();
        await objectStore.read(ref);
        indexCount++;
      }
      if (Buffer.byteLength(pending, "utf8") > MAX_OBJECT_INDEX_LINE_BYTES) throw new Error("object index line exceeds maximum length");
    }
    if (pending.length !== 0) throw new Error("truncated object index");
    if (!expectedRow.done || indexCount !== manifest.objectIndex.count) throw new Error("object index does not cover database references");
    return manifest;
  } finally { db.close(); }
}

/** Verify a backup without opening the local runtime or running migrations. */
export async function verifyLocalBackup(options: { directory: string }): Promise<{ valid: true; directory: string; objectCount: number }> {
  const manifest = await verifyContents(options.directory);
  return { valid: true, directory: resolve(options.directory), objectCount: manifest.objectIndex.count };
}

/** Restore to a new database path, publishing database and immutable objects only after verification. */
export async function restoreLocalBackup(options: { directory: string; destination: string }): Promise<LocalBackupPaths> {
  const backup = resolve(options.directory);
  const manifest = await verifyContents(backup);
  const destination = resolve(options.destination);
  if (await pathExists(destination)) throw new Error("restore destination already exists");
  const parent = dirname(destination);
  await mkdir(parent, { recursive: true });
  const stage = join(parent, `.${basename(destination)}.pending-${randomUUID()}`);
  const stageDatabase = join(stage, "database.sqlite");
  const stageObjects = join(stage, "objects");
  try {
    await mkdir(stage, { recursive: true, mode: 0o700 });
    await mkdir(stageObjects, { recursive: true, mode: 0o700 });
    await copyFile(join(backup, "database.sqlite"), stageDatabase);
    const databaseHandle = await open(stageDatabase, "r+");
    try { await databaseHandle.sync(); } finally { await databaseHandle.close(); }
    const copiedDatabase = await digestFile(stageDatabase);
    if (copiedDatabase.sha256 !== manifest.database.sha256 || copiedDatabase.size !== manifest.database.size) throw new Error("restored database copy failed verification");
    const index = createReadStream(join(backup, "objects.ndjson"), { encoding: "utf8" });
    let pending = "";
    for await (const chunk of index) {
      pending += chunk;
      let newline;
      while ((newline = pending.indexOf("\n")) >= 0) {
        const line = pending.slice(0, newline); pending = pending.slice(newline + 1);
        if (!line) continue;
        if (Buffer.byteLength(line, "utf8") > MAX_OBJECT_INDEX_LINE_BYTES) throw new Error("object index line exceeds maximum length");
        const item = JSON.parse(line) as ObjectRef;
        const ref = validateObjectRef(item);
        const bytes = await new FileObjectStore(join(backup, "objects")).read(ref);
        const target = join(stageObjects, ref.sha256.slice(0, 2), ref.sha256);
        await mkdir(dirname(target), { recursive: true });
        await writeDurably(target, bytes);
        await syncDirectory(dirname(target));
        await syncDirectory(stageObjects);
      }
      if (Buffer.byteLength(pending, "utf8") > MAX_OBJECT_INDEX_LINE_BYTES) throw new Error("object index line exceeds maximum length");
    }
    if (pending) throw new Error("truncated object index");
    const restored = openKnownSchema(stageDatabase);
    try { checkIntegrity(restored); } finally { restored.close(); }
    const stageStore = new FileObjectStore(stageObjects);
    const db = openKnownSchema(stageDatabase);
    try {
      const rows = db.prepare("SELECT DISTINCT checkpoint_ref_json AS ref FROM replay_jobs WHERE checkpoint_ref_json IS NOT NULL").all() as Array<{ ref: string }>;
      for (const row of rows) await stageStore.read(parseRef(row.ref));
    } finally { db.close(); }
    if (await pathExists(destination)) throw new Error("restore destination already exists");
    await syncDirectory(stage);
    await rename(stage, destination);
    await syncDirectory(parent);
    return { databasePath: join(destination, "database.sqlite"), objectDirectory: join(destination, "objects") };
  } catch (error) {
    await rm(stage, { force: true }); await rm(stageObjects, { recursive: true, force: true });
    throw error;
  }
}
