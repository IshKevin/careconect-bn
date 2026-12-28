import fs from 'fs';
import path from 'path';
import { and, asc, desc, eq, inArray } from 'drizzle-orm';
import { db } from '../config/database';
import { config } from '../config/env';
import { logger } from '../config/logger';
import {
  documentExtractionItems,
  documentExtractions,
  patientAllergies,
  patientDocuments,
  patientMedicalHistory,
  patientMedications,
  patients,
  userProfiles,
  type DocumentExtractionItem,
} from '../db/schemas';
import { AuthorizationError, ConflictError, NotFoundError, ServiceUnavailableError, ValidationError } from '../utils/errors';
import { canReadMedicalRecord, canWriteMedicalRecord, type AccessRequester } from './access.service';
import { callAi, type DocumentsResult } from './ai-client.service';
import { releaseCheck } from './clinical-release.service';
import { assertConsent } from './consent.service';
import { documentAccess } from './document.service';
import { getFileRow, readFile } from './file.service';

// AI11: "Extract relevant information from uploaded documents. Extracted information retains its source
// and verification status."
//   - Runs on one of the patient's stored documents (PF18), only once the file passed the malware scan.
//   - Needs the patient's AI-assistance consent and the documents AI switch (AI16 kill switch).
//   - What may be extracted is the clinical list in isanomed-clinical (DOCUMENT_EXTRACTION_LIST, DRAFT):
//     refused where drafts are not allowed, so production says it is not available yet.
//   - Every item keeps the document, the page and the quoted text, and starts 'unverified'. Nothing is
//     added to the record automatically: the patient or a clinician reviews each item, and only an
//     accepted item is written, marked with source 'document', the document it came from, and who
//     verified it (a clinician's acceptance also marks the entry clinician-verified).

type RecordKind = 'medication' | 'allergy' | 'history';
interface ExtractionKind {
  kind: string;
  description: string;
  label: { en: string; rw?: string | null };
  recordKind: RecordKind | null;
}
interface ExtractionList {
  id: string;
  version: string;
  status: 'draft' | 'approved' | 'retired';
  kinds: ExtractionKind[];
}

export const loadExtractionList = (): ExtractionList | null => {
  const [id, version] = config.clinicalContent.documentExtractionList.split('@');
  try {
    const file = path.join(path.resolve(process.cwd(), config.clinicalContent.dir), 'clinical-content', id, `${version}.json`);
    const doc = JSON.parse(fs.readFileSync(file, 'utf8')) as ExtractionList;
    if (doc.id !== id || doc.version !== version || !Array.isArray(doc.kinds) || !doc.kinds.length) throw new Error('malformed');
    return doc;
  } catch (error) {
    logger.error(`Document extraction list could not be loaded: ${error instanceof Error ? error.message : String(error)}`);
    return null;
  }
};

const usableList = () => {
  const list = loadExtractionList();
  return list && releaseCheck(list).usable ? list : null;
};

const NOT_AVAILABLE = 'Reading documents with AI is not available yet.';
const FAILURE_MESSAGES: Record<string, string> = {
  DISABLED: 'Reading documents with AI is switched off at the moment.',
  DEGRADED: 'Reading documents with AI is not available right now. Try again later.',
  UNREADABLE_DOCUMENT: 'This document could not be read. A scanned PDF has no text to read: upload a clear photo of each page instead.',
  INVALID_OUTPUT: 'Nothing in this document could be traced back to its text, so no suggestions were kept.',
};

const isClinician = (u: AccessRequester) => u.userType === 'doctor' || u.userType === 'nurse';

const names = async (userIds: (string | null)[]) => {
  const ids = [...new Set(userIds.filter((x): x is string => Boolean(x)))];
  if (!ids.length) return new Map<string, string>();
  const rows = await db.select({ id: userProfiles.userId, f: userProfiles.firstName, l: userProfiles.lastName }).from(userProfiles).where(inArray(userProfiles.userId, ids));
  return new Map(rows.map((r) => [r.id, `${r.f ?? ''} ${r.l ?? ''}`.trim()]));
};

