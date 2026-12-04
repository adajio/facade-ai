import { createHash, randomUUID } from "node:crypto";
import { addAbortSignal } from "node:stream";
import { setTimeout as delay } from "node:timers/promises";
import type { Readable } from "node:stream";
import type { Pool, PoolClient } from "pg";
import { lockOrganization, lockProjectScopes, transaction } from "../access/commands.js";
import { parseWordPackage } from "../formats/office.js";
import { inputLimit } from "../formats/model.js";
import { confirmedWordPackageMime } from "../imports/policy.js";
import { queueArchive } from "../imports/archive-queue.js";
import { importScratchUnwrittenBytes } from "../imports/reserve.js";
import {
  freeBytes, MAX_RECEIPT_BYTES, MIN_S3_PART_SIZE, PART_BUFFER_BUDGET, partsStream, removeParts, verifyOriginal, verifyPart,
  withVerifiedPart,
} from "./blob.js";
import type { IntakeStorage } from "./blob.js";
import { conflict, IntakeError, invalid, notFound } from "./errors.js";
import { appendIntakeEvent, closeEmptyHold, createHold, lockIntakeProject } from "./gate.js";
import { checksum, parseMediaType, parsePath, parseScopeIds, parseSize, uuid } from "./inputs.js";
import { lockReceipt } from "./receipts.js";
import { acceptManifestInput } from "./manifest.js";
import type { ReceiptContext } from "./receipts.js";

type Queryable = Pool | PoolClient;
export type UploadContext = { projectId: string; uploadId: string };
type UploadStatus = "uploading" | "complete" | "cancelled" | "expired";

type UploadRow = {
  id: string;
  receipt_id: string;
  project_id: string;
  occurrence_id: string;
  hold_id: string | null;
  replaces_version_id: string | null;
  state: UploadStatus;
  size: string;
  sha256: string;
  part_size: number;
  declaration_hash: string;
  expires_at: Date;
  expired: boolean;
  prepared_object_key: string | null;
  prepared_media_type: string | null;
  finalize_actor_id: string | null;
  finalize_after: Date | null;
  finalize_error: string | null;
  s3_multipart: boolean;
  s3_upload_id: string | null;
};

type Part = { number: number; offset: number; length: number; sha256: string };
type StoredPart = Part & { s3Etag: string | null };
export type DeclareOriginalInput = ReceiptContext & {
  uploadId?: string;
  manifestItemId?: string;
  relativePath: string;
  size: number;
  sha256: string;
  mediaType?: string;
  scopeIds?: string[];
  replacesVersionId?: string;
  parentOccurrenceId?: string;
  importId?: string;
  browserUpload?: boolean;
};

export function normalizeDeclaration(input: DeclareOriginalInput) {
  return {
    receiptId: uuid(input.receiptId),
    projectId: uuid(input.projectId),
    relativePath: parsePath(input.relativePath),
    size: parseSize(input.size),
    sha256: checksum(input.sha256),
    mediaType: parseMediaType(input.mediaType),
    scopeIds: parseScopeIds(input.scopeIds),
    replacesVersionId: input.replacesVersionId == null ? null : uuid(input.replacesVersionId),
    parentOccurrenceId: input.parentOccurrenceId == null ? null : uuid(input.parentOccurrenceId),
    importId: input.importId == null ? null : uuid(input.importId),
  };
}

export async function lockDiskReservations(tx: PoolClient): Promise<void> {
  await tx.query("SELECT pg_advisory_xact_lock(hashtextextended('intake/disk', 0))");
}

export async function intakeUnwrittenBytes(tx: PoolClient): Promise<bigint> {
  const { rows: [{ bytes }] } = await tx.query<{ bytes: string }>(
    `SELECT COALESCE(SUM(2 * u.size - COALESCE(p.bytes, 0)), 0) AS bytes
       FROM intake_uploads u LEFT JOIN (
          SELECT upload_id, SUM(length) AS bytes FROM intake_parts GROUP BY upload_id
       ) p ON p.upload_id = u.id WHERE u.state = 'uploading' AND NOT u.s3_multipart`,
  );
  return BigInt(bytes);
}

type Declaration = ReturnType<typeof normalizeDeclaration>;

async function checkProvenance(tx: PoolClient, input: Declaration): Promise<string | null> {
  let importId = input.importId;
  if (input.parentOccurrenceId) {
    const { rows: [parent] } = await tx.query<{ import_id: string | null; inventory_pending: boolean }>(
      "SELECT import_id, inventory_pending FROM intake_occurrences WHERE id = $1 AND receipt_id = $2 AND state = 'accepted'",
      [input.parentOccurrenceId, input.receiptId],
    );
    if (!parent) notFound();
    if (!parent.inventory_pending) conflict("container_closed", "Container inventory is already closed");
    if (importId !== null && importId !== parent.import_id) invalid("import_mismatch", "Child must inherit the container import");
    importId = parent.import_id;
  } else if (importId) {
    const { rows: [entry] } = await tx.query<{ state: string }>(
      "SELECT state FROM intake_imports WHERE id = $1 AND receipt_id = $2",
      [importId, input.receiptId],
    );
    if (!entry) notFound();
    if (entry.state !== "running") conflict("import_not_running", "Import is not running");
  }
  if (input.replacesVersionId) {
    const { rowCount } = await tx.query(
      "SELECT 1 FROM intake_document_versions WHERE id = $1 AND project_id = $2",
      [input.replacesVersionId, input.projectId],
    );
    if (!rowCount) notFound();
  }
  return importId;
}

