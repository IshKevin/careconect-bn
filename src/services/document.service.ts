import { and, desc, eq, isNull } from 'drizzle-orm';
import { db } from '../config/database';
import {
  facilities,
  labOrderItems,
  labOrders,
  labResults,
  patientDocuments,
  professionalCredentials,
  type DocumentCategory,
  type PatientDocument,
} from '../db/schemas';
import { AuthorizationError, ConflictError, NotFoundError } from '../utils/errors';
import { canReadMedicalRecord } from './access.service';
import { assertCanManageFacility, isPlatformAdmin, type FacilityActor } from './facility-access.service';
import { assertResultAuthor, labMember } from './laboratory.service';
import { getFileRow, presentFile, readFile, removeFile, storeFile, type UploadedFile } from './file.service';

/**
 * Who may upload and open which files (PF18 "files cannot be retrieved without authorization").
 *
 * - Patient documents (PA08): the patient, and a sponsor the patient gave medical access. Clinicians
 *   who care for the patient see only the documents the patient shared with the care team.
 *   Platform admins do not see patient documents.
 * - Licence documents: the professional who holds the credential, and platform admins reviewing it.
 * - Facility licences: that facility's administrators, and platform admins.
 * - Lab result files: before release, that laboratory's staff; after release, whoever may read the
 *   result (the patient, their care team, a sponsor with medical access).
 */

type Actor = FacilityActor;
const isClinician = (a: Actor) => a.userType === 'doctor' || a.userType === 'nurse';

// ---------------------------------------------------------------------------------------- PA08

/** The patient, or a sponsor with medical access, manage the patient's documents. */
const canManagePatientDocuments = async (actor: Actor, patientUserId: string) => {
  if (actor.userType === 'patient' && actor.userId === patientUserId) return true;
  if (actor.userType === 'sponsor' || actor.userType === 'patient') return canReadMedicalRecord(actor, patientUserId);
  return false;
};

const documentView = async (actor: Actor, patientUserId: string): Promise<'all' | 'shared'> => {
  if (await canManagePatientDocuments(actor, patientUserId)) return 'all';
  if (isClinician(actor) && (await canReadMedicalRecord(actor, patientUserId))) return 'shared';
  throw new AuthorizationError('You do not have permission to see this patient’s documents');
};

const presentDocument = async (doc: PatientDocument) => ({
  documentId: doc.documentId,
  patientUserId: doc.patientUserId,
  title: doc.title,
  category: doc.category,
  documentDate: doc.documentDate,
  notes: doc.notes,
  sharedWithCareTeam: doc.sharedWithCareTeam,
  uploadedBy: doc.uploadedBy,
  createdAt: doc.createdAt,
  updatedAt: doc.updatedAt,
  file: presentFile(await getFileRow(doc.fileId)),
});

export interface DocumentInput {
  title: string;
  category: DocumentCategory;
  documentDate?: string | null;
  notes?: string | null;
  sharedWithCareTeam?: boolean;
}

export const uploadPatientDocument = async (actor: Actor, patientUserId: string, file: UploadedFile | undefined, input: DocumentInput) => {
  if (!(await canManagePatientDocuments(actor, patientUserId))) throw new AuthorizationError('You cannot add documents to this patient’s record');
  const stored = await storeFile({ purpose: 'patient_document', ownerUserId: actor.userId, subjectUserId: patientUserId, file });
  const [doc] = await db
    .insert(patientDocuments)
    .values({
      patientUserId,
      fileId: stored.fileId,
      title: input.title.trim(),
      category: input.category,
      documentDate: input.documentDate ?? null,
      notes: input.notes?.trim() || null,
      sharedWithCareTeam: input.sharedWithCareTeam ?? false,
      uploadedBy: actor.userId,
    })
    .returning();
  return presentDocument(doc);
};

export const listPatientDocuments = async (actor: Actor, patientUserId: string) => {
  const view = await documentView(actor, patientUserId);
  const rows = await db
    .select()
    .from(patientDocuments)
    .where(and(
      eq(patientDocuments.patientUserId, patientUserId),
      isNull(patientDocuments.deletedAt),
      ...(view === 'shared' ? [eq(patientDocuments.sharedWithCareTeam, true)] : []),
    ))
    .orderBy(desc(patientDocuments.createdAt))
    .limit(200);
  return Promise.all(rows.map(presentDocument));
};

