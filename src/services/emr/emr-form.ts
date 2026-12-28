import { createHash, createHmac } from 'crypto';
import { config } from '../../config/env';

// EMR-4: the consultation form, steps 1 to 10 in Dr. Remy's order. Step 10 and the "needed to sign"
// rules were proposed in the physician demo report for the doctors to review; they are form rules,
// not clinical thresholds. Pure functions only (no database), so they are unit tested directly.

export const CONSULTATION_STEPS = [
  { step: 1, key: 'chief_complaints', title: 'Chief complaints', requiredToSign: true, note: 'Complaint and duration' },
  { step: 2, key: 'vital_signs', title: 'Vital signs', requiredToSign: false, note: 'May be unavailable by video' },
  { step: 3, key: 'physical_exams', title: 'Physical exams', requiredToSign: false, note: 'May be unavailable by video' },
  { step: 4, key: 'history', title: 'History', requiredToSign: true, note: 'Allergies are needed, with "none known" as a choice' },
  { step: 5, key: 'probable_diagnosis', title: 'Probable diagnosis', requiredToSign: true, note: 'One or more' },
  { step: 6, key: 'lab_investigations', title: 'Lab investigations', requiredToSign: false, note: 'Test, date, result, file' },
  { step: 7, key: 'radiology_exams', title: 'Radiology exams', requiredToSign: false, note: 'Exam, date, report, file' },
  { step: 8, key: 'final_diagnosis', title: 'Final diagnosis', requiredToSign: true, note: 'One or more' },
  { step: 9, key: 'plan', title: 'Plan', requiredToSign: true, note: 'Treatment, prescriptions, advice, follow-up date, referral' },
  { step: 10, key: 'review_and_sign', title: 'Review and sign', requiredToSign: true, note: "Doctor's name, licence number, date and time" },
] as const;
export type StepKey = (typeof CONSULTATION_STEPS)[number]['key'];

/** Body systems offered for physical exam findings (free text is allowed for "other"). */
export const EXAM_SYSTEMS = [
  'general',
  'head_and_neck',
  'eyes',
  'ears_nose_throat',
  'cardiovascular',
  'respiratory',
  'abdomen',
  'genitourinary',
  'musculoskeletal',
  'neurological',
  'skin',
  'mental_state',
  'other',
] as const;

export interface FormVitals {
  temperatureC: number | null;
  systolicMmhg: number | null;
  diastolicMmhg: number | null;
  pulsePerMin: number | null;
  respiratoryRatePerMin: number | null;
  oxygenSaturationPct: number | null;
  weightKg: number | null;
  heightCm: number | null;
  notTakenReason: string | null;
  measuredAt?: string | null;
}

export interface FormHistoryItem {
  itemId: string;
  type: 'allergy' | 'medical' | 'surgical' | 'sexual' | 'medication' | 'other';
  detail: string;
  status: 'active' | 'resolved' | 'entered_in_error';
  lastConfirmedAt: string | null;
  confirmedInThisConsultation?: boolean;
}

export interface FormInvestigation {
  investigationId: string;
  type: 'lab' | 'radiology';
  name: string;
  requestedOn: string;
  result: string | null;
  resultOn: string | null;
  fileId: string | null;
  labOrderId: string | null;
}

export interface FormLink {
  kind: 'prescription' | 'referral' | 'lab_order';
  refId: string;
}

/** Everything a signature covers. Also the shape stored as the signed snapshot. */
export interface ConsultationForm {
  consultationId: string;
  appointmentId: string;
  patientUserId: string;
  doctorId: string;
  chiefComplaints: { complaint: string; duration: string | null }[];
  vitals: FormVitals | null;
  examFindings: { system: string; finding: string }[];
  examNotDoneReason: string | null;
  history: { allergyStatus: 'none_known' | 'recorded' | null; items: FormHistoryItem[] };
  probableDiagnoses: string[];
  investigations: FormInvestigation[];
  finalDiagnoses: string[];
  plan: { treatment: string | null; advice: string | null; followUpDate: string | null; links: FormLink[] };
}

export interface SigningProblem {
  step: number;
  field: string;
  message: string;
}

const filled = (v: string | null | undefined) => typeof v === 'string' && v.trim().length > 0;

const vitalsTaken = (v: FormVitals | null) =>
  Boolean(
    v &&
      [v.temperatureC, v.systolicMmhg, v.diastolicMmhg, v.pulsePerMin, v.respiratoryRatePerMin, v.oxygenSaturationPct, v.weightKg, v.heightCm].some(
        (x) => x !== null && x !== undefined,
      ),
  );

