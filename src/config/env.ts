import { config as dotenvConfig } from 'dotenv';
import { z } from 'zod';

dotenvConfig();

const envSchema = z.object({
  NODE_ENV: z.enum(['development', 'production', 'test']).default('development'),
  PORT: z.string().transform(Number).default('3000'),
  API_VERSION: z.string().default('v1'),
  FRONTEND_URL: z.string().url().default('http://localhost:3001'),
  PUBLIC_API_URL: z.string().url().optional(),
  PARTNER_TIMEOUT_MS: z.coerce.number().int().min(1000).max(30000).default(8000),
  CORS_ORIGIN: z.string().default('http://localhost:3001'),
  // Section 2.2: one web address per audience. Each falls back to FRONTEND_URL when unset.
  PATIENT_APP_URL: z.string().url().optional(),
  CLINICAL_APP_URL: z.string().url().optional(),
  FACILITY_APP_URL: z.string().url().optional(),
  ADMIN_APP_URL: z.string().url().optional(),

  DATABASE_URL: z.string().min(1, 'DATABASE_URL is required'),
  DB_MAX_CONNECTIONS: z.string().transform(Number).default('20'),
  DB_IDLE_TIMEOUT: z.string().transform(Number).default('20'),
  DB_CONNECT_TIMEOUT: z.string().transform(Number).default('10'),
  // 'require' for Neon or any hosted Postgres; 'disable' for the local Docker Postgres container.
  DATABASE_SSL: z.enum(['require', 'prefer', 'disable']).default('require'),

  JWT_SECRET: z.string().min(32, 'JWT_SECRET must be at least 32 characters'),
  JWT_REFRESH_SECRET: z.string().min(32, 'JWT_REFRESH_SECRET must be at least 32 characters'),
  JWT_RESET_SECRET: z.string().min(32, 'JWT_RESET_SECRET must be at least 32 characters'),
  JWT_EXPIRES_IN: z.string().default('8h'),
  JWT_REFRESH_EXPIRES_IN: z.string().default('30d'),
  JWT_ISSUER: z.string().default('careconnect-bn'),
  JWT_AUDIENCE: z.string().default('careconnect-api'),

  ENCRYPTION_KEY: z.string().length(32, 'ENCRYPTION_KEY must be exactly 32 characters'),
  HASH_SALT_ROUNDS: z.string().transform(Number).default('12'),

  RWANDA_TIMEZONE: z.string().default('Africa/Kigali'),
  DEFAULT_CURRENCY: z.string().default('RWF'),

  // Pesapal (https://developer.pesapal.com). Sandbox and production use different hosts.
  PESAPAL_ENVIRONMENT: z.enum(['sandbox', 'production']).default('sandbox'),
  PESAPAL_CONSUMER_KEY: z.string().optional(),
  PESAPAL_CONSUMER_SECRET: z.string().optional(),
  PESAPAL_IPN_ID: z.string().optional(),
  PESAPAL_IPN_URL: z.string().url().optional(),
  PESAPAL_CALLBACK_URL: z.string().url().optional(),
  PESAPAL_REFUNDS_ENABLED: z.enum(['true', 'false']).default('false'),
  DEMO_PAYMENTS_ENABLED: z.enum(['true', 'false']).default('false'),
  // MTN MoMo Collections (https://momodeveloper.mtn.com). Without the subscription key, API user and API key the
  // provider is unavailable. Sandbox: base https://sandbox.momodeveloper.mtn.com, target environment "sandbox"
  // (the sandbox only takes currency EUR). Production: the base URL and target environment MTN Rwanda gives.
  MTN_MOMO_BASE_URL: z.string().url().default('https://sandbox.momodeveloper.mtn.com'),
  MTN_MOMO_TARGET_ENVIRONMENT: z.string().min(1).default('sandbox'),
  MTN_MOMO_SUBSCRIPTION_KEY: z.string().optional(),
  MTN_MOMO_API_USER: z.string().optional(),
  MTN_MOMO_API_KEY: z.string().optional(),
  MTN_MOMO_CALLBACK_URL: z.string().url().optional(),
  MTN_MOMO_CURRENCY: z.string().length(3).default('RWF'),
  // Airtel Money collections (https://developers.airtel.africa). Sandbox (UAT): https://openapiuat.airtel.africa;
  // production: https://openapi.airtel.africa. Without the client id and secret the provider is unavailable.
  // The callback URL is registered in the Airtel developer portal, not sent per request.
  AIRTEL_MONEY_BASE_URL: z.string().url().default('https://openapiuat.airtel.africa'),
  AIRTEL_MONEY_CLIENT_ID: z.string().optional(),
  AIRTEL_MONEY_CLIENT_SECRET: z.string().optional(),
  AIRTEL_MONEY_COUNTRY: z.string().length(2).default('RW'),
  AIRTEL_MONEY_CURRENCY: z.string().length(3).default('RWF'),
  // How long a phone may take to approve before the attempt is given up as expired.
  MOBILE_MONEY_EXPIRY_MINUTES: z.string().transform(Number).default('15'),
  RECONCILIATION_INTERVAL_HOURS: z.coerce.number().min(0).default(24),
  // PC04: how often due appointment reminders are checked (0 turns reminders off).
  REMINDER_INTERVAL_MINUTES: z.coerce.number().min(0).default(10),
  // Section 14: notification delivery. NOTIFY_INTERVAL_SECONDS=0 turns the retry worker off
  // (new messages are still sent straight away; only retries and push receipts wait for it).
  NOTIFY_INTERVAL_SECONDS: z.coerce.number().int().min(0).default(15),
  // Where queued messages are sent from: 'inline' (this API, the default) or 'external' (the
  // isanomed-notifications service; this API then runs no notification worker and only wakes it).
  NOTIFICATIONS_DELIVERY: z.enum(['inline', 'external']).default('inline'),
  // How long a worker keeps the deliveries it picked before others may take them (it died).
  NOTIFY_CLAIM_LEASE_SECONDS: z.coerce.number().int().min(5).max(3600).default(60),
  // SMS: 'none' sends nothing; 'log' (not in production) records a send without contacting anyone.
  SMS_PROVIDER: z.enum(['none', 'log', 'africastalking']).default('none'),
  AT_USERNAME: z.string().optional(),
  AT_API_KEY: z.string().optional(),
  AT_SENDER_ID: z.string().max(11).optional(),
  AT_BASE_URL: z.string().url().optional(),
  // Secret part of the delivery-report address given to the SMS provider.
  SMS_WEBHOOK_TOKEN: z.string().min(24, 'SMS_WEBHOOK_TOKEN must be at least 24 characters').optional(),
  // Rwanda access: sign-in by SMS code. Development only: also write the code to the log, so it can be
  // tried with SMS_PROVIDER=log (refused in production).
  DEV_LOG_SIGN_IN_CODES: z.enum(['true', 'false']).default('false'),
  // Rwanda access: USSD menus for basic phones (Africa's Talking USSD callback). Off by default.
  USSD_ENABLED: z.enum(['true', 'false']).default('false'),
  // Secret part of the callback address given to Africa's Talking (or sent as X-Ussd-Token).
  USSD_WEBHOOK_TOKEN: z.string().min(24, 'USSD_WEBHOOK_TOKEN must be at least 24 characters').optional(),
  // Optional comma-separated list of IP addresses allowed to call the USSD callback.
  USSD_ALLOWED_IPS: z.string().optional(),
  // DRAFT: the USSD short code (for example *123#) is an owner decision; shown in the apps only.
  USSD_SERVICE_CODE: z.string().max(20).optional(),
  // How long a USSD menu session is kept between screens.
  USSD_SESSION_SECONDS: z.coerce.number().int().min(30).max(900).default(180),
  // Push: Expo's push service (the mobile app is an Expo app).
  PUSH_PROVIDER: z.enum(['none', 'expo']).default('none'),
  EXPO_ACCESS_TOKEN: z.string().optional(),
  EXPO_PUSH_URL: z.string().url().default('https://exp.host/--/api/v2/push'),

  // Section 6: AI service (isanomed-ai) and clinical content (isanomed-clinical).
  // Without AI_SERVICE_URL every intake runs as a fixed form (AI12).
  AI_SERVICE_URL: z.string().url().optional(),
  AI_SERVICE_TOKEN: z.string().min(32, 'AI_SERVICE_TOKEN must be at least 32 characters').optional(),
  // Section 15 (IN07): token for GET /metrics (Prometheus). Unset: the endpoint is off.
  METRICS_TOKEN: z.string().min(32, 'METRICS_TOKEN must be at least 32 characters').optional(),
  // Section 15 (IN14): requests per minute per signed-in user (or per IP when signed out), across the API. 0: off.
  API_RATE_LIMIT_PER_MINUTE: z.coerce.number().int().min(0).max(100000).default(300),
  // Section 15 (IN08): AI circuit breaker. DRAFT thresholds. When at least AI_BREAKER_MIN_CALLS calls in the
  // last AI_BREAKER_WINDOW_SECONDS failed at AI_BREAKER_FAILURE_RATE or more, AI is skipped (intakes run as a
  // fixed form) for AI_BREAKER_OPEN_SECONDS. AI_BREAKER_MIN_CALLS=0 turns it off.
  AI_BREAKER_MIN_CALLS: z.coerce.number().int().min(0).max(1000).default(5),
  AI_BREAKER_FAILURE_RATE: z.coerce.number().min(0.01).max(1).default(0.5),
  AI_BREAKER_WINDOW_SECONDS: z.coerce.number().int().min(10).max(86400).default(300),
  AI_BREAKER_OPEN_SECONDS: z.coerce.number().int().min(5).max(86400).default(120),
  // Section 15 (IN09): how often suspicious access is looked for (0: off). Thresholds are DRAFT.
  SECURITY_MONITOR_INTERVAL_SECONDS: z.coerce.number().int().min(0).max(86400).default(300),
  // Owner oversight: how often sensitive actions are turned into alerts for platform admins (0: off). DRAFT.
  OVERSIGHT_ALERT_INTERVAL_SECONDS: z.coerce.number().int().min(0).max(86400).default(30),
  // Section 12: the data platform's token for GET /analytics/events. Unset: the endpoint is off.
  ANALYTICS_EXPORT_TOKEN: z.string().min(32, 'ANALYTICS_EXPORT_TOKEN must be at least 32 characters').optional(),
  // Days an analytics event is kept here after it happened (the data platform keeps its own copy).
  ANALYTICS_OUTBOX_RETENTION_DAYS: z.coerce.number().int().min(1).max(365).default(30),
  // Section 16.2: consumers allowed to read GET /events, as name:token pairs separated by commas
  // (each token 32+ characters). Unset: the endpoint is off.
  EVENT_CONSUMERS: z
    .string()
    .optional()
    .refine((v) => !v || v.split(',').every((p) => /^[a-z0-9-]{2,40}:.{32,}$/.test(p.trim())), 'EVENT_CONSUMERS must be name:token pairs, tokens of 32+ characters'),
  EVENT_RETENTION_DAYS: z.coerce.number().int().min(1).max(365).default(30),
  // Where the vendored isanomed-contracts files live (relative to the working directory).
  CONTRACTS_DIR: z.string().default('src/contracts'),
  AI_SERVICE_TIMEOUT_MS: z.coerce.number().int().min(1000).max(120000).default(45000),
  CLINICAL_CONTENT_DIR: z.string().default('../isanomed-clinical'),
  SYMPTOM_VOCABULARY: z.string().regex(/^[a-z0-9-]+@\d+\.\d+\.\d+$/).default('symptom-vocabulary@0.1.0'),
  MEDICINE_CATALOG: z.string().regex(/^[a-z0-9-]+@\d+\.\d+\.\d+$/).default('medicines@0.1.0'),
  PRESCRIPTION_VALID_DAYS: z.coerce.number().int().min(1).max(365).default(30),
  INTAKE_GRAPH: z.string().regex(/^[a-z0-9-]+@\d+\.\d+\.\d+$/, 'INTAKE_GRAPH must look like general-intake@0.1.0').default('general-intake@0.1.0'),
  // Draft (not clinically approved) content is refused in production unless this is 'true'.
  ALLOW_DRAFT_CLINICAL_CONTENT: z.enum(['true', 'false']).optional(),
  RED_FLAG_RULES: z.string().default('emergency/red-flags@0.1.0'),
  VITAL_SIGN_RULES: z.string().default('measurements/vital-signs@0.1.0'),
  // EM16: allergy and interaction checks for prescribing and dispensing (isanomed-clinical/rules/medication-safety).
  MEDICATION_SAFETY_RULES: z.string().regex(/^medication-safety\/[a-z0-9-]+@\d+\.\d+\.\d+$/).default('medication-safety/medication-checks@0.1.0'),
  // EM04 / PD09: crisis rules, the wellbeing check-in and the crisis screen's words (isanomed-clinical).
  CRISIS_RULES: z.string().default('crisis/crisis-pathway@0.1.0'),
  WELLBEING_CHECKIN: z.string().regex(/^[a-z0-9-]+@\d+\.\d+\.\d+$/).default('wellbeing-checkin@0.1.0'),
  CRISIS_SUPPORT_CONTENT: z.string().regex(/^\d+\.\d+\.\d+$/).default('0.1.0'),
  // EM17: trend rules (isanomed-clinical/rules/trends). Findings go to the care team for review.
  TREND_RULES: z.string().regex(/^trends\/[a-z0-9-]+@\d+\.\d+\.\d+$/).default('trends/reading-trends@0.1.0'),
  // PB07: integrations patients may import readings from, comma separated (health_connect).
  // DRAFT owner decision: unset means health_connect outside production and none in production.
  APPROVED_DEVICE_INTEGRATIONS: z.string().optional(),
  // EM18 (exploration): fall / no-response alerts. Off everywhere unless 'true'; even then an alert is
  // raised only with an approval record of measured performance for SENSOR_ALERT_CONFIG.
  SENSOR_ALERTS_ENABLED: z.enum(['true', 'false']).default('false'),
  SENSOR_ALERT_CONFIG: z.string().regex(/^[a-z0-9-]+@\d+\.\d+\.\d+$/).default('sensor-alerts@0.1.0'),
  // AI11: what may be extracted from uploaded documents (isanomed-clinical/clinical-content).
  DOCUMENT_EXTRACTION_LIST: z.string().regex(/^[a-z0-9-]+@\d+\.\d+\.\d+$/).default('document-extraction@0.1.0'),
  // Isano companion: its rules, approved question lists and warning-sign phrases; and the home devices whose
  // screen photo the AI may read (isanomed-clinical/clinical-content, DRAFT).
  ISANO_COMPANION_CONTENT: z.string().regex(/^[a-z0-9-]+@\d+\.\d+\.\d+$/).default('isano-companion@0.1.0'),
  READING_PHOTO_CONTENT: z.string().regex(/^[a-z0-9-]+@\d+\.\d+\.\d+$/).default('reading-photo@0.1.0'),
  // The engine (shown as AI): treatment protocols and screening programme templates (DRAFT).
  TREATMENT_PROTOCOLS_CONTENT: z.string().regex(/^[a-z0-9-]+@\d+\.\d+\.\d+$/).default('treatment-protocols@0.1.0'),
  SCREENING_PROGRAMMES_CONTENT: z.string().regex(/^[a-z0-9-]+@\d+\.\d+\.\d+$/).default('screening-programmes@0.1.0'),
  // EM13: how often unacknowledged emergency alerts are checked for escalation (0 turns it off).
  ESCALATION_INTERVAL_SECONDS: z.coerce.number().int().min(0).default(60),
  // AD13: how often the alert worker runs the service checks (0 turns it off).
  MONITOR_INTERVAL_SECONDS: z.coerce.number().int().min(0).default(120),
  INTAKES_PER_PATIENT_PER_DAY: z.coerce.number().int().min(1).max(100).default(10),

  // PF18: file storage in S3-compatible object storage (SeaweedFS in isanomed-infra). 'none' refuses
  // uploads with a clear message; production requires 's3'.
  STORAGE_DRIVER: z.enum(['none', 's3']).default('none'),
  S3_ENDPOINT: z.string().url().optional(),
  S3_REGION: z.string().default('us-east-1'),
  S3_BUCKET: z.string().regex(/^[a-z0-9][a-z0-9.-]{2,62}$/, 'S3_BUCKET must be a valid bucket name').default('isanomed-files'),
  S3_ACCESS_KEY_ID: z.string().optional(),
  S3_SECRET_ACCESS_KEY: z.string().optional(),
  S3_FORCE_PATH_STYLE: z.enum(['true', 'false']).default('true'),
  FILE_MAX_MB: z.coerce.number().int().min(1).max(50).default(10),
  // Malware scanning of uploads with ClamAV (clamd). 'none' is refused in production.
  FILE_SCAN: z.enum(['none', 'clamav']).default('none'),
  CLAMAV_HOST: z.string().default('localhost'),
  CLAMAV_PORT: z.coerce.number().int().min(1).max(65535).default(3310),
  CLAMAV_TIMEOUT_MS: z.coerce.number().int().min(1000).max(300000).default(60000),
  // PF21: background jobs (BullMQ on Redis). Unset: jobs run on in-process timers (development only).
  REDIS_URL: z.string().optional(),
  JOB_QUEUE_PREFIX: z.string().regex(/^[a-z0-9-]+$/).default('isanomed'),

  // Resend (https://resend.com)
  RESEND_API_KEY: z.string().optional(),
  RESEND_FROM_ADDRESS: z.string().default('IsanoMed <no-reply@isanomed.org>'),
  RESEND_REPLY_TO: z.string().optional(),
  RESEND_WEBHOOK_SECRET: z.string().optional(),

  // Internal video calls: WebRTC media between browsers, signalling on this server,
  // and a self-hosted TURN relay (coturn) for networks that block direct connections.
  VIDEO_STUN_URLS: z.string().default('stun:localhost:3478'),
  VIDEO_TURN_URLS: z.string().default('turn:localhost:3478?transport=udp'),
  VIDEO_TURN_SECRET: z.string().min(32, 'VIDEO_TURN_SECRET must be at least 32 characters').optional(),
  VIDEO_JOIN_WINDOW_BEFORE_MIN: z.string().transform(Number).default('15'),
  VIDEO_JOIN_WINDOW_AFTER_MIN: z.string().transform(Number).default('30'),
});