export async function declareOriginal(tx: PoolClient, storage: IntakeStorage, input: DeclareOriginalInput) {
  const declaration = normalizeDeclaration(input);
  const { projectId, receiptId, parentOccurrenceId, scopeIds, replacesVersionId, relativePath, mediaType, size, sha256 } = declaration;
  const uploadId = input.uploadId ? uuid(input.uploadId) : randomUUID();
  const declarationHash = createHash("sha256").update(JSON.stringify(declaration)).digest("hex");
  await lockIntakeProject(tx, projectId);
  await lockProjectScopes(tx, projectId, scopeIds);
  const receipt = await lockReceipt(tx, declaration);
  const previous = await readUpload(tx, { projectId, uploadId });
  if (previous) {
    if (previous.declaration_hash !== declarationHash) conflict("upload_declaration_mismatch", "Upload identifier is already in use");
    return await uploadView(tx, previous);
  }
  if (!parentOccurrenceId && !declaration.importId && receipt.sealed_at) {
    conflict("receipt_sealed", "Receipt no longer accepts new inputs");
  }
  if (!parentOccurrenceId && !declaration.importId && receipt.manifest_mode && !input.manifestItemId) {
    conflict("manifest_item_required", "Объявите файл в составе поступления.");
  }
  const importId = await checkProvenance(tx, declaration);
  if (!parentOccurrenceId) {
    const { rows: [{ bytes }] } = await tx.query<{ bytes: string }>(
      `SELECT COALESCE(SUM(u.size), 0) AS bytes FROM intake_uploads u
         JOIN intake_occurrences o ON o.id = u.occurrence_id WHERE u.receipt_id = $1
          AND o.parent_occurrence_id IS NULL AND u.state IN ('uploading', 'complete')`,
      [receiptId],
    );
    if (Number(bytes) + size > MAX_RECEIPT_BYTES) {
      throw new IntakeError(413, "receipt_size_limit", "Receipt exceeds the byte limit");
    }
  }
  // Existing local uploads and installations configured below S3's minimum keep their protocol.
  const s3Multipart = input.browserUpload === true && storage.partSize >= MIN_S3_PART_SIZE;
  if (!s3Multipart) {
    await lockDiskReservations(tx);
    const { rows: [{ present }] } = await tx.query<{ present: boolean }>(
      "SELECT to_regclass('import_scratch_reservations') IS NOT NULL AS present",
    );
    const scratch = present ? await importScratchUnwrittenBytes(tx) : 0n;
    const unwritten = await intakeUnwrittenBytes(tx);
    // Read outstanding reservations before sampling physical free bytes.
    const free = await freeBytes(storage);
    if (free < BigInt(storage.diskGuardBytes) + 2n * BigInt(size) + unwritten + scratch) {
      throw new IntakeError(429, "intake_disk_reserve", "Disk capacity is temporarily reserved");
    }
  }
  const hold = importId || parentOccurrenceId
    ? null
    : await createHold(tx, { projectId, receiptId, source: "upload", sourceId: uploadId, scopeIds });
  const { rows: [{ id: occurrenceId }] } = await tx.query<{ id: string }>(
    `INSERT INTO intake_occurrences (project_id, receipt_id, parent_occurrence_id, import_id, relative_path, declared_media_type)
     VALUES ($1, $2, $3, $4, $5, $6) RETURNING id`,
    [projectId, receiptId, parentOccurrenceId, importId, relativePath, mediaType],
  );
  const { rows: [upload] } = await tx.query<UploadRow>(
    `INSERT INTO intake_uploads (id, project_id, receipt_id, occurrence_id, hold_id, replaces_version_id,
         size, sha256, part_size, declaration_hash, expires_at, s3_multipart)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, now() + $11 * interval '1 second', $12)
     RETURNING *`,
    [uploadId, projectId, receiptId, occurrenceId, hold?.id ?? null, replacesVersionId, size, sha256, storage.partSize,
      declarationHash, storage.ttlSeconds, s3Multipart],
  );
  await appendIntakeEvent(tx, projectId, receiptId, "intake.upload_declared", { uploadId, occurrenceId });
  return await uploadView(tx, upload);
}

async function readUpload(db: Queryable, input: UploadContext): Promise<UploadRow | undefined> {
  const { rows: [row] } = await db.query<UploadRow>(
    "SELECT u.*, u.expires_at <= statement_timestamp() AS expired FROM intake_uploads u WHERE id = $1 AND project_id = $2",
    [input.uploadId, input.projectId],
  );
  return row;
}

