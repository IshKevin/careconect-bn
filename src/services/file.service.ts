import { createHash, randomUUID } from 'crypto';
import type { Response } from 'express';
import { and, eq, inArray, isNull, lt } from 'drizzle-orm';
import { db } from '../config/database';
import { config } from '../config/env';
import { logger } from '../config/logger';
import { storedFiles, type FilePurpose, type StoredFile } from '../db/schemas/files';
import { ConflictError, FileUploadError, NotFoundError, ServiceUnavailableError } from '../utils/errors';
import { defineJob, defineRecurring, enqueue } from './jobs.service';
import { decryptFile, encryptFile, FILE_ENCRYPTION } from './storage/file-crypto';
import { safeFileName, sniffType } from './storage/file-type';
import { deleteObject, getObject, putObject, storageEnabled } from './storage/object-store';
import { scanBuffer } from './storage/malware-scan';

/**
 * PF18: storing and serving files. Every file is checked for its real type, encrypted, written to
 * object storage, and scanned for malware in a background job before anyone can download it.
 * Who may upload or download a file is decided by the feature that owns it (patient documents,
 * licences, lab results); this module only stores, scans and serves.
 */

export interface UploadedFile {
  buffer: Buffer;
  originalname: string;
}

export const presentFile = (file: StoredFile | null | undefined) =>
  file && !file.deletedAt
    ? {
        fileId: file.fileId,
        name: file.originalName,
        contentType: file.contentType,
        sizeBytes: file.sizeBytes,
        scanStatus: file.scanStatus,
        createdAt: file.createdAt,
      }
    : null;

export const assertStorageReady = () => {
  if (!storageEnabled()) throw new ServiceUnavailableError('File uploads are not available: file storage is not set up on this server');
};

/** Stores an upload and queues its malware scan. The caller has already checked who may upload. */
export const storeFile = async (input: {
  purpose: FilePurpose;
  ownerUserId: string;
  subjectUserId?: string | null;
  file: UploadedFile | undefined;
}): Promise<StoredFile> => {
  assertStorageReady();
  const upload = input.file;
  if (!upload || !upload.buffer?.length) throw new FileUploadError('Choose a file to upload');
  if (upload.buffer.length > config.storage.maxBytes) {
    throw new FileUploadError(`The file is too large. The limit is ${Math.round(config.storage.maxBytes / 1024 / 1024)} MB`);
  }
  const type = sniffType(upload.buffer);
  if (!type) throw new FileUploadError('Only PDF, JPEG and PNG files can be uploaded');

  const fileId = randomUUID();
  const now = new Date();
  const objectKey = `${input.purpose}/${now.getUTCFullYear()}/${String(now.getUTCMonth() + 1).padStart(2, '0')}/${fileId}`;
  const sha256 = createHash('sha256').update(upload.buffer).digest('hex');
  const scanning = config.storage.scan === 'clamav';

  await putObject(objectKey, encryptFile(fileId, upload.buffer));
  let row: StoredFile;
  try {
    [row] = await db
      .insert(storedFiles)
      .values({
        fileId,
        purpose: input.purpose,
        ownerUserId: input.ownerUserId,
        subjectUserId: input.subjectUserId ?? null,
        objectKey,
        originalName: safeFileName(upload.originalname ?? '', type),
        contentType: type,
        sizeBytes: upload.buffer.length,
        sha256,
        encryption: FILE_ENCRYPTION,
        scanStatus: scanning ? 'pending' : 'not_scanned',
      })
      .returning();
  } catch (error) {
    await deleteObject(objectKey).catch(() => undefined);
    throw error;
  }
  // If the queue cannot take the scan now, the file stays pending (not downloadable) and the sweep
  // below queues it again.
  if (scanning) {
    await enqueue('file-scan', { fileId }, { jobId: `file-scan-${fileId}` }).catch((error: unknown) =>
      logger.warn('File scan not queued; the sweep will retry', { fileId, error: error instanceof Error ? error.message : String(error) }));
  }
  return row;
};

/**
 * The scan job: clean files become downloadable; infected ones are removed from storage and stay
 * recorded. A scanner error is retried by the job queue (the file stays blocked meanwhile).
 */
export const scanStoredFile = async (fileId: string) => {
  const [file] = await db.select().from(storedFiles).where(eq(storedFiles.fileId, fileId)).limit(1);
  if (!file || file.deletedAt || !['pending', 'error'].includes(file.scanStatus)) return { skipped: true };
  const plain = decryptFile(file.fileId, await getObject(file.objectKey));
  const result = await scanBuffer(plain);
  if (result.status === 'error') {
    await db.update(storedFiles).set({ scanStatus: 'error', scanDetail: result.detail.slice(0, 300) }).where(eq(storedFiles.fileId, fileId));
    throw new Error(`Malware scan failed: ${result.detail}`);
  }
  if (result.status === 'infected') {
    await db
      .update(storedFiles)
      .set({ scanStatus: 'infected', scanDetail: result.signature, scannedAt: new Date() })
      .where(eq(storedFiles.fileId, fileId));
    await deleteObject(file.objectKey).catch(() => undefined);
    logger.warn('Uploaded file failed the malware scan and was removed', { fileId, purpose: file.purpose, signature: result.signature });
    return { status: 'infected' };
  }
  await db.update(storedFiles).set({ scanStatus: 'clean', scanDetail: null, scannedAt: new Date() }).where(eq(storedFiles.fileId, fileId));
  return { status: 'clean' };
};