/** What is still missing before the consultation can be signed (empty = ready). */
export const signingProblems = (form: ConsultationForm, signer: { licenceNumber: string | null }): SigningProblem[] => {
  const problems: SigningProblem[] = [];
  if (!form.chiefComplaints.some((c) => filled(c.complaint))) {
    problems.push({ step: 1, field: 'chiefComplaints', message: 'Add at least one chief complaint' });
  }
  const activeAllergies = form.history.items.filter((i) => i.type === 'allergy' && i.status === 'active');
  if (form.history.allergyStatus === null) {
    problems.push({ step: 4, field: 'allergyStatus', message: 'Record the allergies, or choose "none known"' });
  } else if (form.history.allergyStatus === 'recorded' && activeAllergies.length === 0) {
    problems.push({ step: 4, field: 'allergyStatus', message: 'Add the allergy, or choose "none known"' });
  } else if (form.history.allergyStatus === 'none_known' && activeAllergies.length > 0) {
    problems.push({ step: 4, field: 'allergyStatus', message: 'Allergies are recorded for this patient: confirm them or mark them resolved instead of "none known"' });
  }
  if (!form.probableDiagnoses.some(filled)) {
    problems.push({ step: 5, field: 'probableDiagnoses', message: 'Add at least one probable diagnosis' });
  }
  if (!form.finalDiagnoses.some(filled)) {
    problems.push({ step: 8, field: 'finalDiagnoses', message: 'Add at least one final diagnosis' });
  }
  const planGiven = filled(form.plan.treatment) || filled(form.plan.advice) || form.plan.links.some((l) => l.kind === 'prescription' || l.kind === 'referral');
  if (!planGiven) {
    problems.push({ step: 9, field: 'plan', message: 'Write the treatment or advice, or add a prescription or referral' });
  }
  if (!filled(signer.licenceNumber)) {
    problems.push({ step: 10, field: 'licenceNumber', message: 'Your practising licence number is missing from your profile' });
  }
  return problems;
};

/** Per-step progress for the form's step list. */
export const stepProgress = (form: ConsultationForm, signed: boolean) => {
  const complete: Record<StepKey, boolean> = {
    chief_complaints: form.chiefComplaints.some((c) => filled(c.complaint)),
    vital_signs: vitalsTaken(form.vitals) || filled(form.vitals?.notTakenReason),
    physical_exams: form.examFindings.some((f) => filled(f.finding)) || filled(form.examNotDoneReason),
    history: form.history.allergyStatus !== null,
    probable_diagnosis: form.probableDiagnoses.some(filled),
    lab_investigations: form.investigations.some((i) => i.type === 'lab'),
    radiology_exams: form.investigations.some((i) => i.type === 'radiology'),
    final_diagnosis: form.finalDiagnoses.some(filled),
    plan: filled(form.plan.treatment) || filled(form.plan.advice) || form.plan.links.length > 0 || filled(form.plan.followUpDate),
    review_and_sign: signed,
  };
  return CONSULTATION_STEPS.map((s) => ({ ...s, complete: complete[s.key] }));
};

/** Investigations requested but without a result yet (EMR-6: the consultation can wait for them). */
export const pendingInvestigations = (form: Pick<ConsultationForm, 'investigations'>) =>
  form.investigations.filter((i) => !filled(i.result) && !i.fileId).length;

/** JSON with sorted keys, so the hash does not depend on key order. */
export const canonicalJson = (value: unknown): string => {
  if (value === null || typeof value !== 'object') return JSON.stringify(value ?? null);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(',')}}`;
};

export interface SignedSnapshot {
  form: ConsultationForm;
  signedAt: string;
  signedBy: string;
  signedName: string;
  signedLicenceNumber: string;
}

const signingKey = () => createHash('sha256').update(`isanomed-consultation-signing:${config.encryption.key}`).digest();

/** EMR-7: hash and server signature over the signed content. */
export const sealSnapshot = (snapshot: SignedSnapshot) => {
  const contentHash = createHash('sha256').update(canonicalJson(snapshot)).digest('hex');
  const signature = createHmac('sha256', signingKey()).update(contentHash).digest('hex');
  return { contentHash, signature };
};

export const snapshotIntegrity = (
  snapshot: unknown,
  contentHash: string | null,
  signature: string | null,
): 'intact' | 'tampered' | 'unsigned' | 'legacy' => {
  if (!contentHash || !signature) {
    if (snapshot && typeof snapshot === 'object' && (snapshot as { legacyNotes?: boolean }).legacyNotes) return 'legacy';
    return 'unsigned';
  }
  const again = sealSnapshot(snapshot as SignedSnapshot);
  return again.contentHash === contentHash && again.signature === signature ? 'intact' : 'tampered';
};

/** Sexual history is private: removed unless the reader asked to open it. */
export const withoutSexualHistory = <T extends { history: { items: FormHistoryItem[] } }>(form: T, include: boolean): T & { history: { sexualHistoryHidden: number } } => {
  const hidden = include ? 0 : form.history.items.filter((i) => i.type === 'sexual').length;
  return {
    ...form,
    history: {
      ...form.history,
      items: include ? form.history.items : form.history.items.filter((i) => i.type !== 'sexual'),
      sexualHistoryHidden: hidden,
    },
  };
};