async function readParts(db: Queryable, uploadId: string): Promise<StoredPart[]> {
  const { rows } = await db.query<Omit<StoredPart, "offset"> & { offset: string }>(
    `SELECT number, byte_offset AS "offset", length, sha256, s3_etag AS "s3Etag"
       FROM intake_parts WHERE upload_id = $1 ORDER BY number`,
    [uploadId],
  );
  return rows.map((row) => ({ ...row, offset: Number(row.offset) }));
}

async function uploadView(db: Queryable, upload: UploadRow) {
  const parts = await readParts(db, upload.id);
  return {
    receiptId: upload.receipt_id,
    occurrenceId: upload.occurrence_id,
    uploadId: upload.id,
    holdId: upload.hold_id,
    status: upload.state,
    backgroundFinalization: true,
    finalization: upload.state === "uploading" && !upload.expired && upload.finalize_actor_id
      ? upload.finalize_error ? upload.finalize_after ? "waiting" : "failed" : "queued"
      : null,
    size: Number(upload.size),
    sha256: upload.sha256,
    partSize: upload.part_size,
    parallelParts: upload.s3_multipart ? Math.max(1, Math.min(4, Math.floor(PART_BUFFER_BUDGET / upload.part_size))) : 1,
    expiresAt: upload.expires_at,
    parts: parts.map(({ number, offset, length, sha256 }) => ({ number, offset, length, sha256 })),
    confirmedBytes: parts.reduce((total, part) => total + part.length, 0),
  };
}

export async function getUpload(db: Queryable, input: UploadContext) {
  const upload = await readUpload(db, input);
  if (!upload) notFound();
  return await uploadView(db, upload);
}

const uploadLock = "hashtextextended('intake/upload/' || $1::text, 0)";
const partLock = "hashtextextended('intake/part/' || $1::text || '/' || $2::text, 0)";
const partStorageTimeout = 180_000;

type UploadOperation<T> = (tx: PoolClient, signal: AbortSignal) => Promise<T>;

async function waitForUploadLock<T>(db: Pool, uploadId: string, action: UploadOperation<T>, partNumber?: number): Promise<T> {
  const deadline = Date.now() + 20_000;
  for (;;) {
    try {
      return await withUploadLock(db, uploadId, action, partNumber);
    } catch (error) {
      if (!(error instanceof IntakeError && error.code === "upload_busy") || Date.now() >= deadline) throw error;
    }
    // Keep the pool available to other uploads and projects while waiting.
    await delay(250);
  }
}

async function withUploadLock<T>(db: Pool, uploadId: string, action: UploadOperation<T>, partNumber?: number): Promise<T> {
  const tx = await db.connect();
  const mode = partNumber === undefined ? "" : "_shared";
  let locked = false;
  let partLocked = false;
  let releaseError: Error | undefined;
  const controller = new AbortController();
  const onConnectionError = (error: Error) => {
    releaseError = error;
    controller.abort(error);
  };
  tx.on("error", onConnectionError);
  try {
    const { rows: [{ acquired }] } = await tx.query<{ acquired: boolean }>(
      `SELECT pg_try_advisory_lock${mode}(${uploadLock}) AS acquired`, [uuid(uploadId)],
    );
    locked = acquired;
    if (!locked) conflict("upload_busy", "Upload is processing another operation");
    if (partNumber !== undefined) {
      const { rows: [result] } = await tx.query<{ acquired: boolean }>(
        `SELECT pg_try_advisory_lock(${partLock}) AS acquired`, [uploadId, partNumber],
      );
      partLocked = result.acquired;
      if (!partLocked) conflict("upload_busy", "Upload part is being processed");
    }
    return await action(tx, controller.signal);
  } finally {
    if (locked && !releaseError) {
      try {
        if (partLocked) await tx.query(`SELECT pg_advisory_unlock(${partLock})`, [uploadId, partNumber]);
        await tx.query(`SELECT pg_advisory_unlock${mode}(${uploadLock})`, [uploadId]);
      } catch {
        releaseError = new Error("Upload connection lost");
      }
    }
    tx.off("error", onConnectionError);
    tx.release(releaseError);
  }
}

// Different parts run under shared advisory locks. Serialize only S3 session creation and
// recording confirmations, so simultaneous final parts cannot both miss the enqueue.
async function withUploadRow<T>(tx: PoolClient, uploadId: string, action: (session: string | null) => Promise<T>): Promise<T> {
  await tx.query("BEGIN");
  try {
    const { rows: [upload] } = await tx.query<{ s3_upload_id: string | null }>(
      "SELECT s3_upload_id FROM intake_uploads WHERE id=$1 FOR UPDATE", [uploadId],
    );
    const result = await action(upload.s3_upload_id);
    await tx.query("COMMIT");
    return result;
  } catch (error) {
    await tx.query("ROLLBACK").catch(() => undefined);
    throw error;
  }
}

