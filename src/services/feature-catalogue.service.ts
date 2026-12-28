import { createHash } from 'crypto';
import { and, desc, eq, sql, type SQL } from 'drizzle-orm';
import type { NextFunction, Request, Response } from 'express';
import jwt from 'jsonwebtoken';
import { db } from '../config/database';
import { config } from '../config/env';
import { logger } from '../config/logger';
import { featureFlagChanges, featureFlags, featurePrices, featureUses, invoices, type FeatureFlag, type FeaturePrice } from '../db/schemas';
import { BaseError, ConflictError, NotFoundError, ValidationError } from '../utils/errors';
import { AUDIENCE_TYPES, clearFlagCache, FEATURE_KEYS, type FeatureKey, withinAvailability } from './feature-flag.service';
import { assertStepUp } from './settings.service';

/**
 * Owner decision 4 (physician demo, 28 December 2026): the feature catalogue. An admin switches any
 * patient-facing feature on or off (hidden in every app, refused by the API) and makes it free or
 * paid in RWF, with "first use free", an exemption per insurer, dates it applies from and until,
 * and every change audited. The booking service fee is the price of booking (doctor_booking and
 * facility_booking), charged when the doctor confirms (PAY-14); other paid features are charged
 * when the patient starts using them, paid by phone through Pesapal to IsanoMed (PAY-15).
 *
 * Prices are rows in feature_prices with an effective date; the price in force is the latest one
 * that has started and not ended. A DRAFT price (the starting 500 RWF booking fee) is charged only
 * where draft prices are allowed: ALLOW_DRAFT_PRICES=true, or by default outside production. In
 * production a DRAFT price is not charged until an admin approves it.
 *
 * Features that are a patient's right or a safety net (their own results, a copy of their data,
 * emergency help, paying an invoice) are listed but locked: always on and always free.
 */

const rows = async <T = Record<string, unknown>>(query: SQL): Promise<T[]> => (await db.execute(query)) as unknown as T[];

export const draftPricesAllowed = (env: Record<string, string | undefined> = process.env) =>
  env.ALLOW_DRAFT_PRICES ? env.ALLOW_DRAFT_PRICES === 'true' : env.NODE_ENV !== 'production';

export type App = 'mobile' | 'patient_web' | 'api';
interface Rule {
  methods?: string[];
  path: RegExp;
}
interface CatalogueEntry {
  /** Where the feature shows: the apps hide it when it is off. */
  apps: App[];
  /** API paths (after /api/v1) refused to patients while the feature is off. */
  routes: Rule[];
  /** Paths where a use starts: a paid feature is charged here (on_use features only). */
  chargeRoutes?: Rule[];
  /** Paths anyone may call without signing in (refused to everyone while off). */
  publicRoutes?: Rule[];
}

const UUID = '[0-9a-fA-F-]{36}';
const r = (path: string, methods?: string[]): Rule => ({ path: new RegExp(`^${path}$`), methods });
const GET = ['GET'];
const POST = ['POST'];

