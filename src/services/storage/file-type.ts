// PF18: what a file really is, from its first bytes. The name and the browser's declared type are
// not trusted. Only PDF, JPEG and PNG are accepted: what clinical documents and licences need.

export const ALLOWED_TYPES = ['application/pdf', 'image/jpeg', 'image/png'] as const;
export type AllowedType = (typeof ALLOWED_TYPES)[number];

const EXTENSIONS: Record<AllowedType, string> = { 'application/pdf': 'pdf', 'image/jpeg': 'jpg', 'image/png': 'png' };

export const sniffType = (data: Buffer): AllowedType | null => {
  if (data.length >= 5 && data.subarray(0, 5).toString('latin1') === '%PDF-') return 'application/pdf';
  if (data.length >= 3 && data[0] === 0xff && data[1] === 0xd8 && data[2] === 0xff) return 'image/jpeg';
  if (data.length >= 8 && data.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'image/png';
  return null;
};

/**
 * A safe name for downloads: no path, no control or quote characters, at most 120 characters,
 * and the extension that matches the real type.
 */
export const safeFileName = (name: string, type: AllowedType): string => {
  const base = (name.split(/[\\/]/).pop() ?? '')
    .normalize('NFKC')
    .replace(/[\u0000-\u001f\u007f"';<>|*?:]/g, '')
    .replace(/\.[A-Za-z0-9]{1,5}$/, '')
    .trim()
    .slice(0, 110);
  return `${base || 'document'}.${EXTENSIONS[type]}`;
};