function assertActive(upload: UploadRow) {
  if (upload.expired || upload.state === "expired") throw new IntakeError(410, "upload_expired", "Upload expired");
  if (upload.state !== "uploading") conflict("upload_closed", "Upload no longer accepts bytes");
}

export type CheckUploadAccess = (db: PoolClient) => Promise<void>;

export async function writePart(
  db: Pool, storage: IntakeStorage,
  input: UploadContext & { number: number; length: number; sha256: string },
  stream: Readable, authorize?: CheckUploadAccess, onBytesRead?: (size: number) => void, finalizeActorId?: string,
) {
  const { uploadId, number, length } = input;
  const sha256 = checksum(input.sha256);
  if (!Number.isSafeInteger(number) || number < 1) invalid("invalid_part_number", "Parts are numbered from one");
  const declared = await readUpload(db, input);
  if (!declared) notFound();
  return await waitForUploadLock(db, uploadId, async (tx, signal) => {
    await authorize?.(tx);
    const upload = await readUpload(tx, input);
    if (!upload) notFound();
    if (upload.state !== "complete") assertActive(upload);
    const offset = (number - 1) * upload.part_size;
    const size = Number(upload.size);
    if (offset >= size || !Number.isSafeInteger(offset) || length !== Math.min(upload.part_size, size - offset)) {
      invalid("part_length_mismatch", "Part number or length differs from declaration");
    }
    const { rows: [previous] } = await tx.query<{ sha256: string }>(
      "SELECT sha256 FROM intake_parts WHERE upload_id = $1 AND number = $2", [uploadId, number],
    );
    if (previous && previous.sha256 !== sha256) conflict("part_conflict", "This part already has a different SHA-256");
    if (!previous && upload.state === "complete") conflict("upload_closed", "Upload no longer accepts bytes");
    const inputStream = addAbortSignal(signal, stream);
    const identity = { size: length, sha256 };
    let s3Etag: string | null = null;
    if (upload.s3_multipart && !previous) {
      s3Etag = await withVerifiedPart(inputStream, identity, onBytesRead, async (body) => {
        const key = objectKey(upload);
        const storageSignal = AbortSignal.any([signal, AbortSignal.timeout(partStorageTimeout)]);
        const session = upload.s3_upload_id ?? await withUploadRow(tx, uploadId, async current => {
          if (current) return current;
          const created = await storage.multipart.start(key, { size, sha256: upload.sha256 }, storageSignal);
          await tx.query("UPDATE intake_uploads SET s3_upload_id=$2 WHERE id=$1", [uploadId, created]);
          return created;
        });
        return await storage.multipart.write(key, session, number, body, storageSignal);
      });
    } else {
      await verifyPart(storage, uploadId, number, inputStream, identity, !previous, onBytesRead);
    }
    if (!previous) {
      await authorize?.(tx);
      const confirm = () => tx.query(
        `WITH confirmed AS (
          INSERT INTO intake_parts (upload_id, number, byte_offset, length, sha256, s3_etag)
          VALUES ($1, $2, $3, $4, $5, $9) RETURNING upload_id, number, length
        ), enqueued AS (
          UPDATE intake_uploads SET finalize_actor_id = $8, finalize_after = statement_timestamp()
           WHERE id = $1 AND $8::uuid IS NOT NULL AND finalize_actor_id IS NULL
             AND (SELECT count(*) FROM intake_parts WHERE upload_id = $1)
                 = ceil(size::numeric / part_size) - 1
        )
        INSERT INTO project_reading_activity (project_id, receipt_id, stage, status, attempt_key, fields)
        SELECT $6,$7,'upload_part','completed',upload_id||':'||number,
          jsonb_build_object('uploadId',upload_id,'part',number,'size',length)
        FROM confirmed`,
        [uploadId, number, offset, length, sha256, upload.project_id, upload.receipt_id, finalizeActorId ?? null, s3Etag],
      );
      if (upload.s3_multipart) await withUploadRow(tx, uploadId, confirm);
      else await confirm();
    }
    return { number, offset, length, sha256 };
  }, declared.s3_multipart ? number : undefined);
}

function detectMediaType(header: Buffer): string {
  if (header.subarray(0, 5).toString("ascii") === "%PDF-") return "application/pdf";
  if (header.subarray(0, 4).toString("hex") === "504b0304" || header.subarray(0, 4).toString("hex") === "504b0506") {
    return "application/zip";
  }
  if (header.subarray(0, 6).toString("hex") === "377abcaf271c") return "application/x-7z-compressed";
  if (header.subarray(0, 6).toString("hex") === "526172211a07") return "application/vnd.rar";
  return "application/octet-stream";
}