/** What each catalogue feature covers. Keys must match feature_flags rows (migration 0036). */
export const CATALOGUE: Partial<Record<FeatureKey, CatalogueEntry>> = {
  doctor_booking: { apps: ['mobile', 'patient_web', 'api'], routes: [] }, // POST /appointments/book without a service: see bookingFeatureFor
  facility_booking: { apps: ['mobile', 'patient_web', 'api'], routes: [r(`/facilities/directory/services/${UUID}/slots`, GET)] },
  doctor_search: {
    apps: ['mobile', 'patient_web', 'api'],
    routes: [r('/search/doctors', GET)],
    publicRoutes: [r('/doctors/public/search', GET), r(`/doctors/public/${UUID}/profile`, GET), r(`/appointments/availability/${UUID}/[0-9-]+`, GET)],
  },
  facility_directory: {
    apps: ['mobile', 'patient_web', 'api'],
    routes: [],
    publicRoutes: [r('/facilities/directory', GET), r(`/facilities/directory/${UUID}`, GET)],
  },
  video_visits: { apps: ['mobile', 'patient_web', 'api'], routes: [r(`/consultation/appointments/${UUID}/join`, GET)] },
  isano_companion: {
    apps: ['mobile', 'patient_web', 'api'],
    routes: [r('/patient/isano(/.*)?'), r('/patient/readings/photo', POST)],
    chargeRoutes: [r('/patient/isano/sessions', POST)],
  },
  treatment_requests: {
    apps: ['mobile', 'patient_web', 'api'],
    routes: [r('/patient/treatment-requests(/.*)?'), r(`/patient/isano/sessions/${UUID}/treatment-request`, POST)],
    chargeRoutes: [r(`/patient/isano/sessions/${UUID}/treatment-request`, POST)],
  },
  symptom_intake: { apps: ['mobile', 'patient_web', 'api'], routes: [r('/patient/intake(/.*)?')], chargeRoutes: [r('/patient/intake', POST)] },
  screening_programmes: {
    apps: ['mobile', 'patient_web', 'api'],
    routes: [r('/patient/screening-(visits|programmes|reviews)(/.*)?')],
    chargeRoutes: [r('/patient/screening-visits', POST), r(`/patient/screening-programmes/${UUID}/enrol`, POST)],
  },
  health_readings: {
    apps: ['mobile', 'patient_web', 'api'],
    routes: [r('/patient/measurements(/.*)?'), r('/patient/measurement-types', GET)],
    chargeRoutes: [r('/patient/measurements', POST)],
  },
  // Warning signs (when to get help) are never switched off; only the diary itself.
  symptom_diary: { apps: ['mobile', 'patient_web', 'api'], routes: [r('/patient/symptoms'), r(`/patient/symptoms/${UUID}`)], chargeRoutes: [r('/patient/symptoms', POST)] },
  device_readings: { apps: ['mobile', 'api'], routes: [r('/patient/device-integrations(/.*)?'), r('/patient/measurements/import', POST)] },
  patient_documents: {
    apps: ['mobile', 'patient_web', 'api'],
    routes: [r(`/patient/${UUID}/documents`), r(`/patient/documents/${UUID}/extractions`)],
    chargeRoutes: [r(`/patient/${UUID}/documents`, POST)],
  },
  medicine_reminders: { apps: ['mobile', 'patient_web', 'api'], routes: [r('/patient/medicines/(schedule|doses)(/.*)?')] },
  medicine_refills: { apps: ['mobile', 'patient_web', 'api'], routes: [r('/patient/medicines/refills(/.*)?')], chargeRoutes: [r('/patient/medicines/refills', POST)] },
  pharmacy_orders: { apps: ['mobile', 'patient_web', 'api'], routes: [r('/pharmacy/orders(/.*)?'), r('/pharmacy/directory', GET)], chargeRoutes: [r('/pharmacy/orders', POST)] },
  pharmacy_delivery: { apps: ['mobile', 'patient_web', 'api'], routes: [] }, // checked when an order asks for delivery
  care_plans: { apps: ['mobile', 'patient_web', 'api'], routes: [r('/patient/care-plans(/.*)?')] },
  health_timeline: { apps: ['mobile', 'patient_web', 'api'], routes: [r('/patient/timeline', GET)] },
  health_education: { apps: ['mobile', 'patient_web', 'api'], routes: [r('/patient/education(/.*)?')] },
  wellbeing_checkins: { apps: ['mobile', 'patient_web', 'api'], routes: [r('/patient/wellbeing(/.*)?'), r('/patient/lifestyle(/.*)?')] },
  record_corrections: { apps: ['mobile', 'patient_web', 'api'], routes: [r('/patient/record-corrections(/.*)?')] },
  insurance_cover: { apps: ['mobile', 'patient_web', 'api'], routes: [r('/insurance/coverages(/.*)?')] },
  patient_messaging: { apps: ['mobile', 'patient_web', 'api'], routes: [] }, // guarded on its own routes (AD14)
  support_tickets: { apps: ['mobile', 'patient_web', 'api'], routes: [] }, // guarded on its own routes (AD14)
  // Locked: always on and free.
  lab_results_view: { apps: ['mobile', 'patient_web', 'api'], routes: [] },
  data_export: { apps: ['mobile', 'patient_web', 'api'], routes: [] },
  emergency_help: { apps: ['mobile', 'patient_web', 'api'], routes: [] },
  online_payments: { apps: ['mobile', 'patient_web', 'api'], routes: [] },
};

const API_PREFIX = () => `/api/${config.apiVersion}`;
const matches = (rule: Rule, method: string, path: string) => (!rule.methods || rule.methods.includes(method)) && rule.path.test(path);

/** The catalogue feature a booking request uses: a facility's service, or a doctor directly. */
export const bookingFeatureFor = (serviceId?: string | null): FeatureKey => (serviceId ? 'facility_booking' : 'doctor_booking');

// ------------------------------------------------------------------ loading

const CACHE_MS = 15_000;
let cache: { at: number; flags: Map<string, FeatureFlag>; prices: FeaturePrice[] } | null = null;

