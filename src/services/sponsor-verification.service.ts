import { sql } from 'drizzle-orm';
import { AuthorizationError, ConflictError, NotFoundError, ValidationError } from '../utils/errors';
import { rows } from './partner-client.service';

// CC04: sponsors say who they are and an admin verifies them.
//
// Restricted workflows (draft choice, to confirm):
//   - an unverified sponsor can never be given medical access to a patient's records, and access
//     granted earlier stops working until the sponsor is verified again;
//   - an organization sponsors nobody until it is verified;
//   - a rejected or suspended sponsor cannot ask to sponsor anyone.
// An individual who is not yet verified can still ask to be linked, book and pay: those give no
// clinical information.

export type SponsorStatus = 'unverified' | 'pending' | 'verified' | 'rejected' | 'suspended';

export interface SponsorProfile {
  userId: string;
  sponsorType: 'individual' | 'organization';
  organizationName: string | null;
  registrationNumber: string | null;
  country: string | null;
  evidenceReference: string | null;
  status: SponsorStatus;
  submittedAt: string | null;
  decidedAt: string | null;
  decisionNote: string | null;
}

const iso = (v: unknown) => (v ? new Date(v as string).toISOString() : null);
const present = (r: Record<string, unknown>): SponsorProfile => ({
  userId: String(r.user_id),
  sponsorType: r.sponsor_type as SponsorProfile['sponsorType'],
  organizationName: (r.organization_name as string) ?? null,
  registrationNumber: (r.registration_number as string) ?? null,
  country: (r.country as string) ?? null,
  evidenceReference: (r.evidence_reference as string) ?? null,
  status: r.status as SponsorStatus,
  submittedAt: iso(r.submitted_at),
  decidedAt: iso(r.decided_at),
  decisionNote: (r.decision_note as string) ?? null,
});

const ensureProfile = async (userId: string) => {
  await rows(sql`INSERT INTO sponsor_profiles (user_id) SELECT user_id FROM users WHERE user_id = ${userId} AND user_type = 'sponsor' ON CONFLICT DO NOTHING`);
  const [r] = await rows(sql`SELECT * FROM sponsor_profiles WHERE user_id = ${userId}`);
  return r;
};

const event = (userId: string, action: string, toStatus: SponsorStatus, actorUserId: string, note?: string | null) =>
  rows(sql`INSERT INTO sponsor_profile_events (user_id, action, to_status, note, actor_user_id) VALUES (${userId}, ${action}, ${toStatus}, ${note ?? null}, ${actorUserId})`);

/** The verification state of a sponsor account; null for accounts that are not sponsors. */
export const sponsorStatus = async (userId: string): Promise<{ status: SponsorStatus; sponsorType: string } | null> => {
  const [u] = await rows<{ user_type: string }>(sql`SELECT user_type FROM users WHERE user_id = ${userId}`);
  if (!u || u.user_type !== 'sponsor') return null;
  const r = await ensureProfile(userId);
  return { status: r.status as SponsorStatus, sponsorType: String(r.sponsor_type) };
};

export const isVerifiedSponsor = async (userId: string) => (await sponsorStatus(userId))?.status === 'verified';

/** Called before a sponsor asks to be linked to a patient. */
export const assertMaySponsor = async (userId: string) => {
  const s = await sponsorStatus(userId);
  if (!s) return; // a patient sponsoring a family member is not a sponsor account
  if (s.status === 'rejected' || s.status === 'suspended') throw new AuthorizationError('Your sponsor account is not verified. Contact IsanoMed support.');
  if (s.sponsorType === 'organization' && s.status !== 'verified') {
    throw new AuthorizationError('An organization can sponsor patients once IsanoMed has verified it');
  }
};

/** Called before a patient gives a sponsor medical access. */
export const assertMayHaveMedicalAccess = async (sponsorUserId: string) => {
  const s = await sponsorStatus(sponsorUserId);
  if (s && s.status !== 'verified') {
    throw new ConflictError('This sponsor is not verified yet, so they cannot be given access to medical records');
  }
};

export const myProfile = async (userId: string) => {
  const r = await ensureProfile(userId);
  if (!r) throw new NotFoundError('Sponsor profile');
  return present(r);
};

export interface SponsorDetails {
  sponsorType: 'individual' | 'organization';
  organizationName?: string;
  registrationNumber?: string;
  country?: string;
  evidenceReference?: string;
}