/** Distinguish a Word OPC package from an actual ZIP with a misleading .doc name. */
export async function classifyDocZip(path: string, mediaType: string, size: number, bytes: () => Readable | Promise<Readable>): Promise<string> {
  if (mediaType !== "application/zip" || !/\.doc$/i.test(path)) return mediaType;
  if (size > inputLimit) return mediaType;
  const chunks: Buffer[] = [];
  for await (const chunk of await bytes()) chunks.push(Buffer.from(chunk));
  const input = Buffer.concat(chunks);
  if (input.length !== size) throw new Error("Word package input length changed");
  try {
    await parseWordPackage(input, true);
    return confirmedWordPackageMime;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).syscall) throw error;
    return mediaType;
  }
}

function objectKey(upload: UploadRow): string {
  return `originals/${upload.project_id}/${upload.id}`;
}

export type Publication = {
  receiptId: string; uploadId: string; occurrenceId: string; originalId: string;
  documentId: string; versionId: string; jobId: string; mediaType: string;
};
async function readPublication(db: Queryable, upload: UploadRow): Promise<Publication> {
  const { rows: [row] } = await db.query<Omit<Publication, "receiptId" | "uploadId" | "occurrenceId">>(
    `SELECT v.original_id AS "originalId", v.document_id AS "documentId", v.id AS "versionId",
            v.media_type AS "mediaType", j.id AS "jobId"
       FROM intake_occurrences o JOIN intake_document_versions v ON v.id = o.version_id
       JOIN intake_reader_jobs j ON j.version_id = v.id WHERE o.id = $1`,
    [upload.occurrence_id],
  );
  if (!row) throw new Error("Published intake version is incomplete");
  return { receiptId: upload.receipt_id, uploadId: upload.id, occurrenceId: upload.occurrence_id, ...row };
}

type Prepared = {
  uploadId: string; projectId: string; sha256: string; size: number; objectKey: string; mediaType: string;
};

function confirmStoredIdentity(
  object: { size: number; sha256: string } | undefined,
  identity: { size: number; sha256: string },
) {
  if (object?.size !== identity.size || object.sha256 !== identity.sha256) {
    throw new IntakeError(424, "original_storage_mismatch", "Stored object was not confirmed");
  }
}

async function prepareMultipartOriginal(storage: IntakeStorage, upload: UploadRow, parts: StoredPart[], signal: AbortSignal) {
  const key = objectKey(upload);
  const identity = { size: Number(upload.size), sha256: upload.sha256 };
  let object = await storage.objects.head(key);
  // The object can exist after a lost response to CompleteMultipartUpload.
  if (!object) {
    if (identity.size === 0) {
      await storage.objects.put(key, identity, partsStream(storage, upload.id, []));
    } else {
      if (!upload.s3_upload_id) throw new Error("Missing S3 upload session for confirmed parts");
      await storage.multipart.complete(key, upload.s3_upload_id, parts.map(part => {
        if (!part.s3Etag) throw new Error("Missing S3 identity for a confirmed part");
        return { number: part.number, etag: part.s3Etag };
      }), signal);
    }
    object = await storage.objects.head(key);
  }
  confirmStoredIdentity(object, identity);
  const bytes = () => storage.objects.get(key);
  return { key, header: await verifyOriginal(await bytes(), identity), bytes };
}

async function prepareStagedOriginal(
  tx: PoolClient, storage: IntakeStorage, upload: UploadRow, parts: StoredPart[],
) {
  const identity = { size: Number(upload.size), sha256: upload.sha256 };
  const { rows: [existing] } = await tx.query<{ object_key: string }>(
    "SELECT object_key FROM intake_originals WHERE project_id = $1 AND size = $2 AND sha256 = $3",
    [upload.project_id, identity.size, identity.sha256],
  );
  const key = existing?.object_key ?? objectKey(upload);
  const object = await storage.objects.head(key);
  const bytes = () => partsStream(storage, upload.id, parts);
  if (object) {
    confirmStoredIdentity(object, identity);
    if (!existing) await verifyOriginal(await storage.objects.get(key), identity);
    // A matching existing blob does not establish that the new occurrence supplied those bytes.
    return { key, header: await verifyOriginal(bytes(), identity), bytes };
  }
  if (existing) throw new IntakeError(424, "original_storage_missing", "An existing project original is missing");
  const header = await verifyOriginal(bytes(), identity);
  await storage.objects.put(key, identity, bytes());
  confirmStoredIdentity(await storage.objects.head(key), identity);
  await verifyOriginal(await storage.objects.get(key), identity);
  return { key, header, bytes };
}