const parsed = envSchema.parse(process.env);

// Production must not start with missing provider secrets (OPS-01).
const requiredInProduction: Array<keyof typeof parsed> = [
  'PESAPAL_CONSUMER_KEY',
  'PESAPAL_CONSUMER_SECRET',
  'PESAPAL_IPN_ID',
  'PESAPAL_IPN_URL',
  'PESAPAL_CALLBACK_URL',
  'RESEND_API_KEY',
  'VIDEO_TURN_SECRET',
];

if (parsed.NODE_ENV === 'production') {
  const missing = requiredInProduction.filter((key) => !parsed[key]);
  if (missing.length > 0) {
    throw new Error(`Missing required production environment variables: ${missing.join(', ')}`);
  }

  // Browsers need the server's public host name or IP, not a Docker or loopback name.
  const internalIce = [parsed.VIDEO_STUN_URLS, parsed.VIDEO_TURN_URLS].some((urls) =>
    /(^|,)\s*(stun|turns?):(coturn|localhost|127\.0\.0\.1)[:?]/.test(urls));
  if (internalIce) {
    console.warn('VIDEO_STUN_URLS / VIDEO_TURN_URLS point at coturn/localhost, which browsers cannot reach. Use the public host of the TURN server.');
  }
}

if (parsed.NODE_ENV === 'production') {
  if (parsed.STORAGE_DRIVER !== 's3') throw new Error('Production needs STORAGE_DRIVER=s3 (file storage)');
  if (parsed.FILE_SCAN !== 'clamav') throw new Error('Production needs FILE_SCAN=clamav: uploads must be scanned for malware');
  if (!parsed.REDIS_URL) throw new Error('Production needs REDIS_URL (background jobs)');
}
if (parsed.STORAGE_DRIVER === 's3' && (!parsed.S3_ENDPOINT || !parsed.S3_ACCESS_KEY_ID || !parsed.S3_SECRET_ACCESS_KEY)) {
  throw new Error('STORAGE_DRIVER=s3 needs S3_ENDPOINT, S3_ACCESS_KEY_ID and S3_SECRET_ACCESS_KEY');
}

