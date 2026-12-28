/**
 * Owner oversight: turns a raw audit row (an action string such as
 * 'POST /api/v1/emr/consultations/:consultationId/sign', or a dotted event such as 'access.denied')
 * into words the system owner reads: which app, which category, what was done, to what.
 *
 * Pure functions only (no database), so the rules are unit tested. The same category patterns are
 * used in SQL to filter the feed, so they are written in the regex dialect both JavaScript and
 * PostgreSQL understand (no \b, no lookbehind).
 */

export const OVERSIGHT_CATEGORIES = [
  'sign_in',
  'features_prices',
  'licences',
  'accounts',
  'billing',
  'emergencies',
  'prescriptions',
  'lab',
  'referrals',
  'screening',
  'ai',
  'consents_guardians',
  'exports',
  'files',
  'consultations',
  'appointments',
  'record_access',
  'admin',
  'system',
  'other',
] as const;
export type OversightCategory = (typeof OVERSIGHT_CATEGORIES)[number];

export const OVERSIGHT_APPS = ['patient_web', 'mobile', 'clinical_portal', 'facility_portal', 'admin_portal', 'data_portal', 'ussd', 'system', 'unknown'] as const;
export type OversightApp = (typeof OVERSIGHT_APPS)[number];

export const OVERSIGHT_OUTCOMES = ['success', 'failed', 'denied', 'in_progress'] as const;
export type OversightOutcome = (typeof OVERSIGHT_OUTCOMES)[number];

/** First match wins. Patterns are matched against the whole action string. */
export const CATEGORY_RULES: { category: Exclude<OversightCategory, 'other'>; pattern: string }[] = [
  { category: 'sign_in', pattern: '^[A-Z]+ /api/v1/auth/|^auth\\.' },
  { category: 'features_prices', pattern: '/admin/(feature-catalogue|feature-flags|settings)|/admin/ai/capabilities' },
  { category: 'licences', pattern: '/admin/credentials|/admin/facilities/[^/]+/(licence|review|suspend|reinstate)|/licence-document|/admin/profile-changes|/clinical/credentials|/facilities/registrations|/admin/(lab-tests|facility-services)/[^/]+/review' },
  {
    category: 'accounts',
    pattern: '/admin/users|/api/v1/users|/memberships|/admin/identity|/access-reviews|/clinical/register|/admin/organizations|/admin/facilities|/admin/doctors/',
  },
  {
    category: 'billing',
    pattern: '/api/v1/(billing|invoice|payments|refunds|pay)/|/admin/billing|/features/[^/]+/purchase|booking-fee|/mark-paid|/payment-accounts|/reconciliation|/claims|/insurance',
  },
  { category: 'emergencies', pattern: '/emergency|/sos' },
  { category: 'prescriptions', pattern: 'prescription|/medicines|/pharmacy|/medications|/refills' },
  { category: 'lab', pattern: '/laboratory|/lab-|/samples|/results/' },
  { category: 'referrals', pattern: 'referral' },
  { category: 'screening', pattern: 'screening' },
  { category: 'ai', pattern: '/isano|/intake|/admin/ai/|/assessments|/crisis/' },
  { category: 'consents_guardians', pattern: 'consent|guardian|caregiver|dependents' },
  { category: 'exports', pattern: '/export|/my-data|/fhir|/analytics/events|\\.csv|^export\\.' },
  { category: 'files', pattern: '/files|/documents|/document|/upload|/download|/photo' },
  { category: 'consultations', pattern: '/emr/|/consultation' },
  { category: 'appointments', pattern: '/appointments|/schedule|/availability|/queue/|/slots/|/book' },
  { category: 'record_access', pattern: '^access\\.|^emr\\.|^safety_review\\.|/api/v1/patient/|/api/v1/clinical/|/doctor/' },
  { category: 'admin', pattern: '/api/v1/admin/' },
  { category: 'system', pattern: '^job\\.|^system\\.|/webhook' },
];

const COMPILED = CATEGORY_RULES.map((r) => ({ ...r, re: new RegExp(r.pattern) }));

export const categoryOf = (action: string): OversightCategory => COMPILED.find((r) => r.re.test(action))?.category ?? 'other';