export async function prepareOriginal(
  db: Pool, storage: IntakeStorage, input: UploadContext, authorize?: CheckUploadAccess,
): Promise<Prepared | undefined> {
  return await waitForUploadLock(db, input.uploadId, async (tx, signal) => {
    await authorize?.(tx);
    const upload = await readUpload(tx, input);
    if (!upload) notFound();
    if (upload.state === "complete") return undefined;
    assertActive(upload);
    const size = Number(upload.size);
    if (upload.prepared_object_key && upload.prepared_media_type) {
      return {
        uploadId: upload.id, projectId: upload.project_id, sha256: upload.sha256, size,
        objectKey: upload.prepared_object_key, mediaType: upload.prepared_media_type,
      };
    }
    const parts = await readParts(tx, upload.id);
    const expectedCount = Math.ceil(size / upload.part_size);
    if (parts.length !== expectedCount
      || parts.some((part, i) => part.number !== i + 1 || part.offset !== i * upload.part_size
          || part.length !== Math.min(upload.part_size, size - part.offset))) {
      conflict("missing_parts", "Upload has unconfirmed parts");
    }

    const { key, header, bytes } = upload.s3_multipart
      ? await prepareMultipartOriginal(storage, upload, parts, signal)
      : await prepareStagedOriginal(tx, storage, upload, parts);
    const detected = detectMediaType(header);
    const { rows: [occurrence] } = await tx.query<{ relative_path: string }>(
      "SELECT relative_path FROM intake_occurrences WHERE id=$1 AND project_id=$2", [upload.occurrence_id, upload.project_id]);
    const mediaType = await classifyDocZip(occurrence.relative_path, detected, size, bytes);
    await tx.query(
      "UPDATE intake_uploads SET prepared_object_key = $2, prepared_media_type = $3 WHERE id = $1",
      [upload.id, key, mediaType],
    );
    return {
      uploadId: upload.id, projectId: upload.project_id, sha256: upload.sha256, size, objectKey: key, mediaType,
    };
  });
}

export async function lockUploadTransaction(tx: PoolClient, uploadId: string): Promise<void> {
  await tx.query(`SELECT pg_advisory_xact_lock(${uploadLock})`, [uuid(uploadId)]);
}

// Repeated delivery of the same loose package file preserves its edition and map.
// A declared replacement, another inventory path, or an explicit scope has its own provenance.
async function repeatedEdition(tx: PoolClient, upload: UploadRow, originalId: string) {
  const { rows: [edition] } = await tx.query<{ documentId: string; versionId: string; jobId: string }>(
    `SELECT v.document_id AS "documentId", v.id AS "versionId", job.id AS "jobId"
       FROM projects p JOIN intake_document_versions v ON v.project_id=p.id AND v.original_id=$2
       JOIN intake_reader_jobs job ON job.version_id=v.id
       JOIN intake_occurrences before ON before.version_id=v.id AND before.state='accepted'
       JOIN intake_occurrences incoming ON incoming.id=$3 AND incoming.project_id=p.id
       JOIN intake_uploads previous ON previous.occurrence_id=before.id
      WHERE p.id=$1 AND p.intake_mode AND before.relative_path=incoming.relative_path
        AND before.declared_media_type=incoming.declared_media_type
        AND before.import_id IS NULL AND incoming.import_id IS NULL
        AND before.parent_occurrence_id IS NULL AND incoming.parent_occurrence_id IS NULL
        AND NOT EXISTS (SELECT 1 FROM intake_document_versions newer WHERE newer.replaces_version_id=v.id)
        AND NOT EXISTS (SELECT 1 FROM intake_events e WHERE e.project_id=p.id
          AND e.receipt_id IN (before.receipt_id,incoming.receipt_id)
          AND e.type IN ('intake.held','intake.hold_narrowed')
          AND coalesce(e.data->>'holdId',e.data->>'id') IN (previous.hold_id::text,$4::text)
          AND jsonb_typeof(e.data->'scopeIds')='array')
      ORDER BY v.created_at DESC,v.id LIMIT 1`,
    [upload.project_id, originalId, upload.occurrence_id, upload.hold_id],
  );
  return edition;
}

async function createEdition(tx: PoolClient, upload: UploadRow, originalId: string, mediaType: string) {
  const document = upload.replaces_version_id
    ? await tx.query<{ id: string }>(
        "SELECT document_id AS id FROM intake_document_versions WHERE id = $1 AND project_id = $2",
        [upload.replaces_version_id, upload.project_id],
      )
    : await tx.query<{ id: string }>("INSERT INTO intake_documents (project_id) VALUES ($1) RETURNING id", [upload.project_id]);
  const { id: documentId } = document.rows[0];
  const { rows: [{ id: versionId }] } = await tx.query<{ id: string }>(
    `INSERT INTO intake_document_versions (project_id, document_id, original_id, media_type, replaces_version_id)
     VALUES ($1,$2,$3,$4,$5) RETURNING id`,
    [upload.project_id, documentId, originalId, mediaType, upload.replaces_version_id],
  );
  return { documentId, versionId };
}