if (parsed.SMS_PROVIDER === 'log' && parsed.NODE_ENV === 'production') {
  throw new Error('SMS_PROVIDER=log only records sends and is not allowed in production');
}
if (parsed.SMS_PROVIDER === 'africastalking' && (!parsed.AT_USERNAME || !parsed.AT_API_KEY)) {
  throw new Error('SMS_PROVIDER=africastalking needs AT_USERNAME and AT_API_KEY');
}

if (parsed.DEV_LOG_SIGN_IN_CODES === 'true' && parsed.NODE_ENV === 'production') {
  throw new Error('DEV_LOG_SIGN_IN_CODES writes sign-in codes to the log and is not allowed in production');
}
if (parsed.USSD_ENABLED === 'true' && !parsed.USSD_WEBHOOK_TOKEN) {
  throw new Error('USSD_ENABLED=true needs USSD_WEBHOOK_TOKEN');
}

if (parsed.AI_SERVICE_URL && !parsed.AI_SERVICE_TOKEN) {
  throw new Error('AI_SERVICE_URL is set but AI_SERVICE_TOKEN is missing');
}

const envVars = parsed;

const trimSlash = (url: string) => url.replace(/\/$/, '');
const sites = {
  app: trimSlash(envVars.PATIENT_APP_URL ?? envVars.FRONTEND_URL),
  clinical: trimSlash(envVars.CLINICAL_APP_URL ?? envVars.FRONTEND_URL),
  facility: trimSlash(envVars.FACILITY_APP_URL ?? envVars.FRONTEND_URL),
  admin: trimSlash(envVars.ADMIN_APP_URL ?? envVars.FRONTEND_URL),
};
// Browsers on any of the web addresses may call the API, plus whatever CORS_ORIGIN lists.
const corsOrigins = [
  ...new Set([
    ...envVars.CORS_ORIGIN.split(',').map((origin) => origin.trim()).filter(Boolean),
    ...Object.values(sites).map((url) => new URL(url).origin),
  ]),
];