const itemView = (i: DocumentExtractionItem, who: Map<string, string>, labels: Map<string, string>) => ({
  itemId: i.itemId,
  documentId: i.documentId,
  kind: i.kind,
  kindLabel: labels.get(i.kind) ?? i.kind,
  text: i.text,
  detail: i.detail,
  page: i.page,
  sourceQuote: i.sourceQuote,
  quoteChecked: i.quoteChecked,
  status: i.status,
  acceptedText: i.acceptedText,
  acceptedDetail: i.acceptedDetail,
  reviewedBy: i.reviewedBy ? { userId: i.reviewedBy, name: who.get(i.reviewedBy) || null, role: i.reviewerRole } : null,
  reviewedAt: i.reviewedAt,
  reviewNote: i.reviewNote,
  recordKind: i.recordKind,
  recordId: i.recordId,
});

const kindLabels = () => new Map((loadExtractionList()?.kinds ?? []).map((k) => [k.kind, k.label.en]));

const extractionsView = async (documentId: string) => {
  const runs = await db.select().from(documentExtractions).where(eq(documentExtractions.documentId, documentId)).orderBy(desc(documentExtractions.createdAt)).limit(10);
  const items = runs.length
    ? await db
        .select()
        .from(documentExtractionItems)
        .where(inArray(documentExtractionItems.extractionId, runs.map((r) => r.extractionId)))
        .orderBy(asc(documentExtractionItems.page), asc(documentExtractionItems.createdAt))
    : [];
  const who = await names(items.map((i) => i.reviewedBy));
  const labels = kindLabels();
  return runs.map((r) => ({
    extractionId: r.extractionId,
    documentId: r.documentId,
    status: r.status,
    message: r.status === 'failed' ? FAILURE_MESSAGES[r.errorCode ?? ''] ?? 'The document could not be read with AI right now.' : null,
    listVersion: r.listVersion,
    pages: r.pages,
    textLayer: r.textLayer,
    notice: r.notice,
    createdAt: r.createdAt,
    items: items.filter((i) => i.extractionId === r.extractionId).map((i) => itemView(i, who, labels)),
  }));
};

export const extractionAvailability = () => {
  const list = usableList();
  return {
    available: Boolean(list),
    draft: list?.status === 'draft',
    kinds: (list?.kinds ?? []).map((k) => ({ kind: k.kind, label: k.label.en })),
    message: list ? null : NOT_AVAILABLE,
  };
};

export const listExtractions = async (actor: AccessRequester, documentId: string) => {
  const { doc } = await documentAccess(actor, documentId);
  return { ...extractionAvailability(), patientUserId: doc.patientUserId, extractions: await extractionsView(documentId) };
};

/** Reads one document with the AI service. Items are stored as unverified suggestions. */
export const extractDocument = async (actor: AccessRequester, documentId: string, language = 'en') => {
  const { doc } = await documentAccess(actor, documentId);
  const list = usableList();
  if (!list) throw new ServiceUnavailableError(NOT_AVAILABLE);
  await assertConsent(
    doc.patientUserId,
    'ai_assistance',
    actor.userId === doc.patientUserId
      ? 'Reading documents uses AI. Turn on "AI assistance" in your privacy choices to use it.'
      : 'The patient has not agreed to AI assistance, so their documents cannot be read with AI.',
  );
  const file = await getFileRow(doc.fileId);
  const scanned = file?.scanStatus === 'clean' || (file?.scanStatus === 'not_scanned' && config.storage.scan === 'none');
  if (!file || !scanned) throw new ConflictError('This document has not passed the malware check yet, so it cannot be read');
  const { data } = await readFile(doc.fileId);

  const listRef = `${list.id}@${list.version}`;
  const kinds = new Set(list.kinds.map((k) => k.kind));
  const outcome = await callAi(
    'documents',
    {
      document: { id: doc.documentId, contentType: file.contentType, data: data.toString('base64') },
      extractable: list.kinds.map((k) => ({ kind: k.kind, description: k.description })),
      list: { id: list.id, version: list.version },
      language: language === 'rw' ? 'rw' : 'en',
    },
    { intakeId: null, patientUserId: doc.patientUserId, contentVersion: listRef },
    // The AI service already checked quotes against the pages; here, only kinds on our list are kept.
    (result: DocumentsResult) => {
      const items = result.items.filter((i) => kinds.has(i.kind) && i.page <= result.pages);
      return { result: { ...result, items }, removed: result.items.length - items.length };
    },
  );

  if (!outcome.ok) {
    await db.insert(documentExtractions).values({
      documentId: doc.documentId,
      patientUserId: doc.patientUserId,
      requestedBy: actor.userId,
      runId: outcome.runId,
      listVersion: listRef,
      status: 'failed',
      errorCode: outcome.code.slice(0, 40),
    });
  } else {
    const r = outcome.result;
    await db.transaction(async (tx) => {
      const [run] = await tx
        .insert(documentExtractions)
        .values({
          documentId: doc.documentId,
          patientUserId: doc.patientUserId,
          requestedBy: actor.userId,
          runId: outcome.runId,
          listVersion: listRef,
          status: 'completed',
          pages: r.pages,
          textLayer: r.textLayer,
          notice: r.notice.slice(0, 500),
        })
        .returning();
      if (r.items.length) {
        await tx.insert(documentExtractionItems).values(
          r.items.map((i) => ({
            extractionId: run.extractionId,
            documentId: doc.documentId,
            patientUserId: doc.patientUserId,
            kind: i.kind,
            text: i.text,
            detail: i.detail ?? null,
            page: i.page,
            sourceQuote: i.sourceQuote,
            quoteChecked: i.quoteChecked,
          })),
        );
      }
    });
  }
  const [latest] = await extractionsView(documentId);
  return { ...extractionAvailability(), patientUserId: doc.patientUserId, extraction: latest };
};