export async function publishPreparedOriginal(tx: PoolClient, input: UploadContext, prepared: Prepared | undefined) {
  await lockUploadTransaction(tx, input.uploadId);
  await lockIntakeProject(tx, input.projectId);
  const upload = await readUpload(tx, input);
  if (!upload) notFound();
  if (upload.state === "complete") return await readPublication(tx, upload);
  assertActive(upload);
  if (prepared?.uploadId !== upload.id || prepared.projectId !== upload.project_id ||
      prepared.size !== Number(upload.size) || prepared.sha256 !== upload.sha256 ||
      prepared.objectKey !== upload.prepared_object_key || prepared.mediaType !== upload.prepared_media_type) {
    throw new IntakeError(424, "original_unconfirmed", "The original object has not been confirmed");
  }
  const original = await tx.query<{ id: string }>(
    "SELECT id FROM intake_originals WHERE project_id = $1 AND sha256 = $2 AND size = $3",
    [upload.project_id, prepared.sha256, prepared.size],
  );
  const originalId = original.rows[0]?.id ?? upload.id;
  if (!original.rowCount) {
    await tx.query(
      "INSERT INTO intake_originals (id, project_id, object_key, size, sha256) VALUES ($1,$2,$3,$4,$5)",
      [originalId, upload.project_id, prepared.objectKey, prepared.size, prepared.sha256],
    );
  }
  const repeated = original.rowCount && !upload.replaces_version_id ? await repeatedEdition(tx, upload, originalId) : undefined;
  const { documentId, versionId } = repeated ?? await createEdition(tx, upload, originalId, prepared.mediaType);
  const { rows: [occurrence] } = await tx.query<{ relative_path: string }>(
    `UPDATE intake_occurrences SET state = 'accepted', version_id = $2
      WHERE id = $1 RETURNING relative_path`,
    [upload.occurrence_id, versionId],
  );
  const inventoryPending = await queueArchive(tx, {
    projectId: upload.project_id, receiptId: upload.receipt_id, occurrenceId: upload.occurrence_id,
    versionId, relativePath: occurrence.relative_path, mediaType: prepared.mediaType,
  });
  if (inventoryPending) {
    await tx.query("UPDATE intake_occurrences SET inventory_pending = true WHERE id = $1", [upload.occurrence_id]);
  }
  const jobId = repeated?.jobId ?? (await tx.query<{ id: string }>(
    `INSERT INTO intake_reader_jobs (project_id, receipt_id, document_id, version_id, original_id)
     VALUES ($1,$2,$3,$4,$5) RETURNING id`,
    [upload.project_id, upload.receipt_id, documentId, versionId, originalId],
  )).rows[0].id;
  await tx.query("UPDATE intake_uploads SET state = 'complete' WHERE id = $1", [upload.id]);
  const result = {
    receiptId: upload.receipt_id, uploadId: upload.id, occurrenceId: upload.occurrence_id,
    originalId, documentId, versionId, jobId, mediaType: prepared.mediaType,
  };
  await appendIntakeEvent(tx, upload.project_id, upload.receipt_id, "intake.original_ready", result);
  await acceptManifestInput(tx, { projectId: upload.project_id, receiptId: upload.receipt_id, uploadId: upload.id });
  return result;
}

export async function finalizeOriginal(
  db: Pool, storage: IntakeStorage, input: UploadContext, authorize?: CheckUploadAccess,
): Promise<Publication> {
  const prepared = await prepareOriginal(db, storage, input, authorize);
  return await transaction(db, async (tx) => {
    await authorize?.(tx);
    return await publishPreparedOriginal(tx, input, prepared);
  });
}

export async function queueIntakeFinalization(
  tx: PoolClient, input: UploadContext, actorId: string,
) {
  await lockUploadTransaction(tx, input.uploadId);
  const upload = await readUpload(tx, input);
  if (!upload) notFound();
  if (upload.state === "complete") return { status: "complete" };
  assertActive(upload);
  const { rows: [{ bytes }] } = await tx.query<{ bytes: string }>(
    "SELECT COALESCE(sum(length), 0) AS bytes FROM intake_parts WHERE upload_id = $1", [input.uploadId],
  );
  if (bytes !== upload.size) conflict("missing_parts", "Upload has unconfirmed parts");
  if (!upload.finalize_actor_id || !upload.finalize_after) {
    await tx.query(
      `UPDATE intake_uploads SET finalize_actor_id=$2, finalize_after=statement_timestamp(), finalize_error=NULL
        WHERE id=$1`, [input.uploadId, actorId],
    );
  }
  return { status: "queued" };
}