/** Words for the last step of a route (POST …/sign). Anything else is "created", "changed" or "removed". */
const STEP_VERBS: Record<string, string> = {
  login: 'signed_in',
  verify: 'verified',
  logout: 'signed_out',
  register: 'registered',
  'phone-register': 'registered',
  'forgot-password': 'asked_password_reset',
  'reset-password': 'reset_password',
  'change-password': 'changed_password',
  sign: 'signed',
  additions: 'added_to',
  approve: 'approved',
  accept: 'accepted',
  reject: 'rejected',
  review: 'reviewed',
  decision: 'decided',
  respond: 'responded_to',
  finish: 'finished',
  close: 'closed',
  cancel: 'cancelled',
  confirm: 'confirmed',
  acknowledge: 'acknowledged',
  resolve: 'resolved',
  assign: 'assigned',
  reassign: 'assigned',
  claim: 'claimed',
  suspend: 'suspended',
  reinstate: 'reinstated',
  revoke: 'revoked',
  end: 'ended',
  leave: 'left',
  submit: 'submitted',
  retire: 'retired',
  complete: 'completed',
  purchase: 'bought',
  pay: 'paid',
  'mark-paid': 'marked_paid',
  'mark-processed': 'marked_processed',
  refunds: 'refunded',
  invite: 'invited',
  move: 'moved',
  release: 'released',
  dispense: 'dispensed',
  discard: 'discarded',
  enrol: 'enrolled',
  join: 'joined',
  take: 'took',
  sos: 'raised_sos',
  'treatment-request': 'requested_treatment',
  checkout: 'paid',
  'mobile-money': 'paid',
  demo: 'paid',
  initiate: 'started_payment',
  'run-sweep': 'ran',
  run: 'ran',
  retry: 'retried',
  revert: 'reverted',
  prices: 'set_price',
  licence: 'recorded_licence',
};

export const VERBS = [
  'viewed',
  'downloaded',
  'created',
  'changed',
  'removed',
  'opened',
  'refused',
  'failed',
  'exported',
  ...new Set(Object.values(STEP_VERBS)),
] as const;

const humanize = (segment: string) => segment.replace(/[-_]+/g, ' ').trim();
const singular = (word: string) => (/ies$/.test(word) ? word.replace(/ies$/, 'y') : /(ss|us)$/.test(word) ? word : word.replace(/s$/, ''));
const isParam = (s: string) => s.startsWith(':');

export interface ActionWords {
  category: OversightCategory;
  verb: string;
  /** The kind of record, in English ("consultation", "feature price"). Never a value from the record. */
  object: string | null;
  /** "Signed consultation". Built from the route pattern only. */
  summary: string;
}

const sentence = (verb: string, object: string | null) => {
  const v = verb.replace(/_/g, ' ');
  const text = object ? `${v} ${object}` : v;
  return text.charAt(0).toUpperCase() + text.slice(1);
};

export const describe = (action: string, details: Record<string, unknown> = {}): ActionWords => {
  const category = categoryOf(action);
  if (action === 'access.denied') return { category, verb: 'refused', object: 'patient record access', summary: 'Refused patient record access' };
  if (action.startsWith('access.')) {
    const object = `patient record (${humanize(action.slice('access.'.length))})`;
    return { category, verb: 'opened', object, summary: sentence('opened', object) };
  }
  if (action === 'job.failed') {
    const job = typeof details.job === 'string' ? details.job : 'background job';
    return { category, verb: 'failed', object: `background job ${job}`, summary: `Background job ${job} failed` };
  }
  if (action.startsWith('export.')) {
    const object = humanize(action.slice('export.'.length));
    return { category, verb: 'exported', object, summary: sentence('exported', object) };
  }
  if (/^[a-z_]+\.viewed$/.test(action)) {
    // safety_review.viewed: a platform admin saw a patient's safety events (the feed names the patient, never the content).
    const object = humanize(action.slice(0, -'.viewed'.length));
    return { category, verb: 'viewed', object, summary: sentence('viewed', object) };
  }
  if (!/^[A-Z]+ \//.test(action)) {
    const object = humanize(action.replace(/\./g, ' '));
    return { category, verb: 'opened', object, summary: sentence('opened', object) };
  }
  const [method, path = ''] = action.split(' ');
  const parts = path.split('/').filter(Boolean).filter((p) => p !== 'api' && !/^v\d+$/.test(p));
  const statics = parts.filter((p) => !isParam(p));
  const last = parts[parts.length - 1] ?? '';
  const stepVerb = !isParam(last) ? STEP_VERBS[last] : undefined;
  // The record kind: the last fixed segment that is not the step itself.
  const nouns = stepVerb ? statics.slice(0, -1) : statics;
  const noun = nouns.length ? singular(humanize(nouns[nouns.length - 1])) : null;

  let verb: string;
  if (stepVerb && (method !== 'GET' || category === 'sign_in')) verb = stepVerb;
  else if (method === 'GET') verb = /download|file|document|csv|export|fhir/.test(last) ? 'downloaded' : 'viewed';
  else if (method === 'DELETE') verb = 'removed';
  else if (method === 'PUT' || method === 'PATCH') verb = 'changed';
  else verb = 'created';
  const object = category === 'sign_in' && stepVerb ? null : noun;
  return { category, verb, object, summary: sentence(verb, object) };
};