export const config = {
  env: envVars.NODE_ENV,
  port: envVars.PORT,
  apiVersion: envVars.API_VERSION,
  frontendUrl: envVars.FRONTEND_URL,
  // Section 13: this API's public address, given to approved partners for their signed callbacks.
  publicApiUrl: envVars.PUBLIC_API_URL?.replace(/\/$/, ''),
  partnerTimeoutMs: envVars.PARTNER_TIMEOUT_MS,
  corsOrigin: envVars.CORS_ORIGIN,
  corsOrigins,
  sites,

  database: {
    url: envVars.DATABASE_URL,
    // postgres-js takes `false` (not "disable") to turn SSL off.
    ssl: envVars.DATABASE_SSL === 'disable' ? false : envVars.DATABASE_SSL,
    maxConnections: envVars.DB_MAX_CONNECTIONS,
    idleTimeout: envVars.DB_IDLE_TIMEOUT,
    connectTimeout: envVars.DB_CONNECT_TIMEOUT,
  },

  jwt: {
    secret: envVars.JWT_SECRET,
    refreshSecret: envVars.JWT_REFRESH_SECRET,
    resetSecret: envVars.JWT_RESET_SECRET,
    expiresIn: envVars.JWT_EXPIRES_IN,
    refreshExpiresIn: envVars.JWT_REFRESH_EXPIRES_IN,
    issuer: envVars.JWT_ISSUER,
    audience: envVars.JWT_AUDIENCE,
  },

  encryption: {
    key: envVars.ENCRYPTION_KEY,
    saltRounds: envVars.HASH_SALT_ROUNDS,
  },

  storage: {
    driver: envVars.STORAGE_DRIVER,
    endpoint: envVars.S3_ENDPOINT,
    region: envVars.S3_REGION,
    bucket: envVars.S3_BUCKET,
    accessKeyId: envVars.S3_ACCESS_KEY_ID,
    secretAccessKey: envVars.S3_SECRET_ACCESS_KEY,
    forcePathStyle: envVars.S3_FORCE_PATH_STYLE === 'true',
    maxBytes: envVars.FILE_MAX_MB * 1024 * 1024,
    scan: envVars.FILE_SCAN,
    clamav: { host: envVars.CLAMAV_HOST, port: envVars.CLAMAV_PORT, timeoutMs: envVars.CLAMAV_TIMEOUT_MS },
  },

  jobs: {
    redisUrl: envVars.REDIS_URL,
    prefix: envVars.JOB_QUEUE_PREFIX,
  },

  rwanda: {
    timezone: envVars.RWANDA_TIMEZONE,
    currency: envVars.DEFAULT_CURRENCY,
    languages: ['en', 'rw', 'fr'],
  },

  reconciliation: {
    intervalHours: envVars.RECONCILIATION_INTERVAL_HOURS,
  },
  reminders: {
    intervalMinutes: envVars.REMINDER_INTERVAL_MINUTES,
  },
  notifications: {
    intervalSeconds: envVars.NOTIFY_INTERVAL_SECONDS,
    delivery: envVars.NOTIFICATIONS_DELIVERY,
    claimLeaseSeconds: envVars.NOTIFY_CLAIM_LEASE_SECONDS,
    sms: {
      provider: envVars.SMS_PROVIDER,
      username: envVars.AT_USERNAME,
      apiKey: envVars.AT_API_KEY,
      senderId: envVars.AT_SENDER_ID,
      baseUrl: (envVars.AT_BASE_URL ?? (envVars.AT_USERNAME === 'sandbox' ? 'https://api.sandbox.africastalking.com' : 'https://api.africastalking.com')).replace(/\/+$/, ''),
      webhookToken: envVars.SMS_WEBHOOK_TOKEN,
    },
    devLogSignInCodes: envVars.DEV_LOG_SIGN_IN_CODES === 'true',
    push: {
      provider: envVars.PUSH_PROVIDER,
      accessToken: envVars.EXPO_ACCESS_TOKEN,
      url: envVars.EXPO_PUSH_URL.replace(/\/+$/, ''),
    },
  },
  ussd: {
    enabled: envVars.USSD_ENABLED === 'true',
    webhookToken: envVars.USSD_WEBHOOK_TOKEN,
    allowedIps: (envVars.USSD_ALLOWED_IPS ?? '').split(',').map((ip) => ip.trim()).filter(Boolean),
    serviceCode: envVars.USSD_SERVICE_CODE ?? null,
    sessionSeconds: envVars.USSD_SESSION_SECONDS,
  },
  ai: {
    serviceUrl: envVars.AI_SERVICE_URL?.replace(/\/+$/, ''),
    serviceToken: envVars.AI_SERVICE_TOKEN,
    timeoutMs: envVars.AI_SERVICE_TIMEOUT_MS,
  },
  clinicalContent: {
    dir: envVars.CLINICAL_CONTENT_DIR,
    intakeGraph: envVars.INTAKE_GRAPH,
    symptomVocabulary: envVars.SYMPTOM_VOCABULARY,
    medicineCatalog: envVars.MEDICINE_CATALOG,
    prescriptionValidDays: envVars.PRESCRIPTION_VALID_DAYS,
    allowDraft: envVars.ALLOW_DRAFT_CLINICAL_CONTENT
      ? envVars.ALLOW_DRAFT_CLINICAL_CONTENT === 'true'
      : envVars.NODE_ENV !== 'production',
    intakesPerPatientPerDay: envVars.INTAKES_PER_PATIENT_PER_DAY,
    redFlagRules: envVars.RED_FLAG_RULES,
    vitalSignRules: envVars.VITAL_SIGN_RULES,
    medicationSafetyRules: envVars.MEDICATION_SAFETY_RULES,
    crisisRules: envVars.CRISIS_RULES,
    wellbeingCheckin: envVars.WELLBEING_CHECKIN,
    crisisSupportVersion: envVars.CRISIS_SUPPORT_CONTENT,
    trendRules: envVars.TREND_RULES,
    sensorAlertConfig: envVars.SENSOR_ALERT_CONFIG,
    documentExtractionList: envVars.DOCUMENT_EXTRACTION_LIST,
    isanoCompanion: envVars.ISANO_COMPANION_CONTENT,
    readingPhoto: envVars.READING_PHOTO_CONTENT,
    treatmentProtocols: envVars.TREATMENT_PROTOCOLS_CONTENT,
    screeningProgrammes: envVars.SCREENING_PROGRAMMES_CONTENT,
  },
  devices: {
    approvedIntegrations: (envVars.APPROVED_DEVICE_INTEGRATIONS ?? (envVars.NODE_ENV === 'production' ? '' : 'health_connect'))
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean),
  },
  sensorAlerts: {
    enabled: envVars.SENSOR_ALERTS_ENABLED === 'true',
  },
  events: {
    consumers: (envVars.EVENT_CONSUMERS ?? '')
      .split(',')
      .map((p) => p.trim())
      .filter(Boolean)
      .map((p) => ({ name: p.slice(0, p.indexOf(':')), token: p.slice(p.indexOf(':') + 1) })),
    retentionDays: envVars.EVENT_RETENTION_DAYS,
    contractsDir: envVars.CONTRACTS_DIR,
  },
  metrics: {
    token: envVars.METRICS_TOKEN,
  },
  apiRateLimitPerMinute: envVars.API_RATE_LIMIT_PER_MINUTE,
  aiBreaker: {
    minCalls: envVars.AI_BREAKER_MIN_CALLS,
    failureRate: envVars.AI_BREAKER_FAILURE_RATE,
    windowMs: envVars.AI_BREAKER_WINDOW_SECONDS * 1000,
    openMs: envVars.AI_BREAKER_OPEN_SECONDS * 1000,
  },
  securityMonitor: {
    intervalSeconds: envVars.SECURITY_MONITOR_INTERVAL_SECONDS,
  },
  oversight: {
    alertIntervalSeconds: envVars.OVERSIGHT_ALERT_INTERVAL_SECONDS,
  },
  analytics: {
    exportToken: envVars.ANALYTICS_EXPORT_TOKEN,
    outboxRetentionDays: envVars.ANALYTICS_OUTBOX_RETENTION_DAYS,
  },
  monitoring: {
    intervalSeconds: envVars.MONITOR_INTERVAL_SECONDS,
  },
  emergency: {
    escalationIntervalSeconds: envVars.ESCALATION_INTERVAL_SECONDS,
  },
  pesapal: {
    environment: envVars.PESAPAL_ENVIRONMENT,
    consumerKey: envVars.PESAPAL_CONSUMER_KEY,
    consumerSecret: envVars.PESAPAL_CONSUMER_SECRET,
    ipnId: envVars.PESAPAL_IPN_ID,
    ipnUrl: envVars.PESAPAL_IPN_URL,
    callbackUrl: envVars.PESAPAL_CALLBACK_URL,
    refundsEnabled: envVars.PESAPAL_REFUNDS_ENABLED === 'true',
    currency: envVars.DEFAULT_CURRENCY,
  },
  demoPaymentsEnabled: envVars.DEMO_PAYMENTS_ENABLED === 'true',
  mtnMomo: {
    baseUrl: envVars.MTN_MOMO_BASE_URL.replace(/\/+$/, ''),
    targetEnvironment: envVars.MTN_MOMO_TARGET_ENVIRONMENT,
    subscriptionKey: envVars.MTN_MOMO_SUBSCRIPTION_KEY,
    apiUser: envVars.MTN_MOMO_API_USER,
    apiKey: envVars.MTN_MOMO_API_KEY,
    callbackUrl: envVars.MTN_MOMO_CALLBACK_URL,
    currency: envVars.MTN_MOMO_CURRENCY,
  },
  airtelMoney: {
    baseUrl: envVars.AIRTEL_MONEY_BASE_URL.replace(/\/+$/, ''),
    clientId: envVars.AIRTEL_MONEY_CLIENT_ID,
    clientSecret: envVars.AIRTEL_MONEY_CLIENT_SECRET,
    country: envVars.AIRTEL_MONEY_COUNTRY,
    currency: envVars.AIRTEL_MONEY_CURRENCY,
  },
  mobileMoneyExpiryMinutes: envVars.MOBILE_MONEY_EXPIRY_MINUTES,

  email: {
    resendApiKey: envVars.RESEND_API_KEY,
    fromAddress: envVars.RESEND_FROM_ADDRESS,
    replyTo: envVars.RESEND_REPLY_TO,
    webhookSecret: envVars.RESEND_WEBHOOK_SECRET,
  },

  video: {
    stunUrls: envVars.VIDEO_STUN_URLS.split(',').map((url) => url.trim()).filter(Boolean),
    turnUrls: envVars.VIDEO_TURN_URLS.split(',').map((url) => url.trim()).filter(Boolean),
    turnSecret: envVars.VIDEO_TURN_SECRET,
    joinWindowBeforeMin: envVars.VIDEO_JOIN_WINDOW_BEFORE_MIN,
    joinWindowAfterMin: envVars.VIDEO_JOIN_WINDOW_AFTER_MIN,
  },
} as const;