export async function processNextIntakeFinalization(db: Pool, storage: IntakeStorage): Promise<boolean> {
  // A crashed worker leaves its job due again. The upload lock serializes preparation
  // with legacy /complete and with another worker if preparation outlasts the claim.
  const { rows: [work] } = await db.query<UploadContext & { actorId: string; organizationId: string; claim: string }>(
    `UPDATE intake_uploads SET finalize_after=clock_timestamp()+interval '30 seconds'
       WHERE id = (SELECT id FROM intake_uploads
         WHERE state='uploading' AND finalize_after<=statement_timestamp() AND expires_at>statement_timestamp()
         ORDER BY finalize_after,id FOR UPDATE SKIP LOCKED LIMIT 1)
       RETURNING id AS "uploadId", project_id AS "projectId", finalize_actor_id AS "actorId",
                 (SELECT organization_id FROM projects WHERE id=intake_uploads.project_id) AS "organizationId",
                 finalize_after::text AS claim`,
  );
  if (!work) return false;
  const authorize: CheckUploadAccess = async tx => {
    const { rowCount } = await tx.query(
      `SELECT 1 FROM project_memberships m JOIN users u
          ON u.id=m.user_id AND u.organization_id=m.organization_id
        WHERE m.project_id=$1 AND u.id=$2 AND u.state='active'
          AND m.role IN ('engineer','project_manager') AND m.scope_id IS NULL
          AND (m.expires_at IS NULL OR m.expires_at>statement_timestamp())`,
      [work.projectId, work.actorId],
    );
    if (!rowCount) throw new IntakeError(403, "finalization_permission_required", "An engineer must confirm the upload");
  };
  try {
    const prepared = await prepareOriginal(db, storage, work, authorize);
    await transaction(db, async tx => {
      await lockOrganization(tx, work.organizationId, false);
      await authorize(tx);
      await publishPreparedOriginal(tx, work, prepared);
    });
  } catch (error) {
    const reason = error instanceof IntakeError ? error.code : "storage_wait";
    const terminal = error instanceof IntakeError && error.statusCode < 500 && reason !== "upload_busy";
    await db.query(
      `UPDATE intake_uploads SET finalize_error=$2,
              finalize_after=CASE WHEN $3::boolean THEN NULL ELSE statement_timestamp()+interval '15 seconds' END
        WHERE id=$1 AND state='uploading' AND finalize_after=$4::timestamptz`,
      [work.uploadId, reason, terminal, work.claim],
    );
  }
  return true;
}

export async function retireUpload(
  tx: PoolClient, input: UploadContext, status: "cancelled" | "expired", manifestExclusion = false,
) {
  await lockUploadTransaction(tx, input.uploadId);
  await lockIntakeProject(tx, input.projectId);
  await lockProjectScopes(tx, input.projectId);
  const upload = await readUpload(tx, input);
  if (!upload) notFound();
  if (status === "cancelled" && !manifestExclusion) {
    const { rowCount } = await tx.query("SELECT 1 FROM intake_manifest_items WHERE upload_id=$1", [input.uploadId]);
    if (rowCount) conflict("manifest_exclusion_reason_required", "Исключите вход из состава с указанием причины.");
  }
  if (upload.state === "complete") conflict("upload_already_accepted", "An accepted original remains in the inventory");
  if (upload.state !== "uploading" || (status === "expired" && !upload.expired)) {
    return { uploadId: upload.id, status: upload.state };
  }
  await tx.query("UPDATE intake_uploads SET state = $2 WHERE id = $1", [upload.id, status]);
  await tx.query("UPDATE intake_occurrences SET state = $2 WHERE id = $1", [upload.occurrence_id, status]);
  await closeEmptyHold(tx, upload.project_id, upload.hold_id);
  const result = { uploadId: upload.id, status };
  await appendIntakeEvent(tx, upload.project_id, upload.receipt_id, `intake.upload_${status}`, result);
  return result;
}

export async function cleanIntakeUploads(db: Pool, storage: IntakeStorage): Promise<void> {
  const { rows } = await db.query<UploadContext & { state: UploadStatus }>(
    `SELECT id AS "uploadId", project_id AS "projectId", state FROM intake_uploads
      WHERE (state = 'uploading' AND expires_at <= now()) OR (state <> 'uploading' AND cleaned_at IS NULL)
      ORDER BY (state = 'uploading') DESC, expires_at, id LIMIT 16`,
  );
  let failure: unknown;
  for (const input of rows) {
    try {
      await withUploadLock(db, input.uploadId, async (tx, signal) => {
        if (input.state === "uploading") {
          await tx.query("BEGIN");
          try {
            await retireUpload(tx, input, "expired");
            await tx.query("COMMIT");
          } catch (error) {
            await tx.query("ROLLBACK");
            throw error;
          }
        }
        const upload = await readUpload(tx, input);
        if (!upload || upload.state === "uploading") return;
        const key = objectKey(upload);
        const { rowCount } = await tx.query("SELECT 1 FROM intake_originals WHERE object_key = $1", [key]);
        if (upload.s3_multipart) {
          if (upload.state !== "complete" && upload.s3_upload_id) {
            await storage.multipart.abort(key, upload.s3_upload_id, signal);
          }
        } else {
          await removeParts(storage, upload.id);
        }
        if (!rowCount && await storage.objects.head(key)) await storage.objects.remove(key);
        await tx.query("UPDATE intake_uploads SET cleaned_at = now() WHERE id = $1", [upload.id]);
      });
    } catch (error) {
      if (!(error instanceof IntakeError && (error.code === "upload_busy" || error.code === "upload_already_accepted"))) {
        failure ??= error;
      }
    }
  }
  if (failure) throw failure;
}
