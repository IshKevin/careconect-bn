import { createHmac, randomUUID } from 'crypto';
import { sql } from 'drizzle-orm';
import { config } from '../config/env';
import { AuthorizationError, ConflictError, NotFoundError, ValidationError } from '../utils/errors';
import { callPartner, getPartner, PartnerCallError, partnerUsable, rows } from './partner-client.service';

// CC12: identity checks.
//
// An admin checks a person's identity document, either by seeing it (manual) or through an
// approved identity provider (isanomed-contracts identity v1). The document number is never
// stored: only a keyed digest (to tell whether the same document was checked again) and its last
// four characters. A person is shown as verified only while their latest check, not revoked, says
// "verified". A check that did not match or could not run never shows as verified.

const DOC_TYPES = ['national_id', 'passport', 'refugee_id'] as const;
export type DocumentType = (typeof DOC_TYPES)[number];

const iso = (v: unknown) => (v ? new Date(v as string).toISOString() : null);
const normalise = (n: string) => n.replace(/[\s-]/g, '').toUpperCase();
const documentDigest = (type: string, number: string) =>
  createHmac('sha256', `identity-document:${config.encryption.key}`).update(`${type}:${normalise(number)}`).digest('hex');

const present = (r: Record<string, unknown>) => ({
  verificationId: String(r.verification_id),
  userId: String(r.user_id),
  documentType: r.document_type as DocumentType,
  documentLast4: r.document_last4 as string,
  source: r.source as 'manual' | 'integration',
  partnerName: (r.partner_name as string) ?? null,
  result: r.result as 'verified' | 'not_matched' | 'error',
  reference: (r.reference as string) ?? null,
  note: (r.note as string) ?? null,
  checkedBy: (r.checked_by as string) ?? null,
  checkedAt: iso(r.checked_at),
  revokedAt: iso(r.revoked_at),
  revokeReason: (r.revoke_reason as string) ?? null,
});

const history = async (userId: string) =>
  (
    await rows(sql`SELECT v.*, p.name AS partner_name FROM identity_verifications v LEFT JOIN integration_partners p ON p.partner_id = v.partner_id
      WHERE v.user_id = ${userId} ORDER BY v.checked_at DESC`)
  ).map(present);

/** The identity state shown for a person. Only a confirmed, unrevoked check counts. */
export const identityStatus = async (userId: string) => {
  const checks = await history(userId);
  const latest = checks.find((c) => !c.revokedAt) ?? null;
  const verified = latest?.result === 'verified';
  return {
    status: verified ? ('verified' as const) : latest ? ('not_verified' as const) : ('not_checked' as const),
    // What the latest check said, so a failed or broken check is visible as such.
    latestResult: latest?.result ?? null,
    verifiedAt: verified ? latest!.checkedAt : null,
    source: verified ? latest!.source : null,
    partnerName: verified ? latest!.partnerName : null,
    documentType: latest?.documentType ?? null,
    documentLast4: latest?.documentLast4 ?? null,
  };
};

export const identityDetail = async (userId: string) => {
  const [u] = await rows(sql`SELECT user_id FROM users WHERE user_id = ${userId}`);
  if (!u) throw new NotFoundError('User');
  return { ...(await identityStatus(userId)), checks: await history(userId) };
};

const assertDoc = (type: string, number: string) => {
  if (!DOC_TYPES.includes(type as DocumentType)) throw new ValidationError('Unknown document type');
  const n = normalise(number ?? '');
  if (n.length < 5 || n.length > 30 || !/^[A-Z0-9]+$/.test(n)) throw new ValidationError('Enter the document number as printed (letters and digits)');
  return n;
};

const insert = async (userId: string, v: { documentType: string; documentNumber: string; source: 'manual' | 'integration'; partnerId?: string | null; result: string; reference?: string | null; note?: string | null; checkedBy: string }) => {
  const n = normalise(v.documentNumber);
  await rows(sql`
    INSERT INTO identity_verifications (user_id, document_type, document_digest, document_last4, source, partner_id, result, reference, note, checked_by)
    VALUES (${userId}, ${v.documentType}, ${documentDigest(v.documentType, n)}, ${n.slice(-4)}, ${v.source}, ${v.partnerId ?? null}, ${v.result},
      ${v.reference ?? null}, ${v.note ?? null}, ${v.checkedBy})`);
  return identityDetail(userId);
};

/** An admin saw the document. Nobody checks their own identity. */
export const recordManualIdentityCheck = async (
  adminUserId: string,
  userId: string,
  input: { documentType: string; documentNumber: string; result: 'verified' | 'not_matched'; reference?: string; note?: string },
) => {
  if (adminUserId === userId) throw new AuthorizationError('Nobody verifies their own identity');
  assertDoc(input.documentType, input.documentNumber);
  if (input.result === 'not_matched' && !input.note?.trim()) throw new ValidationError('Say what did not match');
  await identityDetail(userId);
  return insert(userId, { ...input, source: 'manual', checkedBy: adminUserId, note: input.note?.trim(), reference: input.reference?.trim() });
};

/** Ask the approved identity provider. An error is recorded as an error. */
export const checkIdentityWithProvider = async (adminUserId: string, userId: string, input: { documentType: string; documentNumber: string; partnerId: string }) => {
  if (adminUserId === userId) throw new AuthorizationError('Nobody verifies their own identity');
  const number = assertDoc(input.documentType, input.documentNumber);
  const partner = await getPartner(input.partnerId, 'identity');
  if (!partnerUsable(partner)) throw new ConflictError('This identity provider is not connected. Record a check of the document instead.');
  const [p] = await rows(sql`SELECT first_name, last_name, date_of_birth FROM user_profiles WHERE user_id = ${userId}`);
  if (!p) throw new NotFoundError('User');
  const requestId = randomUUID();
  try {
    const answer = await callPartner(partner, 'identity', {
      requestId,
      documentType: input.documentType,
      documentNumber: number,
      firstName: p.first_name,
      lastName: p.last_name,
      dateOfBirth: p.date_of_birth ? new Date(p.date_of_birth as string).toISOString().slice(0, 10) : null,
    });
    const ok = (answer.result === 'verified' || answer.result === 'not_matched') && typeof answer.reference === 'string' && answer.reference.length > 0 && answer.reference.length <= 200;
    if (!ok) throw new PartnerCallError(`${partner.name} answered outside the agreed format`, 'bad_response');
    return insert(userId, { documentType: input.documentType, documentNumber: number, source: 'integration', partnerId: partner.partnerId, result: answer.result as string, reference: answer.reference as string, checkedBy: adminUserId });
  } catch (error) {
    if (!(error instanceof PartnerCallError)) throw error;
    return insert(userId, { documentType: input.documentType, documentNumber: number, source: 'integration', partnerId: partner.partnerId, result: 'error', reference: requestId, note: error.message, checkedBy: adminUserId });
  }
};

export const revokeIdentityCheck = async (adminUserId: string, verificationId: string, reason: string) => {
  if (!reason || reason.trim().length < 5) throw new ValidationError('Say why');
  const [r] = await rows(sql`UPDATE identity_verifications SET revoked_at = now(), revoked_by = ${adminUserId}, revoke_reason = ${reason.trim()}
    WHERE verification_id = ${verificationId} AND revoked_at IS NULL RETURNING user_id`);
  if (!r) throw new NotFoundError('Active identity check');
  return identityDetail(String(r.user_id));
};