const load = async () => {
  if (cache && Date.now() - cache.at < CACHE_MS) return cache;
  try {
    const [flags, prices] = await Promise.all([db.select().from(featureFlags), db.select().from(featurePrices).orderBy(desc(featurePrices.effectiveFrom), desc(featurePrices.createdAt))]);
    cache = { at: Date.now(), flags: new Map(flags.map((f) => [f.key, f])), prices };
  } catch (error) {
    // Without the catalogue (migration not run yet) everything stays on and free, as before.
    logger.error(`Feature catalogue could not be read: ${error instanceof Error ? error.message : String(error)}`);
    cache = { at: Date.now(), flags: new Map(), prices: [] };
  }
  return cache;
};

export const clearCatalogueCache = () => {
  cache = null;
  clearFlagCache();
};

/** The price in force at a time: the latest that has started and not ended. */
export const priceAt = (prices: FeaturePrice[], key: string, at: Date = new Date()): FeaturePrice | null =>
  prices
    .filter((p) => p.featureKey === key && p.effectiveFrom.getTime() <= at.getTime() && (!p.effectiveUntil || at.getTime() < p.effectiveUntil.getTime()))
    .sort((a, b) => b.effectiveFrom.getTime() - a.effectiveFrom.getTime() || b.createdAt.getTime() - a.createdAt.getTime())[0] ?? null;

const flagOn = (flag: FeatureFlag | undefined, userType?: string) => {
  if (!flag) return true;
  if (flag.locked) return true;
  if (!flag.enabled || !withinAvailability(flag)) return false;
  return !flag.audience || (userType ? flag.audience.includes(userType) : true);
};

export const isOn = async (key: FeatureKey, userType?: string) => flagOn((await load()).flags.get(key), userType);

// ------------------------------------------------------------------ prices

export type ChargeBasis = 'free' | 'first_free' | 'exempt' | 'paid' | 'draft_free';
export interface Quote {
  feature: FeatureKey;
  name: string;
  enabled: boolean;
  chargeMode: 'free' | 'paid';
  /** The listed price (before first-use-free or an exemption). */
  listPriceRwf: number;
  /** What this person pays for their next use. */
  amountRwf: number;
  basis: ChargeBasis;
  priceStatus: 'draft' | 'approved' | null;
  firstUseFree: boolean;
  chargePoint: 'on_use' | 'after_confirmation';
  paymentDeadlineHours: number | null;
  /** Who receives the money. Catalogue features are always paid to IsanoMed. */
  receivedBy: 'IsanoMed';
}

const usesSoFar = async (key: string, userId: string) => {
  const [row] = await rows<{ n: number }>(sql`
    SELECT count(*)::int AS n FROM feature_uses WHERE feature_key = ${key} AND user_id = ${userId} AND status <> 'cancelled' AND basis <> 'draft_free'`);
  return Number(row?.n ?? 0);
};

/** The insurers a patient is covered by (for exemptions on features other than booking). */
export const coveredInsurerIds = async (userId: string): Promise<string[]> => {
  try {
    const found = await rows<{ insurer_id: string }>(sql`
      SELECT DISTINCT insurer_id FROM insurance_coverages WHERE patient_user_id = ${userId} AND status IN ('verified', 'unverified')`);
    return found.map((f) => f.insurer_id);
  } catch {
    return [];
  }
};

/**
 * What a person would pay for their next use of a feature. insurerIds: the insurer this booking
 * is for (booking fee), or the person's covers (other features).
 */
export const quote = async (key: FeatureKey, who: { userId?: string; userType?: string } = {}, opts: { insurerIds?: string[]; at?: Date } = {}): Promise<Quote> => {
  const { flags, prices } = await load();
  const flag = flags.get(key);
  const price = priceAt(prices, key, opts.at);
  const base: Quote = {
    feature: key,
    name: flag?.name ?? key,
    enabled: flagOn(flag, who.userType),
    chargeMode: price?.chargeMode ?? 'free',
    listPriceRwf: price?.chargeMode === 'paid' ? price.amountRwf : 0,
    amountRwf: 0,
    basis: 'free',
    priceStatus: price?.status ?? null,
    firstUseFree: price?.firstUseFree ?? false,
    chargePoint: flag?.chargePoint ?? 'on_use',
    paymentDeadlineHours: price?.paymentDeadlineHours ?? null,
    receivedBy: 'IsanoMed',
  };
  if (!price || price.chargeMode === 'free' || flag?.locked) return { ...base, chargeMode: 'free', listPriceRwf: 0 };
  if (price.status === 'draft' && !draftPricesAllowed()) return { ...base, basis: 'draft_free' };
  const exempt = new Set(price.exemptInsurerIds ?? []);
  if ((opts.insurerIds ?? []).some((id) => exempt.has(id))) return { ...base, basis: 'exempt' };
  if (price.firstUseFree && who.userId && (await usesSoFar(key, who.userId)) === 0) return { ...base, basis: 'first_free' };
  return { ...base, amountRwf: price.amountRwf, basis: 'paid' };
};