/** The sponsor submits (or corrects) their details; this asks for verification again. */
export const submitProfile = async (userId: string, input: SponsorDetails) => {
  const current = await ensureProfile(userId);
  if (!current) throw new NotFoundError('Sponsor profile');
  if (current.status === 'suspended') throw new ConflictError('Your sponsor account is suspended. Contact IsanoMed support.');
  if (input.sponsorType === 'organization' && (!input.organizationName?.trim() || !input.registrationNumber?.trim())) {
    throw new ValidationError('An organization needs its name and registration number');
  }
  const org = input.sponsorType === 'organization';
  const [r] = await rows(sql`
    UPDATE sponsor_profiles SET sponsor_type = ${input.sponsorType},
      organization_name = ${org ? input.organizationName!.trim() : null},
      registration_number = ${org ? input.registrationNumber!.trim() : null},
      country = ${input.country?.toUpperCase() ?? null}, evidence_reference = ${input.evidenceReference?.trim() || null},
      status = 'pending', submitted_at = now(), decided_by = NULL, decided_at = NULL, decision_note = NULL, updated_at = now()
    WHERE user_id = ${userId} RETURNING *`);
  await event(userId, 'submitted', 'pending', userId);
  return present(r);
};

export const verificationQueue = async (status: SponsorStatus | 'all' = 'pending') => {
  const list = await rows(sql`
    SELECT sp.*, u.email, coalesce(trim(p.first_name || ' ' || p.last_name), '') AS name,
      (SELECT count(*)::int FROM sponsor_links l WHERE l.sponsor_user_id = sp.user_id AND l.status = 'active') AS active_links
    FROM sponsor_profiles sp JOIN users u ON u.user_id = sp.user_id LEFT JOIN user_profiles p ON p.user_id = sp.user_id
    WHERE ${status === 'all' ? sql`true` : sql`sp.status = ${status}`}
    ORDER BY sp.submitted_at DESC NULLS LAST LIMIT 200`);
  return list.map((r) => ({ ...present(r), email: r.email, name: r.name || null, activeLinks: r.active_links }));
};

export const sponsorHistory = async (userId: string) =>
  (await rows(sql`SELECT action, to_status, note, actor_user_id, at FROM sponsor_profile_events WHERE user_id = ${userId} ORDER BY at`)).map((e) => ({
    action: e.action,
    toStatus: e.to_status,
    note: e.note,
    actorUserId: e.actor_user_id,
    at: iso(e.at),
  }));

/** Admin decision. Nobody decides on their own account. */
export const decideSponsor = async (adminUserId: string, userId: string, decision: 'verify' | 'reject' | 'suspend' | 'reinstate', note?: string) => {
  if (adminUserId === userId) throw new AuthorizationError('Nobody decides on their own account');
  const current = await ensureProfile(userId);
  if (!current) throw new NotFoundError('Sponsor profile');
  const status = current.status as SponsorStatus;
  const allowed: Record<typeof decision, SponsorStatus[]> = {
    verify: ['pending'],
    reject: ['pending'],
    suspend: ['verified', 'pending', 'unverified'],
    reinstate: ['suspended'],
  };
  if (!allowed[decision].includes(status)) throw new ConflictError(`A ${status} sponsor cannot be given "${decision}"`);
  if ((decision === 'reject' || decision === 'suspend') && (!note || note.trim().length < 5)) throw new ValidationError('Say why');
  if (decision === 'verify' && current.sponsor_type === 'organization' && !current.registration_number) {
    throw new ValidationError('An organization needs its registration number before it is verified');
  }
  const to: SponsorStatus = decision === 'verify' ? 'verified' : decision === 'reject' ? 'rejected' : decision === 'suspend' ? 'suspended' : 'pending';
  const [r] = await rows(sql`
    UPDATE sponsor_profiles SET status = ${to}, decided_by = ${to === 'pending' ? null : adminUserId}, decided_at = ${to === 'pending' ? null : sql`now()`},
      decision_note = ${note?.trim() || null}, updated_at = now()
    WHERE user_id = ${userId} RETURNING *`);
  await event(userId, decision, to, adminUserId, note);
  return present(r);
};

export const pendingSponsorCount = async () => Number((await rows<{ n: number }>(sql`SELECT count(*)::int AS n FROM sponsor_profiles WHERE status = 'pending'`))[0].n);