export interface ReviewInput {
  decision: 'accept' | 'reject';
  /** Corrected wording, when the reviewer fixes what the AI read. The AI's own text is kept. */
  text?: string;
  detail?: string | null;
  note?: string;
}

const writeRecord = async (
  tx: Pick<typeof db, 'insert'>,
  recordKind: RecordKind,
  patientId: string,
  values: { text: string; detail: string | null; note: string; documentId: string; verifiedBy: string | null },
) => {
  const verification = values.verifiedBy
    ? { verificationStatus: 'verified' as const, verifiedBy: values.verifiedBy, verifiedAt: new Date() }
    : { verificationStatus: 'unverified' as const };
  const common = { patientId, source: 'document' as const, sourceDocumentId: values.documentId, ...verification };
  if (recordKind === 'medication') {
    const [row] = await tx
      .insert(patientMedications)
      .values({ ...common, medicationName: values.text.slice(0, 255), dosage: values.detail?.slice(0, 100) ?? null })
      .returning({ id: patientMedications.medicationId });
    return row.id;
  }
  if (recordKind === 'allergy') {
    const [row] = await tx
      .insert(patientAllergies)
      .values({ ...common, allergenType: 'other', allergenName: values.text.slice(0, 255), treatmentNotes: [values.detail, values.note].filter(Boolean).join('\n'), verifiedByDoctor: Boolean(values.verifiedBy) })
      .returning({ id: patientAllergies.allergyId });
    return row.id;
  }
  const [row] = await tx
    .insert(patientMedicalHistory)
    .values({ ...common, conditionType: 'chronic_condition', conditionName: values.text.slice(0, 255), notes: [values.detail, values.note].filter(Boolean).join('\n'), documentedBy: values.verifiedBy })
    .returning({ id: patientMedicalHistory.historyId });
  return row.id;
};