const loadDocument = async (documentId: string) => {
  const [doc] = await db.select().from(patientDocuments).where(eq(patientDocuments.documentId, documentId)).limit(1);
  if (!doc || doc.deletedAt) throw new NotFoundError('Document');
  return doc;
};

/**
 * Reads a file the actor is allowed to see. If the read is refused after that (still being checked,
 * infected, damaged), the error carries the patient so the refused attempt is audited against them
 * and shows in their access history.
 */
const readFor = async (patientUserId: string, fileId: string | null | undefined) => {
  try {
    return { patientUserId, ...(await readFile(fileId)) };
  } catch (err) {
    if (err && typeof err === 'object') (err as { auditSubjectUserId?: string }).auditSubjectUserId = patientUserId;
    throw err;
  }
};

/** Returns the file to send; the caller audits the read with the patient as subject. */
export const openPatientDocument = async (actor: Actor, documentId: string) => {
  const doc = await loadDocument(documentId);
  const view = await documentView(actor, doc.patientUserId).catch(() => null);
  // Someone who may not see it is told it does not exist, so ids cannot be probed.
  if (!view || (view === 'shared' && !doc.sharedWithCareTeam)) throw new NotFoundError('Document');
  return readFor(doc.patientUserId, doc.fileId);
};

/**
 * AI11: a document with what the actor may do with it: 'all' (the patient, or a sponsor with
 * medical access) or 'shared' (a clinician, only when the patient shared it). Not found otherwise.
 */
export const documentAccess = async (actor: Actor, documentId: string) => {
  const doc = await loadDocument(documentId);
  const view = await documentView(actor, doc.patientUserId).catch(() => null);
  if (!view || (view === 'shared' && !doc.sharedWithCareTeam)) throw new NotFoundError('Document');
  return { doc, view };
};

export const updatePatientDocument = async (actor: Actor, documentId: string, changes: Partial<DocumentInput>) => {
  const doc = await loadDocument(documentId);
  if (!(await canManagePatientDocuments(actor, doc.patientUserId))) throw new NotFoundError('Document');
  const [row] = await db
    .update(patientDocuments)
    .set({
      ...(changes.title !== undefined ? { title: changes.title.trim() } : {}),
      ...(changes.category !== undefined ? { category: changes.category } : {}),
      ...(changes.documentDate !== undefined ? { documentDate: changes.documentDate } : {}),
      ...(changes.notes !== undefined ? { notes: changes.notes?.trim() || null } : {}),
      ...(changes.sharedWithCareTeam !== undefined ? { sharedWithCareTeam: changes.sharedWithCareTeam } : {}),
      updatedAt: new Date(),
    })
    .where(eq(patientDocuments.documentId, documentId))
    .returning();
  return presentDocument(row);
};

export const deletePatientDocument = async (actor: Actor, documentId: string) => {
  const doc = await loadDocument(documentId);
  if (!(await canManagePatientDocuments(actor, doc.patientUserId))) throw new NotFoundError('Document');
  await db.update(patientDocuments).set({ deletedAt: new Date(), updatedAt: new Date() }).where(eq(patientDocuments.documentId, documentId));
  await removeFile(doc.fileId, actor.userId);
  return { documentId, deleted: true };
};

// ---------------------------------------------------------------------- credential documents

const loadCredential = async (credentialId: string) => {
  const [credential] = await db.select().from(professionalCredentials).where(eq(professionalCredentials.credentialId, credentialId)).limit(1);
  if (!credential) throw new NotFoundError('Credential');
  return credential;
};

/** The holder attaches a copy of their licence while it waits for review. Once reviewed it is fixed; a rejected holder submits a new credential. */
export const attachCredentialDocument = async (actor: Actor, credentialId: string, file: UploadedFile | undefined) => {
  const credential = await loadCredential(credentialId);
  if (credential.userId !== actor.userId) throw new NotFoundError('Credential');
  if (credential.status !== 'pending') throw new ConflictError('A document can only be added while the licence is waiting for review');
  const stored = await storeFile({ purpose: 'credential_document', ownerUserId: actor.userId, subjectUserId: actor.userId, file });
  await db.update(professionalCredentials).set({ documentFileId: stored.fileId }).where(eq(professionalCredentials.credentialId, credentialId));
  if (credential.documentFileId) await removeFile(credential.documentFileId, actor.userId);
  return { credentialId, document: presentFile(stored) };
};

