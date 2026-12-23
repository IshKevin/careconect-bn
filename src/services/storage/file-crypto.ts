import { createCipheriv, createDecipheriv, hkdfSync, randomBytes } from 'crypto';
import { config } from '../../config/env';

// PF18: files are encrypted by the API before they reach object storage, so a copy of the bucket
// (or a misconfigured bucket policy) exposes nothing. AES-256-GCM, a fresh 12-byte IV per file,
// and the file id as additional data so an object cannot be swapped onto another file's record.
// Layout: "IMF1" | iv (12) | tag (16) | ciphertext. The key is derived from ENCRYPTION_KEY.

export const FILE_ENCRYPTION = 'aes-256-gcm:v1';
const MAGIC = Buffer.from('IMF1');

let key: Buffer | null = null;
const fileKey = () => {
  if (!key) key = Buffer.from(hkdfSync('sha256', config.encryption.key, 'isanomed-files', 'file-encryption-v1', 32));
  return key;
};

export const encryptFile = (fileId: string, plain: Buffer): Buffer => {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', fileKey(), iv);
  cipher.setAAD(Buffer.from(fileId));
  const body = Buffer.concat([cipher.update(plain), cipher.final()]);
  return Buffer.concat([MAGIC, iv, cipher.getAuthTag(), body]);
};

export const decryptFile = (fileId: string, sealed: Buffer): Buffer => {
  if (sealed.length < 32 || !sealed.subarray(0, 4).equals(MAGIC)) throw new Error('Stored file is not in the expected format');
  const iv = sealed.subarray(4, 16);
  const tag = sealed.subarray(16, 32);
  const decipher = createDecipheriv('aes-256-gcm', fileKey(), iv);
  decipher.setAAD(Buffer.from(fileId));
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(sealed.subarray(32)), decipher.final()]);
};