// ------------------------------------------------------------------ the API gate

export class FeatureOffError extends BaseError {
  constructor(feature: string) {
    super('This feature is switched off at the moment', 403, 'FEATURE_OFF', true, { feature });
  }
}

export class FeaturePaymentRequiredError extends BaseError {
  constructor(q: Quote) {
    super(
      `${q.name} costs ${q.amountRwf} RWF, paid to IsanoMed. Pay first, then try again.`,
      402,
      'PAYMENT_REQUIRED',
      true,
      { feature: q.feature, amountRwf: q.amountRwf, currency: 'RWF', receivedBy: 'IsanoMed', purchasePath: `/api/${config.apiVersion}/features/${q.feature}/purchase` },
    );
  }
}

/** The signed-in person, read from the token's signature only (requireAuth checks the session later). */
const tokenUser = (req: Request): { userId?: string; userType?: string } => {
  const header = req.header('Authorization') || '';
  if (!header.startsWith('Bearer ')) return {};
  try {
    const decoded = jwt.verify(header.substring(7).trim(), config.jwt.secret, {
      algorithms: ['HS256'],
      issuer: config.jwt.issuer,
      audience: config.jwt.audience,
      clockTolerance: 5,
    }) as { userId?: string; userType?: string };
    return { userId: decoded.userId, userType: decoded.userType };
  } catch {
    return {};
  }
};

export interface GateDecision {
  feature: FeatureKey;
  charge: boolean;
}

/** Which catalogue feature a request uses, if any, and whether it starts a (chargeable) use. */
export const featureForRequest = (method: string, path: string, body: unknown, signedIn: boolean): GateDecision | null => {
  if (method === 'POST' && path === '/appointments/book') {
    const serviceId = body && typeof body === 'object' ? (body as { serviceId?: string }).serviceId : undefined;
    return { feature: bookingFeatureFor(serviceId), charge: false }; // charged when the doctor confirms
  }
  const keys = Object.keys(CATALOGUE) as FeatureKey[];
  for (const key of keys) {
    if ((CATALOGUE[key]!.publicRoutes ?? []).some((rule) => matches(rule, method, path))) return { feature: key, charge: false };
  }
  if (!signedIn) return null;
  // Where a use starts decides first (a treatment request starts inside an Isano session's path).
  for (const key of keys) {
    if ((CATALOGUE[key]!.chargeRoutes ?? []).some((rule) => matches(rule, method, path))) return { feature: key, charge: true };
  }
  for (const key of keys) {
    if (CATALOGUE[key]!.routes.some((rule) => matches(rule, method, path))) return { feature: key, charge: false };
  }
  return null;
};

const recordUse = async (key: FeatureKey, userId: string, basis: ChargeBasis, reference: string | null) => {
  await db.insert(featureUses).values({ featureKey: key, userId, basis, status: 'used', reference, usedAt: new Date() });
};

/** Takes one paid, unused purchase of a feature; null when there is none. */
const takePaidUse = async (key: FeatureKey, userId: string): Promise<string | null> => {
  const [taken] = await rows<{ use_id: string }>(sql`
    UPDATE feature_uses SET status = 'used', used_at = now()
    WHERE use_id = (SELECT use_id FROM feature_uses WHERE feature_key = ${key} AND user_id = ${userId} AND status = 'available'
                    ORDER BY created_at LIMIT 1 FOR UPDATE SKIP LOCKED)
    RETURNING use_id`);
  return taken?.use_id ?? null;
};

/**
 * Mounted before every API router. Patients (and anyone, on public directory paths) are refused a
 * feature that is off; a paid feature is charged where a use starts. Staff are never refused here:
 * a doctor still sees what a patient recorded before the feature was switched off.
 */