/** success / failed / denied / in_progress from what the audit row recorded. */
export const outcomeOf = (details: Record<string, unknown>): OversightOutcome => {
  const outcome = details.outcome;
  const status = Number(details.statusCode);
  if (outcome === 'denied' || status === 403) return 'denied';
  if (outcome === 'failed' || (Number.isFinite(status) && status >= 400)) return 'failed';
  if (outcome === 'in_progress') return 'in_progress';
  return 'success';
};

/** Which app the request came from. Recorded at write time from the X-IsanoMed-App header, Origin and User-Agent (appFromHeaders). */
export const appOf = (details: Record<string, unknown>, action = ''): OversightApp => {
  const app = details.app;
  if (typeof app === 'string' && (OVERSIGHT_APPS as readonly string[]).includes(app)) return app as OversightApp;
  if (details.channel === 'ussd' || action.includes('/ussd')) return 'ussd';
  if (action.startsWith('job.') || action.includes('/webhook') || action.includes('/analytics/events')) return 'system';
  return 'unknown';
};

const PORT_APPS: Record<string, OversightApp> = {
  '3001': 'patient_web',
  '3002': 'data_portal',
  '3003': 'clinical_portal',
  '3004': 'facility_portal',
  '3005': 'admin_portal',
};
const HOST_APPS: [RegExp, OversightApp][] = [
  [/^(app|www)\./, 'patient_web'],
  [/^data\./, 'data_portal'],
  [/^clinical\./, 'clinical_portal'],
  [/^facility\./, 'facility_portal'],
  [/^admin\./, 'admin_portal'],
];

/** Apps that name themselves with the X-IsanoMed-App header (each client sends it on every API call). */
export const APP_HEADER = 'X-IsanoMed-App';
const CLIENT_APPS: readonly OversightApp[] = ['patient_web', 'mobile', 'clinical_portal', 'facility_portal', 'admin_portal', 'data_portal'];

/**
 * Which app sent the request: the X-IsanoMed-App header when it names a known client app, else the
 * Origin (or Referer) and User-Agent. No origin and a native client means the mobile app.
 */
export const appFromHeaders = (origin: string | undefined, userAgent: string | undefined, appHeader?: string | undefined): OversightApp | undefined => {
  const named = appHeader?.trim().toLowerCase();
  if (named && (CLIENT_APPS as readonly string[]).includes(named)) return named as OversightApp;
  if (origin) {
    try {
      const url = new URL(origin);
      if (PORT_APPS[url.port]) return PORT_APPS[url.port];
      const hit = HOST_APPS.find(([re]) => re.test(url.hostname));
      if (hit) return hit[1];
    } catch {
      /* not a URL */
    }
  }
  if (userAgent && /okhttp|Expo|CFNetwork|Dalvik|ReactNative|IsanoMed-Mobile/i.test(userAgent)) return 'mobile';
  return undefined;
};

/** The kind of record a route parameter names ("consultationId" → "consultation"). */
export const targetOf = (target: unknown): { type: string; id: string } | null => {
  if (!target || typeof target !== 'object') return null;
  const entries = Object.entries(target as Record<string, unknown>).filter(
    ([key, value]) => typeof value === 'string' && /(^id$|Id$|_id$)/.test(key) && key !== 'facilityId',
  ) as [string, string][];
  const pick = entries[entries.length - 1] ?? (Object.entries(target as Record<string, unknown>).find(([k, v]) => k === 'facilityId' && typeof v === 'string') as [string, string] | undefined);
  if (!pick) return null;
  const type = pick[0].replace(/(_id|Id|id)$/, '').replace(/_/g, ' ').replace(/([a-z])([A-Z])/g, '$1 $2').toLowerCase() || 'record';
  return { type, id: String(pick[1]).slice(0, 64) };
};