export const openCredentialDocument = async (actor: Actor, credentialId: string) => {
  const credential = await loadCredential(credentialId);
  if (credential.userId !== actor.userId && !isPlatformAdmin(actor)) throw new NotFoundError('Credential');
  if (!credential.documentFileId) throw new NotFoundError('Licence document');
  return { subjectUserId: credential.userId, ...(await readFile(credential.documentFileId)) };
};

export const credentialDocumentInfo = async (documentFileId: string | null | undefined) => presentFile(await getFileRow(documentFileId));

// ------------------------------------------------------------------------- facility licences

export const attachFacilityLicence = async (actor: Actor, facilityId: string, file: UploadedFile | undefined) => {
  const { facility } = await assertCanManageFacility(actor, facilityId);
  const stored = await storeFile({ purpose: 'facility_licence', ownerUserId: actor.userId, file });
  await db.update(facilities).set({ licenceFileId: stored.fileId, updatedAt: new Date() }).where(eq(facilities.facilityId, facilityId));
  if (facility.licenceFileId) await removeFile(facility.licenceFileId, actor.userId);
  return { facilityId, document: presentFile(stored) };
};

export const openFacilityLicence = async (actor: Actor, facilityId: string) => {
  const { facility } = await assertCanManageFacility(actor, facilityId);
  if (!facility.licenceFileId) throw new NotFoundError('Licence document');
  return readFile(facility.licenceFileId);
};

// ------------------------------------------------------------------------ lab result files

const resultRow = async (resultId: string) => {
  const [row] = await db
    .select({ result: labResults, order: labOrders })
    .from(labResults)
    .innerJoin(labOrderItems, eq(labOrderItems.itemId, labResults.itemId))
    .innerJoin(labOrders, eq(labOrders.orderId, labOrderItems.orderId))
    .where(eq(labResults.resultId, resultId))
    .limit(1);
  if (!row) throw new NotFoundError('Result');
  return row;
};

/** The laboratory attaches its report to a result before release. A released result is never changed. */
export const attachResultFile = async (actor: Actor, facilityId: string, resultId: string, file: UploadedFile | undefined) => {
  await assertResultAuthor(actor, facilityId);
  const { result, order } = await resultRow(resultId);
  if (order.facilityId !== facilityId) throw new NotFoundError('Result');
  if (result.status !== 'preliminary') throw new ConflictError('A file can only be attached before the result is released');
  const stored = await storeFile({ purpose: 'lab_result_attachment', ownerUserId: actor.userId, subjectUserId: order.patientUserId, file });
  const [updated] = await db
    .update(labResults)
    .set({ attachmentFileId: stored.fileId })
    .where(and(eq(labResults.resultId, resultId), eq(labResults.status, 'preliminary')))
    .returning({ id: labResults.resultId });
  if (!updated) {
    await removeFile(stored.fileId, actor.userId);
    throw new ConflictError('Someone released or discarded this result. Refresh and try again');
  }
  if (result.attachmentFileId) await removeFile(result.attachmentFileId, actor.userId);
  return { resultId, attachment: presentFile(stored) };
};

export const openResultFile = async (actor: Actor, resultId: string) => {
  const { result, order } = await resultRow(resultId);
  if (!result.attachmentFileId) throw new NotFoundError('Result file');
  if (result.status === 'released' || result.status === 'superseded') {
    const self = actor.userType === 'patient' && actor.userId === order.patientUserId;
    const labStaff = await labMember(actor, order.facilityId).then(() => true, () => false);
    if (!self && !labStaff && !(await canReadMedicalRecord(actor, order.patientUserId))) throw new NotFoundError('Result file');
  } else {
    // Not released: only the laboratory sees it.
    await labMember(actor, order.facilityId).catch(() => {
      throw new NotFoundError('Result file');
    });
  }
  return readFor(order.patientUserId, result.attachmentFileId);
};
