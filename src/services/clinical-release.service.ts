import fs from 'fs';
import path from 'path';
import { createHash } from 'crypto';
import { config } from '../config/env';
import { logger } from '../config/logger';

// AD08: clinical content release. Content lives in the isanomed-clinical repository; a version may
// be used with patients only when its file says "approved" AND a matching approval record exists in
// approvals/<id>@<version>.json, signed off by a named clinical owner. The loaders call
// releaseCheck(), so a file marked approved without its record is refused, the same rule as the
// repository's validator. Drafts are only usable where ALLOW_DRAFT_CLINICAL_CONTENT is true.

const root = () => path.resolve(process.cwd(), config.clinicalContent.dir);

export interface ApprovalRecord {
  content: string;
  version: string;
  approvedBy: string;
  role: string;
  registration?: string;
  approvedOn: string;
  scope: string;
  languages?: string[];
}

export const approvalRecord = (id: string, version: string): ApprovalRecord | null => {
  if (!/^[a-z0-9-]+$/.test(id) || !/^\d+\.\d+\.\d+$/.test(version)) return null;
  const file = path.join(root(), 'approvals', `${id}@${version}.json`);
  try {
    const record = JSON.parse(fs.readFileSync(file, 'utf8')) as ApprovalRecord;
    for (const key of ['approvedBy', 'role', 'approvedOn', 'scope'] as const) if (!record[key]) return null;
    if (record.content !== id || record.version !== version) return null;
    return record;
  } catch {
    return null;
  }
};

export type ReleaseState = 'approved' | 'draft_allowed' | 'draft_refused' | 'approved_without_record' | 'retired' | 'missing';

/** Whether a content version may be used here, and why not. */
export const releaseCheck = (doc: { id?: string; version?: string; status?: string }, allowDraft = config.clinicalContent.allowDraft): { usable: boolean; state: ReleaseState } => {
  if (doc.status === 'retired') return { usable: false, state: 'retired' };
  if (doc.status === 'draft') return { usable: allowDraft, state: allowDraft ? 'draft_allowed' : 'draft_refused' };
  if (doc.status === 'approved') {
    if (approvalRecord(doc.id, doc.version)) return { usable: true, state: 'approved' };
    logger.error(`Clinical content ${doc.id}@${doc.version} is marked approved but has no approval record; it is not used`);
    return { usable: false, state: 'approved_without_record' };
  }
  return { usable: false, state: 'missing' };
};

interface ContentSlot {
  key: string;
  label: string;
  ref: string;
  /** Folder holding the versions, relative to the repository root. */
  folder: string;
  id: string;
  version: string;
}

const slots = (): ContentSlot[] => {
  const simple = (key: string, label: string, ref: string, base: string): ContentSlot => {
    const [id, version] = ref.split('@');
    return { key, label, ref, folder: path.join(base, id), id, version };
  };
  const rule = (key: string, label: string, ref: string): ContentSlot => {
    const m = /^([a-z0-9-]+)\/([a-z0-9-]+)@(.+)$/.exec(ref) ?? [];
    return { key, label, ref, folder: path.join('rules', m[1] ?? '', m[2] ?? ''), id: m[2] ?? ref, version: m[3] ?? '' };
  };
  const c = config.clinicalContent;
  return [
    simple('intakeGraph', 'Intake questions', c.intakeGraph, 'question-graphs'),
    simple('symptomVocabulary', 'Symptom list', c.symptomVocabulary, 'clinical-content'),
    simple('medicineCatalog', 'Medicines list', c.medicineCatalog, 'clinical-content'),
    rule('redFlagRules', 'Emergency warning-sign rules', c.redFlagRules),
    rule('vitalSignRules', 'Reading (vital sign) rules', c.vitalSignRules),
    rule('crisisRules', 'Crisis pathway rules', c.crisisRules),
    simple('wellbeingCheckin', 'Wellbeing check-in', c.wellbeingCheckin, path.join('wellbeing', 'check-ins')),
    simple('crisisSupport', 'Crisis screen wording', `crisis-support@${c.crisisSupportVersion}`, 'wellbeing'),
    rule('medicationSafetyRules', 'Medication safety rules (allergies and interactions)', c.medicationSafetyRules),
    rule('trendRules', 'Reading trend rules (care team review)', c.trendRules),
    simple('sensorAlertConfig', 'Sensor alert detector settings (exploration)', c.sensorAlertConfig, 'clinical-content'),
    simple('documentExtractionList', 'What AI may extract from documents', c.documentExtractionList, 'clinical-content'),
    simple('treatmentProtocols', 'Treatment protocols (the engine proposes, a doctor signs)', c.treatmentProtocols, 'clinical-content'),
    simple('screeningProgrammes', 'Screening programme templates', c.screeningProgrammes, 'clinical-content'),
  ];
};

const readDoc = (file: string): { id: string; version: string; status: string; raw: Buffer } | null => {
  try {
    const raw = fs.readFileSync(file);
    const doc = JSON.parse(raw.toString('utf8')) as { id?: string; version?: string; status?: string };
    return { id: doc.id ?? '', version: doc.version ?? '', status: doc.status ?? 'unknown', raw };
  } catch {
    return null;
  }
};

/**
 * For the admin view: each piece of clinical content the platform uses, the version configured,
 * whether it is in use here and why, its approval record, a fingerprint of the exact file, and the
 * other versions available with their status.
 */
export const releaseOverview = () => {
  const allowDraft = config.clinicalContent.allowDraft;
  const content = slots().map((slot) => {
    const dir = path.join(root(), slot.folder);
    const doc = readDoc(path.join(dir, `${slot.version}.json`));
    const check = doc ? releaseCheck({ id: doc.id, version: doc.version, status: doc.status }, allowDraft) : { usable: false, state: 'missing' as ReleaseState };
    let versions: { version: string; status: string; approved: boolean }[] = [];
    try {
      versions = fs
        .readdirSync(dir)
        .filter((f) => /^\d+\.\d+\.\d+\.json$/.test(f))
        .map((f) => {
          const d = readDoc(path.join(dir, f));
          const version = f.replace(/\.json$/, '');
          return { version, status: d?.status ?? 'unreadable', approved: Boolean(d && d.status === 'approved' && approvalRecord(d.id, version)) };
        })
        .sort((a, b) => a.version.localeCompare(b.version, undefined, { numeric: true }));
    } catch {
      versions = [];
    }
    return {
      key: slot.key,
      label: slot.label,
      configured: slot.ref,
      status: doc?.status ?? 'missing',
      state: check.state,
      inUse: check.usable,
      fingerprint: doc ? createHash('sha256').update(doc.raw).digest('hex') : null,
      approval: doc ? approvalRecord(doc.id || slot.id, slot.version) : null,
      versions,
    };
  });
  return {
    draftsAllowed: allowDraft,
    environment: config.env,
    content,
    warnings: [
      ...(allowDraft && config.env === 'production' ? ['Draft clinical content is allowed on a production server'] : []),
      ...content.filter((c) => c.state === 'draft_allowed').map((c) => `${c.label} is a draft that has not been clinically approved`),
      ...content.filter((c) => !c.inUse).map((c) => `${c.label} (${c.configured}) is not in use: ${c.state.replace(/_/g, ' ')}`),
    ],
  };
};