export const featureGate = (req: Request, res: Response, next: NextFunction) => {
  const prefix = API_PREFIX();
  if (!req.path.startsWith(prefix)) return next();
  const path = req.path.slice(prefix.length) || '/';
  const who = tokenUser(req);
  const decision = featureForRequest(req.method, path, req.body, Boolean(who.userId));
  if (!decision) return next();
  const isPublic = (CATALOGUE[decision.feature]?.publicRoutes ?? []).some((rule) => matches(rule, req.method, path));
  const gated = who.userType === 'patient' || (isPublic && !who.userType);
  if (!gated) return next();

  (async () => {
    if (!(await isOn(decision.feature, who.userType))) throw new FeatureOffError(decision.feature);
    if (!decision.charge || !who.userId) return;
    const q = await quote(decision.feature, who, { insurerIds: await coveredInsurerIds(who.userId) });
    if (q.chargePoint !== 'on_use') return;
    const userId = who.userId;
    if (q.amountRwf > 0) {
      const useId = await takePaidUse(decision.feature, userId);
      if (!useId) throw new FeaturePaymentRequiredError(q);
      // A use that fails is given back, so the patient does not pay for nothing.
      res.on('finish', () => {
        if (res.statusCode >= 400) {
          void rows(sql`UPDATE feature_uses SET status = 'available', used_at = NULL WHERE use_id = ${useId}`).catch(() => undefined);
        }
      });
      return;
    }
    if (q.listPriceRwf > 0 || q.basis === 'draft_free') {
      // Record free uses of a paid feature, so "first use free" counts them.
      res.on('finish', () => {
        if (res.statusCode < 400) void recordUse(decision.feature, userId, q.basis, null).catch(() => undefined);
      });
    }
  })().then(() => next(), next);
};

// ------------------------------------------------------------------ what the apps read

export interface CatalogueItem {
  key: FeatureKey;
  name: string;
  description: string;
  category: string | null;
  apps: App[];
  enabled: boolean;
  locked: boolean;
  price: Quote;
}

/** Every patient-facing feature, whether it is on for this person, and what they would pay. */
export const catalogueFor = async (who: { userId?: string; userType?: string } = {}): Promise<CatalogueItem[]> => {
  const { flags } = await load();
  const insurerIds = who.userId ? await coveredInsurerIds(who.userId) : [];
  const items: CatalogueItem[] = [];
  for (const key of FEATURE_KEYS) {
    const flag = flags.get(key);
    if (flag && !flag.patientFacing) continue;
    if (!flag && !CATALOGUE[key]) continue;
    const q = await quote(key, who, { insurerIds });
    items.push({
      key,
      name: flag?.name ?? key,
      description: flag?.description ?? '',
      category: flag?.category ?? null,
      apps: CATALOGUE[key]?.apps ?? ['api'],
      enabled: q.enabled,
      locked: flag?.locked ?? false,
      price: q,
    });
  }
  return items;
};

// ------------------------------------------------------------------ admin

const isoOrNull = (d: Date | null | undefined) => (d ? d.toISOString() : null);

const presentPrice = (p: FeaturePrice) => ({
  priceId: p.priceId,
  chargeMode: p.chargeMode,
  amountRwf: p.amountRwf,
  firstUseFree: p.firstUseFree,
  exemptInsurerIds: p.exemptInsurerIds ?? [],
  paymentDeadlineHours: p.paymentDeadlineHours,
  status: p.status,
  effectiveFrom: p.effectiveFrom.toISOString(),
  effectiveUntil: isoOrNull(p.effectiveUntil),
  reason: p.reason,
  createdBy: p.createdBy,
  createdAt: p.createdAt.toISOString(),
  approvedBy: p.approvedBy,
  approvedAt: isoOrNull(p.approvedAt),
});

/** Admin view: every feature (patient-facing first), its switch, dates, current and coming prices. */
export const adminCatalogue = async () => {
  clearCatalogueCache();
  const { flags, prices } = await load();
  const now = new Date();
  return [...flags.values()]
    .sort((a, b) => Number(b.patientFacing) - Number(a.patientFacing) || (a.category ?? '').localeCompare(b.category ?? '') || a.key.localeCompare(b.key))
    .map((f) => {
      const current = priceAt(prices, f.key, now);
      const upcoming = prices.filter((p) => p.featureKey === f.key && p.effectiveFrom.getTime() > now.getTime()).sort((a, b) => a.effectiveFrom.getTime() - b.effectiveFrom.getTime());
      return {
        key: f.key,
        name: f.name ?? f.key,
        description: f.description,
        category: f.category,
        patientFacing: f.patientFacing,
        apps: CATALOGUE[f.key as FeatureKey]?.apps ?? ['api'],
        enabled: f.enabled,
        availableNow: f.locked || (f.enabled && withinAvailability(f, now)),
        audience: f.audience ?? null,
        availableFrom: isoOrNull(f.availableFrom),
        availableUntil: isoOrNull(f.availableUntil),
        locked: f.locked,
        lockedReason: f.lockedReason,
        chargePoint: f.chargePoint,
        version: f.version,
        updatedAt: f.updatedAt.toISOString(),
        currentPrice: current ? presentPrice(current) : null,
        /** A DRAFT price is not charged where draft prices are not allowed (production by default). */
        draftPriceCharged: current?.status === 'draft' ? draftPricesAllowed() : null,
        upcomingPrices: upcoming.map(presentPrice),
      };
    });
};

