import {
  CONSULTATION_STEPS,
  canonicalJson,
  pendingInvestigations,
  sealSnapshot,
  signingProblems,
  snapshotIntegrity,
  stepProgress,
  withoutSexualHistory,
  type ConsultationForm,
  type SignedSnapshot,
} from '../services/emr/emr-form';

// EMR-4, EMR-6, EMR-7: the consultation form's order, signing rules, seal and private sexual history.
// Made-up patient data only.

const empty = (): ConsultationForm => ({
  consultationId: '11111111-1111-4111-8111-111111111111',
  appointmentId: '22222222-2222-4222-8222-222222222222',
  patientUserId: '33333333-3333-4333-8333-333333333333',
  doctorId: '44444444-4444-4444-8444-444444444444',
  chiefComplaints: [],
  vitals: null,
  examFindings: [],
  examNotDoneReason: null,
  history: { allergyStatus: null, items: [] },
  probableDiagnoses: [],
  investigations: [],
  finalDiagnoses: [],
  plan: { treatment: null, advice: null, followUpDate: null, links: [] },
});

const complete = (): ConsultationForm => ({
  ...empty(),
  chiefComplaints: [{ complaint: 'Headache (test)', duration: '3 days' }],
  history: { allergyStatus: 'none_known', items: [] },
  probableDiagnoses: ['Test probable diagnosis'],
  finalDiagnoses: ['Test final diagnosis'],
  plan: { treatment: 'Test treatment', advice: null, followUpDate: null, links: [] },
});

describe('consultation steps (EMR-4)', () => {
  it('has ten steps in Dr. Remy order, from chief complaints to review and sign', () => {
    expect(CONSULTATION_STEPS.map((s) => s.step)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
    expect(CONSULTATION_STEPS.map((s) => s.key)).toEqual([
      'chief_complaints',
      'vital_signs',
      'physical_exams',
      'history',
      'probable_diagnosis',
      'lab_investigations',
      'radiology_exams',
      'final_diagnosis',
      'plan',
      'review_and_sign',
    ]);
  });

  it('marks steps 1, 4, 5, 8, 9 and 10 as needed to sign; vitals, exams and investigations are not', () => {
    const required = CONSULTATION_STEPS.filter((s) => s.requiredToSign).map((s) => s.step);
    expect(required).toEqual([1, 4, 5, 8, 9, 10]);
  });

  it('reports progress per step', () => {
    const progress = stepProgress({ ...complete(), vitals: { temperatureC: 37.1, systolicMmhg: null, diastolicMmhg: null, pulsePerMin: null, respiratoryRatePerMin: null, oxygenSaturationPct: null, weightKg: null, heightCm: null, notTakenReason: null } }, false);
    const done = Object.fromEntries(progress.map((p) => [p.key, p.complete]));
    expect(done).toMatchObject({ chief_complaints: true, vital_signs: true, physical_exams: false, history: true, review_and_sign: false });
  });
});

describe('signing rules', () => {
  it('lists every missing required section of an empty draft', () => {
    const problems = signingProblems(empty(), { licenceNumber: null });
    expect(problems.map((p) => p.step)).toEqual([1, 4, 5, 8, 9, 10]);
  });

  it('accepts a complete consultation with "none known" allergies and a licence number', () => {
    expect(signingProblems(complete(), { licenceNumber: 'TEST-MD-1' })).toEqual([]);
  });

  it('needs an active allergy when allergies are marked as recorded', () => {
    const form = { ...complete(), history: { allergyStatus: 'recorded' as const, items: [] } };
    expect(signingProblems(form, { licenceNumber: 'TEST-MD-1' }).map((p) => p.field)).toEqual(['allergyStatus']);
    const withAllergy = {
      ...form,
      history: { allergyStatus: 'recorded' as const, items: [{ itemId: 'a', type: 'allergy' as const, detail: 'Test allergen', status: 'active' as const, lastConfirmedAt: null }] },
    };
    expect(signingProblems(withAllergy, { licenceNumber: 'TEST-MD-1' })).toEqual([]);
  });

  it('refuses "none known" while an active allergy is on file', () => {
    const form = {
      ...complete(),
      history: { allergyStatus: 'none_known' as const, items: [{ itemId: 'a', type: 'allergy' as const, detail: 'Test allergen', status: 'active' as const, lastConfirmedAt: null }] },
    };
    expect(signingProblems(form, { licenceNumber: 'TEST-MD-1' }).map((p) => p.step)).toEqual([4]);
  });

  it('accepts a plan made only of a linked prescription', () => {
    const form = { ...complete(), plan: { treatment: null, advice: '  ', followUpDate: null, links: [{ kind: 'prescription' as const, refId: 'x' }] } };
    expect(signingProblems(form, { licenceNumber: 'TEST-MD-1' })).toEqual([]);
  });

  it('counts investigations still waiting for a result (EMR-6)', () => {
    const form = {
      ...complete(),
      investigations: [
        { investigationId: '1', type: 'lab' as const, name: 'Test A', requestedOn: '2026-12-28', result: null, resultOn: null, fileId: null, labOrderId: null },
        { investigationId: '2', type: 'radiology' as const, name: 'Test B', requestedOn: '2026-12-28', result: 'Normal (test)', resultOn: '2026-12-28', fileId: null, labOrderId: null },
      ],
    };
    expect(pendingInvestigations(form)).toBe(1);
  });
});

describe('seal (EMR-7)', () => {
  const snapshot = (): SignedSnapshot => ({ form: complete(), signedAt: '2026-12-28T10:00:00.000Z', signedBy: 'doctor', signedName: 'Test Doctor', signedLicenceNumber: 'TEST-MD-1' });

  it('canonical JSON does not depend on key order', () => {
    expect(canonicalJson({ b: 1, a: { d: [1, { y: 2, x: 1 }], c: null } })).toBe(canonicalJson({ a: { c: null, d: [1, { x: 1, y: 2 }] }, b: 1 }));
  });

  it('an untouched signed record is intact; any change is detected', () => {
    const s = snapshot();
    const seal = sealSnapshot(s);
    expect(snapshotIntegrity(s, seal.contentHash, seal.signature)).toBe('intact');
    const changed = { ...s, form: { ...s.form, finalDiagnoses: ['Something else'] } };
    expect(snapshotIntegrity(changed, seal.contentHash, seal.signature)).toBe('tampered');
    expect(snapshotIntegrity(s, seal.contentHash, '0'.repeat(64))).toBe('tampered');
  });

  it('notes from the earlier notes-only screen are reported as legacy', () => {
    expect(snapshotIntegrity({ legacyNotes: true, notes: 'x' }, null, null)).toBe('legacy');
    expect(snapshotIntegrity(null, null, null)).toBe('unsigned');
  });
});

describe('private sexual history', () => {
  const form = {
    history: {
      allergyStatus: null,
      items: [
        { itemId: '1', type: 'sexual' as const, detail: 'Test private entry', status: 'active' as const, lastConfirmedAt: null },
        { itemId: '2', type: 'medical' as const, detail: 'Test condition', status: 'active' as const, lastConfirmedAt: null },
      ],
    },
  };

  it('is left out unless the reader opens it, and the number hidden is shown', () => {
    const hidden = withoutSexualHistory(form, false);
    expect(hidden.history.items.map((i) => i.itemId)).toEqual(['2']);
    expect(hidden.history.sexualHistoryHidden).toBe(1);
    const shown = withoutSexualHistory(form, true);
    expect(shown.history.items).toHaveLength(2);
    expect(shown.history.sexualHistoryHidden).toBe(0);
  });
});
