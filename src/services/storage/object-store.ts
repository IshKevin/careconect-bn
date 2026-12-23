import {
  CreateBucketCommand,
  DeleteObjectCommand,
  GetObjectCommand,
  HeadBucketCommand,
  PutObjectCommand,
  S3Client,
} from '@aws-sdk/client-s3';
import { config } from '../../config/env';
import { ServiceUnavailableError } from '../../utils/errors';

// PF18: S3-compatible object storage (SeaweedFS in isanomed-infra; any S3 store works).
// Objects are already encrypted by file-crypto.ts before they get here.

let client: S3Client | null = null;
let bucketReady: Promise<void> | null = null;

export const storageEnabled = () => config.storage.driver === 's3';

const s3 = (): S3Client => {
  if (!storageEnabled()) throw new ServiceUnavailableError('File storage is not set up on this server');
  if (!client) {
    client = new S3Client({
      endpoint: config.storage.endpoint,
      region: config.storage.region,
      forcePathStyle: config.storage.forcePathStyle,
      credentials: { accessKeyId: config.storage.accessKeyId!, secretAccessKey: config.storage.secretAccessKey! },
    });
  }
  return client;
};

/** Creates the bucket on first use if it is missing (SeaweedFS starts empty). */
const ensureBucket = () => {
  if (!bucketReady) {
    bucketReady = (async () => {
      const bucket = config.storage.bucket;
      try {
        await s3().send(new HeadBucketCommand({ Bucket: bucket }));
      } catch {
        await s3().send(new CreateBucketCommand({ Bucket: bucket })).catch((error: { name?: string }) => {
          if (error?.name !== 'BucketAlreadyOwnedByYou' && error?.name !== 'BucketAlreadyExists') throw error;
        });
      }
    })().catch((error) => {
      bucketReady = null;
      throw error;
    });
  }
  return bucketReady;
};

export const putObject = async (key: string, body: Buffer) => {
  await ensureBucket();
  await s3().send(new PutObjectCommand({ Bucket: config.storage.bucket, Key: key, Body: body, ContentType: 'application/octet-stream' }));
};

export const getObject = async (key: string): Promise<Buffer> => {
  await ensureBucket();
  const out = await s3().send(new GetObjectCommand({ Bucket: config.storage.bucket, Key: key }));
  if (!out.Body) throw new Error(`Object ${key} has no body`);
  return Buffer.from(await out.Body.transformToByteArray());
};

export const deleteObject = async (key: string) => {
  await ensureBucket();
  await s3().send(new DeleteObjectCommand({ Bucket: config.storage.bucket, Key: key }));
};

/** For the service checks: can the store be reached and the bucket used? */
export const checkObjectStore = async (): Promise<{ ok: boolean; detail?: string }> => {
  if (!storageEnabled()) return { ok: true, detail: 'not configured' };
  try {
    await ensureBucket();
    return { ok: true };
  } catch (error) {
    return { ok: false, detail: error instanceof Error ? error.message : String(error) };
  }
};