const nextVersion = async (tx: Parameters<Parameters<typeof db.transaction>[0]>[0], key: string, expectedVersion?: number) => {
  const [flag] = await tx.select().from(featureFlags).where(eq(featureFlags.key, key)).for('update');
  if (!flag) throw new NotFoundError('Feature');
  if (expectedVersion !== undefined && flag.version !== expectedVersion) {
    throw new ConflictError(`Someone else changed this feature (now version ${flag.version}). Refresh and try again`);
  }
  return flag;
};

export interface SwitchInput {
  enabled?: boolean;
  audience?: string[] | null;
  availableFrom?: string | null;
  availableUntil?: string | null;
  reason: string;
  password?: string;
  expectedVersion?: number;
}

const toDate = (value: string | null | undefined, field: string): Date | null | undefined => {
  if (value === undefined) return undefined;
  if (value === null) return null;
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) throw new ValidationError(`${field} is not a valid date and time`);
  return d;
};

/** On/off, who gets it and the dates it is available. Audited as a numbered version. */
export const updateFeature = async (actor: { userId: string }, key: string, input: SwitchInput) => {
  if (!input.reason?.trim()) throw new ValidationError('Give a reason for the change');
  await assertStepUp(actor.userId, input.password);
  const result = await db.transaction(async (tx) => {
    const flag = await nextVersion(tx, key, input.expectedVersion);
    const from = toDate(input.availableFrom, 'Available from');
    const until = toDate(input.availableUntil, 'Available until');
    const audience = input.audience === undefined ? flag.audience ?? null : input.audience && input.audience.length ? [...new Set(input.audience)].sort() : null;
    if (audience && audience.some((a) => !(AUDIENCE_TYPES as readonly string[]).includes(a))) throw new ValidationError('Unknown account type in the audience');
    const next = {
      enabled: input.enabled ?? flag.enabled,
      audience,
      availableFrom: from === undefined ? flag.availableFrom : from,
      availableUntil: until === undefined ? flag.availableUntil : until,
    };
    if (next.availableFrom && next.availableUntil && next.availableUntil <= next.availableFrom) throw new ValidationError('Available until must be after available from');
    if (flag.locked && (!next.enabled || next.audience || next.availableFrom || next.availableUntil)) {
      throw new ValidationError(flag.lockedReason ?? 'This feature cannot be switched off');
    }
    const before = { enabled: flag.enabled, audience: flag.audience ?? null, availableFrom: isoOrNull(flag.availableFrom), availableUntil: isoOrNull(flag.availableUntil) };
    const after = { enabled: next.enabled, audience: next.audience, availableFrom: isoOrNull(next.availableFrom), availableUntil: isoOrNull(next.availableUntil) };
    if (JSON.stringify(before) === JSON.stringify(after)) throw new ValidationError('Nothing would change');
    const version = flag.version + 1;
    const now = new Date();
    const [updated] = await tx
      .update(featureFlags)
      .set({ ...next, version, updatedBy: actor.userId, updatedAt: now })
      .where(and(eq(featureFlags.key, key), eq(featureFlags.version, flag.version)))
      .returning();
    const [change] = await tx
      .insert(featureFlagChanges)
      .values({
        key,
        version,
        enabled: next.enabled,
        audience: next.audience,
        previousEnabled: flag.enabled,
        previousAudience: flag.audience ?? null,
        reason: input.reason.trim(),
        changedBy: actor.userId,
        changedAt: now,
        kind: 'switch',
        details: { before, after },
      })
      .returning();
    return { flag: updated, change, changes: { before, after } };
  });
  clearCatalogueCache();
  return result;
};

export interface PriceInput {
  chargeMode: 'free' | 'paid';
  amountRwf?: number;
  firstUseFree?: boolean;
  exemptInsurerIds?: string[];
  paymentDeadlineHours?: number | null;
  effectiveFrom?: string;
  effectiveUntil?: string | null;
  /** The owner's approval of the amount. Without it the price is DRAFT. */
  approved?: boolean;
  reason: string;
  password?: string;
  expectedVersion?: number;
}

