import { z } from 'zod';
import * as bcrypt from 'bcrypt';
import { desc, eq } from 'drizzle-orm';
import { db } from '../config/database';
import { systemSettings } from '../db/schemas/system-settings';
import { settingsChanges } from '../db/schemas/platform-admin';
import { users } from '../db/schemas/users';
import { logger } from '../config/logger';
import { AuthorizationError, ValidationError } from '../utils/errors';

// Admin-editable settings, stored in system_settings (one row). Each one has a real effect:
// - supportEmail: shown to users (GET /misc/configuration).
// - allowSelfSignup: false closes POST /auth/register (admins can still create accounts).
// - emailNotifications: false stops appointment confirmations and payment receipts.
//   Security emails (password reset, email verification) are always sent.
// - patientChangeCutoffHours: patients (and their guardians) cannot cancel or move an appointment that
//   starts within this many hours (PC03 facility policy); the doctor can still change it.
// - aiExtractEnabled / aiInterviewEnabled / aiSummaryEnabled / aiExplainEnabled / aiDocumentsEnabled (AI16 kill switch): false stops the
//   backend calling that AI capability (at once on this server, within 15 seconds on others).
//   Intake carries on as a fixed form.
// - emergencyNumber (EM08): the number every emergency button dials. Apps keep a copy for use offline.
// - emergencyEscalationMinutes (EM13): how long an emergency alert may wait for a responder to
//   acknowledge it before the next tier is alerted.
// - maintenanceMode + maintenanceMessage: the web app shows the message, and the API refuses
//   changes (POST, PUT, PATCH, DELETE) from everyone except admins. Reading and signing in still work.

export const settingsSchema = z.object({
  supportEmail: z.string().trim().email('Enter a valid email address'),
  allowSelfSignup: z.boolean(),
  emailNotifications: z.boolean(),
  maintenanceMode: z.boolean(),
  maintenanceMessage: z.string().trim().max(300, 'Keep the message under 300 characters'),
  patientChangeCutoffHours: z.number().int().min(0, 'Use 0 or more hours').max(72, 'Use at most 72 hours'),
  aiExtractEnabled: z.boolean(),
  aiInterviewEnabled: z.boolean(),
  aiSummaryEnabled: z.boolean(),
  aiExplainEnabled: z.boolean(),
  aiDocumentsEnabled: z.boolean(),
  // Isano: the companion's replies and session summaries, insight wording, reading device photos.
  aiCompanionEnabled: z.boolean(),
  aiInsightsEnabled: z.boolean(),
  aiReadingPhotoEnabled: z.boolean(),
  emergencyNumber: z.string().trim().regex(/^\+?\d{2,15}$/, 'Use digits only, for example 912'),
  emergencyEscalationMinutes: z.number().int().min(1, 'Use at least 1 minute').max(60, 'Use at most 60 minutes'),
});

export type SystemSettings = z.infer<typeof settingsSchema>;

export const DEFAULT_SETTINGS: SystemSettings = {
  supportEmail: 'support@isanomed.org',
  allowSelfSignup: true,
  emailNotifications: true,
  maintenanceMode: false,
  maintenanceMessage: 'IsanoMed is undergoing maintenance. You can still view your information; changes are paused for a short while.',
  patientChangeCutoffHours: 2,
  aiExtractEnabled: true,
  aiInterviewEnabled: true,
  aiSummaryEnabled: true,
  aiExplainEnabled: true,
  aiDocumentsEnabled: true,
  aiCompanionEnabled: true,
  aiInsightsEnabled: true,
  aiReadingPhotoEnabled: true,
  emergencyNumber: '912',
  emergencyEscalationMinutes: 5,
};

export interface SettingsView extends SystemSettings {
  updatedAt: string | null;
}

// Read on most requests (maintenance check), so keep a short in-memory copy.
const CACHE_MS = 15_000;
let cache: { value: SettingsView; at: number } | null = null;

const merge = (stored: unknown): SystemSettings => {
  const parsed = settingsSchema.partial().safeParse(stored ?? {});
  return { ...DEFAULT_SETTINGS, ...(parsed.success ? parsed.data : {}) };
};

export const getSettings = async (): Promise<SettingsView> => {
  if (cache && Date.now() - cache.at < CACHE_MS) return cache.value;
  try {
    const [row] = await db.select().from(systemSettings).where(eq(systemSettings.id, 1)).limit(1);
    const value: SettingsView = { ...merge(row?.settings), updatedAt: row?.updatedAt ? row.updatedAt.toISOString() : null };
    cache = { value, at: Date.now() };
    return value;
  } catch (error) {
    // A missing table (migration not applied yet) must not take the API down.
    logger.error(`Settings could not be read, using defaults: ${error instanceof Error ? error.message : String(error)}`);
    return { ...DEFAULT_SETTINGS, updatedAt: null };
  }
};

