import { Router, type NextFunction, type Request, type Response } from 'express';
import { z } from 'zod';
import { requireAuth, requireRole } from '../middleware/authMiddleware';
import { auditActivity, auditRead } from '../middleware/auditMiddleware';
import { singleUpload } from '../middleware/upload';
import { DOCUMENT_CATEGORIES } from '../db/schemas';
import { ValidationError } from '../utils/errors';
import { sendFile } from '../services/file.service';
import {
  type DocumentInput,
  attachCredentialDocument,
  attachFacilityLicence,
  attachResultFile,
  deletePatientDocument,
  listPatientDocuments,
  openCredentialDocument,
  openFacilityLicence,
  openPatientDocument,
  openResultFile,
  updatePatientDocument,
  uploadPatientDocument,
} from '../services/document.service';
import { jobOverview, listJobs, retryJob } from '../services/jobs.service';

// PF18 file storage, PA08 patient documents, PF21 background jobs (admin view).
//   /patient/:userId/documents             list, upload (multipart, field "file")
//   /documents/:documentId                 change details or sharing, delete
//   /documents/:documentId/file            download
//   /clinical/credentials/:credentialId/document     the holder's licence copy
//   /facilities/:facilityId/licence-document         a facility's licence copy
//   /laboratory/:facilityId/results/:resultId/file   attach a report before release
//   /lab-results/:resultId/file                      download a result's report
//   /admin/jobs, /admin/jobs/list, /admin/jobs/:jobId/retry
// Every download is audited, with the patient as the subject where there is one.

const uuid = z.string().uuid();
const date = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Use YYYY-MM-DD');
const parse = <S extends z.ZodTypeAny>(schema: S, value: unknown): z.infer<S> => {
  const result = schema.safeParse(value);
  if (!result.success) {
    throw new ValidationError('Invalid request', result.error.errors.map((e) => ({ field: e.path.join('.'), message: e.message })));
  }
  return result.data;
};
const id = (req: Request, name: string) => parse(uuid, req.params[name]);
const actor = (req: Request) => ({ userId: req.user!.userId, userType: req.user!.userType });
const wrap = (fn: (req: Request, res: Response) => Promise<unknown>, status = 200) => (req: Request, res: Response, next: NextFunction) =>
  fn(req, res).then((data) => res.status(status).json({ success: true, data }), next);
/** Sends the file itself; `subject` is recorded on the audit event of the read. */
const download = (fn: (req: Request) => Promise<{ file: Parameters<typeof sendFile>[1]; data: Buffer; subject?: string | null }>) =>
  (req: Request, res: Response, next: NextFunction) =>
    fn(req).then(({ file, data, subject }) => {
      if (subject) res.locals.auditSubjectUserId = subject;
      sendFile(res, file, data, req.query.inline === '1' ? 'inline' : 'attachment');
    }, (err: unknown) => {
      const subject = (err as { auditSubjectUserId?: string } | null)?.auditSubjectUserId;
      if (subject) res.locals.auditSubjectUserId = subject;
      next(err);
    });

// Multipart fields arrive as text: "true"/"false" and empty strings are converted here.
const formBool = z.enum(['true', 'false']).transform((v) => v === 'true');
const emptyToNull = (v: unknown) => (v === '' ? null : v);
const documentFields = z.object({
  title: z.string().trim().min(1).max(200),
  category: z.enum(DOCUMENT_CATEGORIES),
  documentDate: z.preprocess(emptyToNull, date.nullable().optional()),
  notes: z.preprocess(emptyToNull, z.string().trim().max(1000).nullable().optional()),
  sharedWithCareTeam: formBool.optional(),
}).strict();
const documentChanges = z.object({
  title: z.string().trim().min(1).max(200).optional(),
  category: z.enum(DOCUMENT_CATEGORIES).optional(),
  documentDate: date.nullable().optional(),
  notes: z.string().trim().max(1000).nullable().optional(),
  sharedWithCareTeam: z.boolean().optional(),
}).strict();

export const filesRouter = Router();
const r = filesRouter;

// ------------------------------------------------------------------ PA08 patient documents
r.get('/patient/:userId/documents', requireAuth, auditRead, wrap((req, res) => {
  res.locals.auditSubjectUserId = id(req, 'userId');
  return listPatientDocuments(actor(req), id(req, 'userId'));
}));
r.post('/patient/:userId/documents', requireAuth, singleUpload, auditActivity, wrap((req, res) => {
  res.locals.auditSubjectUserId = id(req, 'userId');
  return uploadPatientDocument(actor(req), id(req, 'userId'), req.file, parse(documentFields, req.body) as DocumentInput);
}, 201));
r.patch('/documents/:documentId', requireAuth, auditActivity, wrap((req) => updatePatientDocument(actor(req), id(req, 'documentId'), parse(documentChanges, req.body))));
r.delete('/documents/:documentId', requireAuth, auditActivity, wrap((req) => deletePatientDocument(actor(req), id(req, 'documentId'))));
r.get('/documents/:documentId/file', requireAuth, auditRead, download(async (req) => {
  const { patientUserId, file, data } = await openPatientDocument(actor(req), id(req, 'documentId'));
  return { file, data, subject: patientUserId };
}));

// ------------------------------------------------------------------ licence documents
r.post('/clinical/credentials/:credentialId/document', requireAuth, singleUpload, auditActivity, wrap((req) => attachCredentialDocument(actor(req), id(req, 'credentialId'), req.file), 201));
r.get('/clinical/credentials/:credentialId/document', requireAuth, auditRead, download(async (req) => {
  const { subjectUserId, file, data } = await openCredentialDocument(actor(req), id(req, 'credentialId'));
  return { file, data, subject: subjectUserId };
}));
r.post('/facilities/:facilityId/licence-document', requireAuth, singleUpload, auditActivity, wrap((req) => attachFacilityLicence(actor(req), id(req, 'facilityId'), req.file), 201));
r.get('/facilities/:facilityId/licence-document', requireAuth, auditRead, download((req) => openFacilityLicence(actor(req), id(req, 'facilityId'))));

// ------------------------------------------------------------------ lab result files
r.post('/laboratory/:facilityId/results/:resultId/file', requireAuth, singleUpload, auditActivity, wrap((req) => attachResultFile(actor(req), id(req, 'facilityId'), id(req, 'resultId'), req.file), 201));
r.get('/lab-results/:resultId/file', requireAuth, auditRead, download(async (req) => {
  const { patientUserId, file, data } = await openResultFile(actor(req), id(req, 'resultId'));
  return { file, data, subject: patientUserId };
}));

// ------------------------------------------------------------------ PF21 background jobs
const admin = [requireAuth, requireRole(['admin', 'super_admin'])];
r.get('/admin/jobs', ...admin, wrap(() => jobOverview()));
r.get('/admin/jobs/list', ...admin, wrap((req) =>
  listJobs(parse(z.enum(['failed', 'waiting', 'active', 'delayed', 'completed']).default('failed'), req.query.state), Number(req.query.limit) || 50)));
r.post('/admin/jobs/:jobId/retry', ...admin, auditActivity, wrap((req) =>
  retryJob(parse(z.string().min(1).max(200).regex(/^[A-Za-z0-9:_-]+$/), req.params.jobId))));