/** Sets a feature's price from a date (now by default). The earlier price stays in the history. */
export const setPrice = async (actor: { userId: string }, key: string, input: PriceInput) => {
  if (!input.reason?.trim()) throw new ValidationError('Give a reason for the change');
  await assertStepUp(actor.userId, input.password);
  const amount = input.chargeMode === 'paid' ? Number(input.amountRwf) : 0;
  if (input.chargeMode === 'paid' && !(Number.isInteger(amount) && amount > 0 && amount <= 10_000_000)) {
    throw new ValidationError('A paid feature needs a whole amount in RWF, from 1 to 10,000,000');
  }
  const from = toDate(input.effectiveFrom, 'Effective from') ?? new Date();
  const until = toDate(input.effectiveUntil, 'Effective until') ?? null;
  if (until && until <= from) throw new ValidationError('Effective until must be after effective from');
  const exempt = [...new Set(input.exemptInsurerIds ?? [])];
  if (exempt.length) {
    const known = await rows<{ insurer_id: string }>(sql`SELECT insurer_id FROM insurers WHERE insurer_id = ANY(${`{${exempt.join(',')}}`}::uuid[])`);
    if (known.length !== exempt.length) throw new ValidationError('An exempt insurer does not exist');
  }

  const result = await db.transaction(async (tx) => {
    const flag = await nextVersion(tx, key, input.expectedVersion);
    if (flag.locked && input.chargeMode === 'paid') throw new ValidationError(flag.lockedReason ?? 'This feature is always free');
    const deadline = input.paymentDeadlineHours ?? null;
    if (deadline !== null && flag.chargePoint !== 'after_confirmation') throw new ValidationError('A payment deadline applies only to the booking service fee');
    if (deadline !== null && !(Number.isInteger(deadline) && deadline >= 1 && deadline <= 72)) throw new ValidationError('The payment deadline is 1 to 72 hours');
    const now = new Date();
    const [price] = await tx
      .insert(featurePrices)
      .values({
        featureKey: key,
        chargeMode: input.chargeMode,
        amountRwf: amount,
        firstUseFree: input.chargeMode === 'paid' && Boolean(input.firstUseFree),
        exemptInsurerIds: input.chargeMode === 'paid' ? exempt : [],
        paymentDeadlineHours: flag.chargePoint === 'after_confirmation' ? deadline ?? 12 : null,
        status: input.approved || input.chargeMode === 'free' ? 'approved' : 'draft',
        effectiveFrom: from,
        effectiveUntil: until,
        reason: input.reason.trim(),
        createdBy: actor.userId,
        approvedBy: input.approved ? actor.userId : null,
        approvedAt: input.approved ? now : null,
      })
      .returning();
    const version = flag.version + 1;
    await tx.update(featureFlags).set({ version, updatedBy: actor.userId, updatedAt: now }).where(eq(featureFlags.key, key));
    const [change] = await tx
      .insert(featureFlagChanges)
      .values({
        key,
        version,
        enabled: flag.enabled,
        audience: flag.audience ?? null,
        previousEnabled: flag.enabled,
        previousAudience: flag.audience ?? null,
        reason: input.reason.trim(),
        changedBy: actor.userId,
        changedAt: now,
        kind: 'price',
        details: { price: presentPrice(price) },
      })
      .returning();
    return { price: presentPrice(price), change };
  });
  clearCatalogueCache();
  return result;
};

/** The owner approves a DRAFT price; from then on it is charged everywhere. */
export const approvePrice = async (actor: { userId: string }, priceId: string, input: { reason: string; password?: string }) => {
  if (!input.reason?.trim()) throw new ValidationError('Give a reason for the approval');
  await assertStepUp(actor.userId, input.password);
  const result = await db.transaction(async (tx) => {
    const [price] = await tx.select().from(featurePrices).where(eq(featurePrices.priceId, priceId)).for('update');
    if (!price) throw new NotFoundError('Price');
    if (price.status === 'approved') throw new ValidationError('This price is already approved');
    const flag = await nextVersion(tx, price.featureKey);
    const now = new Date();
    const [approved] = await tx.update(featurePrices).set({ status: 'approved', approvedBy: actor.userId, approvedAt: now }).where(eq(featurePrices.priceId, priceId)).returning();
    const version = flag.version + 1;
    await tx.update(featureFlags).set({ version, updatedBy: actor.userId, updatedAt: now }).where(eq(featureFlags.key, flag.key));
    await tx.insert(featureFlagChanges).values({
      key: flag.key,
      version,
      enabled: flag.enabled,
      audience: flag.audience ?? null,
      previousEnabled: flag.enabled,
      previousAudience: flag.audience ?? null,
      reason: input.reason.trim(),
      changedBy: actor.userId,
      changedAt: now,
      kind: 'price',
      details: { approved: presentPrice(approved) },
    });
    return presentPrice(approved);
  });
  clearCatalogueCache();
  return result;
};