// AD06: changes that affect safety, access or every user need the admin to re-enter their password
// and give a reason. Switching an AI capability off is kept quick (a reason only), because it is the
// safe direction; switching it back on, and changing the emergency number, need a super admin.
export const SENSITIVE_SETTINGS: (keyof SystemSettings)[] = [
  'allowSelfSignup',
  'emailNotifications',
  'maintenanceMode',
  'aiExtractEnabled',
  'aiInterviewEnabled',
  'aiSummaryEnabled',
  'aiExplainEnabled',
  'aiDocumentsEnabled',
  'aiCompanionEnabled',
  'aiInsightsEnabled',
  'aiReadingPhotoEnabled',
  'emergencyNumber',
  'emergencyEscalationMinutes',
];
const AI_SWITCHES: (keyof SystemSettings)[] = ['aiExtractEnabled', 'aiInterviewEnabled', 'aiSummaryEnabled', 'aiExplainEnabled', 'aiDocumentsEnabled', 'aiCompanionEnabled', 'aiInsightsEnabled', 'aiReadingPhotoEnabled'];
const SUPER_ADMIN_ONLY = (key: keyof SystemSettings, to: unknown) => (AI_SWITCHES.includes(key) && to === true) || key === 'emergencyNumber';

export interface SettingsActor {
  userId: string;
  userType: string;
}

/** Re-checks the signed-in admin's password. A wrong password is a 403, not a 401, so the app does not sign them out. */
export const assertStepUp = async (userId: string, password: string | undefined) => {
  if (!password) throw new AuthorizationError('Enter your password to confirm this change');
  const [u] = await db.select({ hash: users.passwordHash }).from(users).where(eq(users.userId, userId)).limit(1);
  if (!u || !(await bcrypt.compare(password, u.hash))) throw new AuthorizationError('Password is not correct');
};

export const updateSettings = async (
  input: unknown,
  actor: SettingsActor,
  confirm: { password?: string; reason?: string } = {},
): Promise<SettingsView> => {
  const requested = settingsSchema.partial().strict().parse(input);
  const current = await getSettings();
  const { updatedAt: _ignored, ...currentSettings } = current;
  const next = settingsSchema.parse({ ...currentSettings, ...requested });

  const changes: Record<string, { from: unknown; to: unknown }> = {};
  for (const key of Object.keys(requested) as (keyof SystemSettings)[]) {
    if (currentSettings[key] !== next[key]) changes[key] = { from: currentSettings[key], to: next[key] };
  }
  const changedKeys = Object.keys(changes) as (keyof SystemSettings)[];
  if (!changedKeys.length) return current;

  const sensitive = changedKeys.filter((k) => SENSITIVE_SETTINGS.includes(k));
  const onlyDisablingAi = sensitive.length > 0 && sensitive.every((k) => AI_SWITCHES.includes(k) && changes[k].to === false);
  const reason = confirm.reason?.trim();
  if (sensitive.length && !reason) throw new ValidationError('Give a reason for this change');
  if (changedKeys.some((k) => SUPER_ADMIN_ONLY(k, changes[k].to)) && actor.userType !== 'super_admin') {
    throw new AuthorizationError('Only a super admin can switch AI back on or change the emergency number');
  }
  const stepUp = sensitive.length > 0 && !onlyDisablingAi;
  if (stepUp) await assertStepUp(actor.userId, confirm.password);

  const now = new Date();
  await db.transaction(async (tx) => {
    await tx
      .insert(systemSettings)
      .values({ id: 1, settings: next, updatedBy: actor.userId, updatedAt: now })
      .onConflictDoUpdate({ target: systemSettings.id, set: { settings: next, updatedBy: actor.userId, updatedAt: now } });
    await tx.insert(settingsChanges).values({ changes, reason: reason || null, stepUp, changedBy: actor.userId, changedAt: now });
  });

  const value: SettingsView = { ...next, updatedAt: now.toISOString() };
  cache = { value, at: Date.now() };
  logger.info(`System settings updated by ${actor.userId}: ${changedKeys.join(', ')}`);
  return value;
};

export const settingsHistory = async (limit = 100) =>
  db.select().from(settingsChanges).orderBy(desc(settingsChanges.changedAt)).limit(Math.min(limit, 500));

/** Settings anyone may see (no admin details). */
export const publicSettings = (s: SettingsView) => ({
  supportEmail: s.supportEmail,
  emergencyNumber: s.emergencyNumber,
  patientChangeCutoffHours: s.patientChangeCutoffHours,
  allowSelfSignup: s.allowSelfSignup,
  maintenance: { enabled: s.maintenanceMode, message: s.maintenanceMode ? s.maintenanceMessage : null },
});