defineJob('file-scan', async (data) => scanStoredFile(String(data.fileId)), { attempts: 6, backoffMs: 30_000 });

/** Re-queues scans of files still waiting after 5 minutes (a lost or never-queued scan job). */
export const sweepPendingScans = async () => {
  const waiting = await db
    .select({ fileId: storedFiles.fileId })
    .from(storedFiles)
    .where(and(eq(storedFiles.scanStatus, 'pending'), isNull(storedFiles.deletedAt), lt(storedFiles.createdAt, new Date(Date.now() - 5 * 60_000))))
    .limit(200);
  for (const f of waiting) await enqueue('file-scan', { fileId: f.fileId }, { jobId: `file-scan-${f.fileId}` });
  return { requeued: waiting.length };
};
if (config.storage.scan === 'clamav') defineRecurring('file-scan-sweep', 10 * 60_000, sweepPendingScans, { firstDelayMs: 60_000 });

export const getFileRow = async (fileId: string | null | undefined): Promise<StoredFile | null> => {
  if (!fileId) return null;
  const [file] = await db.select().from(storedFiles).where(eq(storedFiles.fileId, fileId)).limit(1);
  return file ?? null;
};

/** Reads a file for download, only once it passed the malware scan. Checks its integrity too. */
export const readFile = async (fileId: string | null | undefined) => {
  assertStorageReady();
  const file = await getFileRow(fileId);
  if (!file || file.deletedAt) throw new NotFoundError('File');
  if (file.scanStatus === 'pending') throw new ConflictError('This file is still being checked for malware. Try again in a minute');
  if (file.scanStatus === 'infected') throw new ConflictError('This file failed the malware check and was removed');
  if (file.scanStatus === 'error') throw new ConflictError('This file could not be checked for malware yet, so it cannot be opened');
  const plain = decryptFile(file.fileId, await getObject(file.objectKey));
  if (createHash('sha256').update(plain).digest('hex') !== file.sha256) {
    logger.error('Stored file does not match its checksum', { fileId: file.fileId });
    throw new ConflictError('This file is damaged and cannot be opened');
  }
  return { file, data: plain };
};

/** Writes a file to the response with headers that stop browsers treating it as a web page. */
export const sendFile = (res: Response, file: StoredFile, data: Buffer, disposition: 'inline' | 'attachment' = 'attachment') => {
  const ascii = file.originalName.replace(/[^\x20-\x7e]/g, '_');
  res.setHeader('Content-Type', file.contentType);
  res.setHeader('Content-Length', String(data.length));
  res.setHeader('Content-Disposition', `${disposition}; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(file.originalName)}`);
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Cache-Control', 'private, no-store');
  res.setHeader('Content-Security-Policy', "default-src 'none'; sandbox");
  res.status(200).end(data);
};

/** Removes a file: the record stays (with who removed it), the stored object is deleted. */
export const removeFile = async (fileId: string | null | undefined, byUserId: string) => {
  if (!fileId) return;
  const [file] = await db
    .update(storedFiles)
    .set({ deletedAt: new Date(), deletedBy: byUserId })
    .where(and(eq(storedFiles.fileId, fileId), isNull(storedFiles.deletedAt)))
    .returning();
  if (file && storageEnabled()) await deleteObject(file.objectKey).catch((error: unknown) => logger.warn('Stored object not deleted', { fileId, error: error instanceof Error ? error.message : String(error) }));
};

/** File summaries by id, for lists (lab results with attachments). */
export const filesById = async (fileIds: (string | null | undefined)[]) => {
  const ids = [...new Set(fileIds.filter((id): id is string => Boolean(id)))];
  if (!ids.length) return new Map<string, ReturnType<typeof presentFile>>();
  const rows = await db.select().from(storedFiles).where(inArray(storedFiles.fileId, ids));
  return new Map(rows.map((r) => [r.fileId, presentFile(r)]));
};

/** Object keys of every file about a person, read before their account is deleted. */
export const fileObjectKeysOfSubject = async (userId: string): Promise<string[]> => {
  const rows = await db.select({ key: storedFiles.objectKey }).from(storedFiles).where(and(eq(storedFiles.subjectUserId, userId), isNull(storedFiles.deletedAt)));
  return rows.map((r) => r.key);
};

export const deleteObjects = async (keys: string[]) => {
  if (!storageEnabled()) return;
  for (const key of keys) await deleteObject(key).catch((error: unknown) => logger.warn('Stored object not deleted', { key, error: error instanceof Error ? error.message : String(error) }));
};
