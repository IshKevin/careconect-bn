import net from 'net';
import { encryptFile, decryptFile } from '../services/storage/file-crypto';
import { safeFileName, sniffType } from '../services/storage/file-type';
import { config } from '../config/env';

// PF18: the parts of file storage that need no database or object store.

const PDF = Buffer.from('%PDF-1.7\n%test\n');
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13]);
const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 16]);

describe('file type from bytes', () => {
  it('recognises PDF, PNG and JPEG by their first bytes', () => {
    expect(sniffType(PDF)).toBe('application/pdf');
    expect(sniffType(PNG)).toBe('image/png');
    expect(sniffType(JPEG)).toBe('image/jpeg');
  });
  it('refuses anything else, whatever it is called', () => {
    expect(sniffType(Buffer.from('<html><script>alert(1)</script>'))).toBeNull();
    expect(sniffType(Buffer.from('MZ\x90\x00'))).toBeNull();
    expect(sniffType(Buffer.from('GIF89a'))).toBeNull();
    expect(sniffType(Buffer.alloc(0))).toBeNull();
  });
  it('makes download names safe and gives them the real extension', () => {
    expect(safeFileName('../../etc/passwd', 'application/pdf')).toBe('passwd.pdf');
    expect(safeFileName('C:\\Users\\me\\scan.exe', 'image/png')).toBe('scan.png');
    expect(safeFileName('report "final";.pdf', 'application/pdf')).toBe('report final.pdf');
    expect(safeFileName('', 'image/jpeg')).toBe('document.jpg');
    expect(safeFileName('a'.repeat(300), 'application/pdf').length).toBeLessThanOrEqual(114);
  });
});

describe('file encryption', () => {
  const id = '0f8fad5b-d9cb-469f-a165-70867728950e';
  it('round-trips and never stores the plain bytes', () => {
    const sealed = encryptFile(id, PDF);
    expect(sealed.includes(PDF)).toBe(false);
    expect(decryptFile(id, sealed).equals(PDF)).toBe(true);
  });
  it('uses a fresh IV each time', () => {
    expect(encryptFile(id, PDF).equals(encryptFile(id, PDF))).toBe(false);
  });
  it('refuses an object moved onto another file record', () => {
    const sealed = encryptFile(id, PDF);
    expect(() => decryptFile('7c9e6679-7425-40de-944b-e07fc1f90ae7', sealed)).toThrow();
  });
  it('refuses tampered or foreign data', () => {
    const sealed = encryptFile(id, PDF);
    sealed[sealed.length - 1] ^= 1;
    expect(() => decryptFile(id, sealed)).toThrow();
    expect(() => decryptFile(id, PDF)).toThrow('expected format');
  });
});

describe('malware scanner client (clamd INSTREAM)', () => {
  let server: net.Server;
  let received: Buffer;
  let reply: string;

  beforeAll(async () => {
    server = net.createServer((socket) => {
      const parts: Buffer[] = [];
      socket.on('data', (chunk) => {
        parts.push(chunk);
        const all = Buffer.concat(parts);
        // Ends with a zero-length chunk.
        if (all.length >= 14 && all.subarray(all.length - 4).equals(Buffer.alloc(4))) {
          received = all;
          socket.end(reply);
        }
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address() as net.AddressInfo;
    (config.storage.clamav as { host: string; port: number }).host = '127.0.0.1';
    (config.storage.clamav as { host: string; port: number }).port = address.port;
  });
  afterAll(() => new Promise<void>((resolve) => server.close(() => resolve())));

  it('streams the file in length-prefixed chunks and reads a clean answer', async () => {
    const { scanBuffer } = await import('../services/storage/malware-scan');
    reply = 'stream: OK\0';
    const data = Buffer.alloc(150 * 1024, 7);
    await expect(scanBuffer(data)).resolves.toEqual({ status: 'clean' });
    expect(received.subarray(0, 10).toString()).toBe('zINSTREAM\0');
    expect(received.readUInt32BE(10)).toBe(64 * 1024);
  });
  it('reports the signature of an infected file', async () => {
    const { scanBuffer } = await import('../services/storage/malware-scan');
    reply = 'stream: Eicar-Test-Signature FOUND\0';
    await expect(scanBuffer(PDF)).resolves.toEqual({ status: 'infected', signature: 'Eicar-Test-Signature' });
  });
  it('treats an unexpected answer or no scanner as an error, never as clean', async () => {
    const { scanBuffer } = await import('../services/storage/malware-scan');
    reply = 'INSTREAM size limit exceeded. ERROR\0';
    await expect(scanBuffer(PDF)).resolves.toMatchObject({ status: 'error' });
    const port = (config.storage.clamav as { port: number }).port;
    (config.storage.clamav as { port: number }).port = 1;
    await expect(scanBuffer(PDF)).resolves.toMatchObject({ status: 'error' });
    (config.storage.clamav as { port: number }).port = port;
  });
});

describe('background jobs without Redis (development)', () => {
  it('retries a failing job, keeps it for the admin view, and retries it on request', async () => {
    const jobs = await import('../services/jobs.service');
    let calls = 0;
    let failUntil = 2;
    jobs.defineJob('test-flaky', async () => {
      calls++;
      if (calls <= failUntil) throw new Error(`attempt ${calls} failed`);
      return 'ok';
    }, { attempts: 2, backoffMs: 5 });
    await jobs.enqueue('test-flaky', { thing: 'x' }, { jobId: 'flaky-1' });
    await new Promise((r) => setTimeout(r, 100));
    expect(calls).toBe(2);
    const failed = await jobs.listJobs('failed');
    expect(failed.find((j) => j.id === 'flaky-1')).toMatchObject({ name: 'test-flaky', failedReason: 'attempt 2 failed' });
    expect((await jobs.jobOverview()).counts).toMatchObject({ failed: 1 });

    failUntil = 0;
    await jobs.retryJob('flaky-1');
    await new Promise((r) => setTimeout(r, 50));
    expect(calls).toBe(3);
    expect(await jobs.listJobs('failed')).toHaveLength(0);
    await expect(jobs.retryJob('flaky-1')).rejects.toThrow('not found');
  });
});