/** The patient, or a clinician who may see the document, accepts or rejects one suggestion. */
export const reviewItem = async (actor: AccessRequester, itemId: string, input: ReviewInput) => {
  const [item] = await db.select().from(documentExtractionItems).where(eq(documentExtractionItems.itemId, itemId)).limit(1);
  if (!item) throw new NotFoundError('Suggestion');
  const { doc } = await documentAccess(actor, item.documentId).catch(() => {
    throw new NotFoundError('Suggestion');
  });
  const isPatient = actor.userType === 'patient' && actor.userId === item.patientUserId;
  const clinician = isClinician(actor) && (await canReadMedicalRecord(actor, item.patientUserId));
  if (!isPatient && !clinician) throw new AuthorizationError('Only the patient or their care team can review these suggestions');
  if (item.status !== 'unverified') throw new ConflictError('This suggestion has already been reviewed');

  const reviewed = { reviewedBy: actor.userId, reviewerRole: isPatient ? 'patient' : actor.userType, reviewedAt: new Date(), reviewNote: input.note?.trim() || null };
  if (input.decision === 'reject') {
    const [row] = await db
      .update(documentExtractionItems)
      .set({ status: 'rejected', ...reviewed })
      .where(and(eq(documentExtractionItems.itemId, itemId), eq(documentExtractionItems.status, 'unverified')))
      .returning();
    if (!row) throw new ConflictError('This suggestion has already been reviewed');
    return itemView(row, await names([row.reviewedBy]), kindLabels());
  }

  // ACC-6: accepting a suggestion adds it to the clinical file, which only the treating doctor changes.
  // The patient can still reject a suggestion that is wrong.
  if (isPatient || !(await canWriteMedicalRecord(actor, item.patientUserId))) {
    throw new AuthorizationError('Only the treating doctor adds items to the medical record. You can reject a suggestion that is wrong.');
  }
  const text = (input.text ?? item.text).trim();
  const detail = input.detail === undefined ? item.detail : input.detail?.trim() || null;
  if (!text) throw new ValidationError('The accepted text cannot be empty');
  const recordKind = loadExtractionList()?.kinds.find((k) => k.kind === item.kind)?.recordKind ?? null;
  const [patient] = await db.select({ patientId: patients.patientId }).from(patients).where(eq(patients.userId, item.patientUserId)).limit(1);
  if (recordKind && !patient) throw new NotFoundError('Patient profile');
  const note = `From the document "${doc.title}", page ${item.page}.`;

  const row = await db.transaction(async (tx) => {
    const recordId = recordKind && patient
      ? await writeRecord(tx, recordKind, patient.patientId, { text, detail, note, documentId: item.documentId, verifiedBy: isPatient ? null : actor.userId })
      : null;
    const [updated] = await tx
      .update(documentExtractionItems)
      .set({
        status: 'accepted',
        ...reviewed,
        acceptedText: text !== item.text ? text : null,
        acceptedDetail: detail !== item.detail ? detail : null,
        recordKind,
        recordId,
      })
      .where(and(eq(documentExtractionItems.itemId, itemId), eq(documentExtractionItems.status, 'unverified')))
      .returning();
    if (!updated) throw new ConflictError('This suggestion has already been reviewed');
    return updated;
  });
  return itemView(row, await names([row.reviewedBy]), kindLabels());
};

/** Suggestions waiting for review on documents the patient shared with the care team. */
export const clinicianQueue = async (user: AccessRequester) => {
  if (!isClinician(user)) throw new AuthorizationError('Only clinicians review document suggestions');
  const rows = await db
    .select({ i: documentExtractionItems, title: patientDocuments.title, first: userProfiles.firstName, last: userProfiles.lastName })
    .from(documentExtractionItems)
    .innerJoin(patientDocuments, eq(patientDocuments.documentId, documentExtractionItems.documentId))
    .leftJoin(userProfiles, eq(userProfiles.userId, documentExtractionItems.patientUserId))
    .where(and(eq(documentExtractionItems.status, 'unverified'), eq(patientDocuments.sharedWithCareTeam, true)))
    .orderBy(asc(documentExtractionItems.createdAt))
    .limit(500);
  const allowed = new Map<string, boolean>();
  const labels = kindLabels();
  const byDocument = new Map<string, { documentId: string; title: string; patientUserId: string; patientName: string; items: ReturnType<typeof itemView>[] }>();
  for (const { i, title, first, last } of rows) {
    if (!allowed.has(i.patientUserId)) allowed.set(i.patientUserId, await canReadMedicalRecord(user, i.patientUserId));
    if (!allowed.get(i.patientUserId)) continue;
    const entry = byDocument.get(i.documentId) ?? { documentId: i.documentId, title, patientUserId: i.patientUserId, patientName: [first, last].filter(Boolean).join(' ') || 'Patient', items: [] };
    entry.items.push(itemView(i, new Map(), labels));
    byDocument.set(i.documentId, entry);
  }
  return { ...extractionAvailability(), documents: [...byDocument.values()].slice(0, 100) };
};

export const itemPatient = async (itemId: string) => {
  const [row] = await db.select({ p: documentExtractionItems.patientUserId }).from(documentExtractionItems).where(eq(documentExtractionItems.itemId, itemId)).limit(1);
  return row?.p ?? null;
};