export const featureHistory = async (key: string) => {
  const [changes, prices] = await Promise.all([
    db.select().from(featureFlagChanges).where(eq(featureFlagChanges.key, key)).orderBy(desc(featureFlagChanges.version)).limit(200),
    db.select().from(featurePrices).where(eq(featurePrices.featureKey, key)).orderBy(desc(featurePrices.effectiveFrom)).limit(200),
  ]);
  return { changes, prices: prices.map(presentPrice) };
};

// ------------------------------------------------------------------ buying a paid use

const invoiceNumber = (prefix: string) => {
  const stamp = Date.now().toString(36).toUpperCase();
  const random = createHash('sha256').update(`${Math.random()}${process.hrtime.bigint()}`).digest('hex').slice(0, 4).toUpperCase();
  return `${prefix}-${stamp}-${random}`.slice(0, 20);
};
export { invoiceNumber as makeInvoiceNumber };

/**
 * A patient buys one use of a paid feature: an IsanoMed invoice they pay by phone (PAY-15). The use
 * becomes available when the payment is confirmed. An unpaid purchase is returned again, not doubled.
 */
export const purchaseUse = async (patient: { userId: string; userType: string }, key: string) => {
  if (!(FEATURE_KEYS as readonly string[]).includes(key)) throw new NotFoundError('Feature');
  const feature = key as FeatureKey;
  if (!(await isOn(feature, patient.userType))) throw new FeatureOffError(feature);
  const q = await quote(feature, patient, { insurerIds: await coveredInsurerIds(patient.userId) });
  if (q.chargePoint !== 'on_use') throw new ValidationError('This fee is asked for when the doctor confirms the booking, not in advance');
  if (q.amountRwf <= 0) throw new ValidationError('This feature is free for you');

  const [waiting] = await rows<{ invoice_id: string; invoice_number: string; total_amount: string; use_id: string }>(sql`
    SELECT i.invoice_id, i.invoice_number, i.total_amount, u.use_id FROM feature_uses u JOIN invoices i ON i.invoice_id = u.invoice_id
    WHERE u.feature_key = ${feature} AND u.user_id = ${patient.userId} AND u.status = 'awaiting' AND i.invoice_status = 'pending'
    ORDER BY u.created_at DESC LIMIT 1`);
  if (waiting) {
    return { invoiceId: waiting.invoice_id, invoiceNumber: waiting.invoice_number, amountRwf: Number(waiting.total_amount), feature, receivedBy: 'IsanoMed' as const, status: 'awaiting_payment' as const, reused: true };
  }
  const now = new Date();
  const created = await db.transaction(async (tx) => {
    const [invoice] = await tx
      .insert(invoices)
      .values({
        patientId: patient.userId,
        doctorId: null,
        invoiceNumber: invoiceNumber('FEA'),
        notes: `IsanoMed: ${q.name}`,
        totalAmount: `${q.amountRwf}.00`,
        invoiceStatus: 'pending',
        invoiceType: 'feature',
        payee: 'isanomed',
        featureKey: feature,
        payerKind: 'patient',
        issuedAt: now,
        dueAt: new Date(now.getTime() + 7 * 24 * 3_600_000),
      })
      .returning();
    await tx.insert(featureUses).values({ featureKey: feature, userId: patient.userId, basis: 'paid', invoiceId: invoice.invoiceId, status: 'awaiting' });
    return invoice;
  });
  return { invoiceId: created.invoiceId, invoiceNumber: created.invoiceNumber, amountRwf: q.amountRwf, feature, receivedBy: 'IsanoMed' as const, status: 'awaiting_payment' as const, reused: false };
};

/** Called when an invoice is paid: a feature purchase becomes usable. */
export const onFeatureInvoicePaid = async (invoiceId: string) => {
  await rows(sql`UPDATE feature_uses SET status = 'available' WHERE invoice_id = ${invoiceId} AND status = 'awaiting'`);
};
