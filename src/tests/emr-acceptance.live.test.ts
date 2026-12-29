import postgres from 'postgres';

// Phase 3 acceptance test of the physician demo report (EMR-1..7), plus TC-08/TC-09 of the clinician
// pilot guide, against a RUNNING stack. Skipped unless EMR_LIVE_API is set, so the normal unit run never
// needs a database. Run (local stack, see isanomed-infra/local/up.sh):
//   EMR_LIVE_API=http://localhost:3000/api/v1 EMR_LIVE_DB=postgres://cc:cc@localhost:55432/cc \
//     npx jest src/tests/emr-acceptance.live.test.ts --runInBand
// Uses the demo accounts (password IsanoDemo#2026). Two made-up visits are created for the demo patient
// with the demo doctor and removed afterwards (set EMR_LIVE_KEEP=1 to keep them).
//
// "Done when": a doctor opens a patient after Schedule, completes the steps in order and signs. At a
// second visit the first is visible, and signed text cannot be changed.

const API = process.env.EMR_LIVE_API ?? '';
const DB = process.env.EMR_LIVE_DB ?? 'postgres://cc:cc@localhost:55432/cc';
const PASSWORD = process.env.EMR_LIVE_PASSWORD ?? 'IsanoDemo#2026';
const live = API ? describe : describe.skip;

type Res = { status: number; body: any };
const call = async (method: string, path: string, token?: string, body?: unknown): Promise<Res> => {
  const res = await fetch(`${API}${path}`, {
    method,
    headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let parsed: any = text;
  try {
    parsed = JSON.parse(text);
  } catch {
    /* not JSON */
  }
  return { status: res.status, body: parsed };
};
const login = async (email: string) => {
  const r = await call('POST', '/auth/login', undefined, { email, password: PASSWORD });
  if (r.status !== 200) throw new Error(`login ${email}: ${r.status} ${JSON.stringify(r.body)}`);
  return r.body.data.accessToken as string;
};

live('EMR phase 3 acceptance (live stack)', () => {
  const sql = postgres(DB, { max: 1 });
  const tokens: Record<string, string> = {};
  const ids = { patient: '', otherPatient: '', doctorId: '', visit1: '', visit2: '', c1: '', c2: '' };
  const createdHistory: string[] = [];
  let madeUpPatient = '';

  beforeAll(async () => {
    for (const who of ['doctor', 'doctor2', 'patient', 'admin']) tokens[who] = await login(`${who}@demo.isanomed.org`);
    const [p] = await sql`SELECT user_id FROM users WHERE email = 'patient@demo.isanomed.org'`;
    const [o] = await sql`SELECT user_id FROM users WHERE user_type = 'patient' AND email <> 'patient@demo.isanomed.org' ORDER BY created_at LIMIT 1`;
    const [d] = await sql`SELECT d.doctor_id, d.facility_id FROM doctors d JOIN users u ON u.user_id = d.user_id WHERE u.email = 'doctor@demo.isanomed.org'`;
    ids.patient = p.user_id;
    // A fresh stack has only the demo patient: then a made-up second patient (no sign-in) is added and removed afterwards.
    if (o) ids.otherPatient = o.user_id;
    else {
      const [made] = await sql`INSERT INTO users (email, password_hash, user_type) VALUES (${`emr-live-other-${Date.now().toString(36)}@demo.isanomed.org`}, 'not-a-hash', 'patient') RETURNING user_id`;
      ids.otherPatient = made.user_id;
      madeUpPatient = made.user_id;
    }
    ids.doctorId = d.doctor_id;
    // Two made-up visits today, at odd seconds so they never collide with a real booking slot.
    const t = (n: number) => `0${n}:${String(Math.floor(Math.random() * 59)).padStart(2, '0')}:${String(1 + Math.floor(Math.random() * 58)).padStart(2, '0')}`;
    const [v1] = await sql`INSERT INTO appointments (patient_id, doctor_id, appointment_type, appointment_status, scheduled_date, scheduled_time, facility_id)
      VALUES (${ids.patient}, ${ids.doctorId}, 'consultation', 'in_progress', CURRENT_DATE - 1, ${t(4)}, ${d.facility_id}) RETURNING appointment_id`;
    const [v2] = await sql`INSERT INTO appointments (patient_id, doctor_id, appointment_type, appointment_status, scheduled_date, scheduled_time, facility_id)
      VALUES (${ids.patient}, ${ids.doctorId}, 'telemedicine', 'confirmed', CURRENT_DATE, ${t(5)}, ${d.facility_id}) RETURNING appointment_id`;
    ids.visit1 = v1.appointment_id;
    ids.visit2 = v2.appointment_id;
  });

  afterAll(async () => {
    if (!process.env.EMR_LIVE_KEEP) {
      const visits = [ids.visit1, ids.visit2].filter(Boolean);
      if (createdHistory.length) await sql`DELETE FROM history_items WHERE item_id IN ${sql(createdHistory)}`;
      if (visits.length) {
        await sql`DELETE FROM consultations WHERE appointment_id IN ${sql(visits)}`;
        await sql`DELETE FROM appointments WHERE appointment_id IN ${sql(visits)}`;
      }
    }
    if (madeUpPatient) await sql`DELETE FROM users WHERE user_id = ${madeUpPatient}`.catch(() => undefined);
    await sql.end();
  });

  it('EMR-1: the doctor finds the patient in their patient list', async () => {
    const r = await call('GET', '/emr/patients', tokens.doctor);
    expect(r.status).toBe(200);
    expect(r.body.data.some((p: any) => p.patientUserId === ids.patient)).toBe(true);
  });

  it('EMR-3: starting a consultation from the visit opens a draft with the 10 steps in order (only once per visit)', async () => {
    const r = await call('POST', '/emr/consultations', tokens.doctor, { appointmentId: ids.visit1 });
    expect(r.status).toBe(201);
    const c = r.body.data.consultation;
    ids.c1 = c.consultationId;
    expect(c.status).toBe('draft');
    expect(c.steps.map((s: any) => s.step)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
    expect(c.steps.map((s: any) => s.title)).toEqual([
      'Chief complaints', 'Vital signs', 'Physical exams', 'History', 'Probable diagnosis',
      'Lab investigations', 'Radiology exams', 'Final diagnosis', 'Plan', 'Review and sign',
    ]);
    const again = await call('POST', '/emr/consultations', tokens.doctor, { appointmentId: ids.visit1 });
    expect(again.status).toBe(200);
    expect(again.body.data.consultation.consultationId).toBe(ids.c1);
  });

  it('ACC-1/ACC-2/ACC-6 and TC-08: unrelated doctor, administrator and other patients are refused; the patient opens only their own file', async () => {
    expect((await call('GET', `/emr/patients/${ids.patient}/file`)).status).toBe(401);
    const [rel] = await sql`SELECT count(*)::int AS n FROM appointments a JOIN doctors d ON d.doctor_id = a.doctor_id JOIN users u ON u.user_id = d.user_id
      WHERE u.email = 'doctor2@demo.isanomed.org' AND a.patient_id = ${ids.patient}`;
    if (rel.n === 0) {
      expect((await call('GET', `/emr/patients/${ids.patient}/file`, tokens.doctor2)).status).toBe(403);
      expect((await call('GET', `/emr/consultations/${ids.c1}`, tokens.doctor2)).status).toBe(403);
    }
    expect((await call('GET', `/emr/patients/${ids.patient}/file`, tokens.admin)).status).toBe(403);
    expect((await call('GET', `/emr/consultations/${ids.c1}`, tokens.admin)).status).toBe(403);
    expect((await call('GET', `/emr/patients/${ids.otherPatient}/file`, tokens.patient)).status).toBe(403);
    const own = await call('GET', '/emr/me/file', tokens.patient);
    expect(own.status).toBe(200);
    expect(own.body.data.identification.patientUserId).toBe(ids.patient);
    // A draft is not shown to the patient, and the patient cannot write (ACC-6).
    expect((await call('GET', `/emr/consultations/${ids.c1}`, tokens.patient)).status).toBe(403);
    expect((await call('PATCH', `/emr/consultations/${ids.c1}`, tokens.patient, { chiefComplaints: [{ complaint: 'x' }] })).status).toBe(403);
  });

  it('EMR-4/EMR-6: steps are saved one by one as autosaved drafts, guarded by version', async () => {
    let version = 1;
    const save = async (patch: Record<string, unknown>) => {
      const r = await call('PATCH', `/emr/consultations/${ids.c1}`, tokens.doctor, { version, ...patch });
      expect(r.status).toBe(200);
      expect(r.body.data.version).toBe(version + 1);
      version = r.body.data.version;
    };
    await save({ currentStep: 1, chiefComplaints: [{ complaint: 'Test headache (made up)', duration: '3 days' }] });
    // A second tab with the old version is refused instead of overwriting.
    const stale = await call('PATCH', `/emr/consultations/${ids.c1}`, tokens.doctor, { version: 1, chiefComplaints: [] });
    expect(stale.status).toBe(409);
    await save({ currentStep: 2, vitals: { temperatureC: 37.2, systolicMmhg: 118, diastolicMmhg: 76, pulsePerMin: 72, respiratoryRatePerMin: 16, oxygenSaturationPct: 98, weightKg: 64.5, heightCm: 170 } });
    await save({ currentStep: 3, examFindings: [{ system: 'general', finding: 'Test: alert, comfortable' }] });
    // Step 4: history, allergies needed; sexual history is private.
    const allergy = await call('POST', `/emr/consultations/${ids.c1}/history`, tokens.doctor, { type: 'allergy', detail: 'Test allergen (made up)' });
    expect(allergy.status).toBe(201);
    const sexual = await call('POST', `/emr/consultations/${ids.c1}/history`, tokens.doctor, { type: 'sexual', detail: 'Test private history (made up)' });
    expect(sexual.status).toBe(201);
    const medical = await call('POST', `/emr/consultations/${ids.c1}/history`, tokens.doctor, { type: 'medical', detail: 'Test condition (made up)' });
    createdHistory.push(allergy.body.data.itemId, sexual.body.data.itemId, medical.body.data.itemId);
    let c = (await call('GET', `/emr/consultations/${ids.c1}`, tokens.doctor)).body.data;
    version = c.version;
    expect(c.form.history.allergyStatus).toBe('recorded');
    expect(c.form.history.items.some((i: any) => i.type === 'sexual')).toBe(false);
    expect(c.form.history.sexualHistoryHidden).toBeGreaterThanOrEqual(1);
    const opened = (await call('GET', `/emr/consultations/${ids.c1}?includeSexualHistory=true`, tokens.doctor)).body.data;
    expect(opened.form.history.items.some((i: any) => i.type === 'sexual')).toBe(true);
    await save({ currentStep: 5, probableDiagnoses: ['Test probable diagnosis (made up)'] });
    // Steps 6-7: an investigation waiting for its result keeps the consultation open.
    const inv = await call('POST', `/emr/consultations/${ids.c1}/investigations`, tokens.doctor, { type: 'lab', name: 'Test blood count (made up)' });
    expect(inv.status).toBe(201);
    const awaiting = await call('POST', `/emr/consultations/${ids.c1}/awaiting-results`, tokens.doctor, { awaiting: true });
    expect(awaiting.body.data.status).toBe('awaiting_results');
    c = (await call('GET', `/emr/consultations/${ids.c1}`, tokens.doctor)).body.data;
    expect(c.pendingInvestigations).toBe(1);
    const file = (await call('GET', `/emr/patients/${ids.patient}/file`, tokens.doctor)).body.data;
    expect(file.consultations.find((x: any) => x.consultationId === ids.c1).status).toBe('awaiting_results');
    const result = await call('PATCH', `/emr/consultations/${ids.c1}/investigations/${inv.body.data.investigationId}`, tokens.doctor, { result: 'Test result within range (made up)', resultOn: new Date().toISOString().slice(0, 10) });
    expect(result.status).toBe(200);
    await call('POST', `/emr/consultations/${ids.c1}/awaiting-results`, tokens.doctor, { awaiting: false });
    await call('POST', `/emr/consultations/${ids.c1}/investigations`, tokens.doctor, { type: 'radiology', name: 'Test chest X-ray (made up)', result: 'Test report (made up)' });
    c = (await call('GET', `/emr/consultations/${ids.c1}`, tokens.doctor)).body.data;
    version = c.version;
    // Not ready yet: final diagnosis and plan are missing.
    expect(c.signingProblems.map((p: any) => p.step)).toEqual([8, 9]);
    const early = await call('POST', `/emr/consultations/${ids.c1}/sign`, tokens.doctor, { password: PASSWORD });
    expect(early.status).toBe(400);
    await save({ currentStep: 8, finalDiagnoses: ['Test final diagnosis (made up)'] });
    await save({ currentStep: 9, plan: { treatment: 'Test treatment (made up)', advice: 'Test advice (made up)', followUpDate: '2027-01-15' } });
  });

  it('EMR-7: signing needs the password, records name, licence number and time, and locks the record', async () => {
    const wrong = await call('POST', `/emr/consultations/${ids.c1}/sign`, tokens.doctor, { password: 'not-the-password' });
    expect(wrong.status).toBe(401);
    const signed = await call('POST', `/emr/consultations/${ids.c1}/sign`, tokens.doctor, { password: PASSWORD });
    expect(signed.status).toBe(200);
    const c = signed.body.data;
    expect(c.status).toBe('signed');
    expect(c.signature.licenceNumber).toBeTruthy();
    expect(c.signature.name).toBeTruthy();
    expect(c.signature.signedAt).toBeTruthy();
    expect(c.signature.integrity).toBe('intact');
    // Signed text cannot be changed through the API...
    expect((await call('PATCH', `/emr/consultations/${ids.c1}`, tokens.doctor, { finalDiagnoses: ['Changed'] })).status).toBe(409);
    expect((await call('POST', `/emr/consultations/${ids.c1}/investigations`, tokens.doctor, { type: 'lab', name: 'Late test' })).status).toBe(409);
    expect((await call('PATCH', `/consultation/consultations/${ids.c1}`, tokens.doctor, { finalNotes: 'Changed' })).status).toBe(409);
    // ...nor directly in the database.
    await expect(sql`UPDATE consultations SET plan_treatment = 'Changed in the database' WHERE consultation_id = ${ids.c1}`).rejects.toThrow(/signed/);
    await expect(sql`DELETE FROM consultation_diagnoses WHERE consultation_id = ${ids.c1}`).rejects.toThrow(/signed/);
    // A correction is a dated addition; the original stays visible.
    const add = await call('POST', `/emr/consultations/${ids.c1}/additions`, tokens.doctor, { text: 'Test addition: result reviewed (made up)' });
    expect(add.status).toBe(201);
    expect(add.body.data.addedAt).toBeTruthy();
    const again = (await call('GET', `/emr/consultations/${ids.c1}`, tokens.doctor)).body.data;
    expect(again.form.finalDiagnoses).toEqual(['Test final diagnosis (made up)']);
    expect(again.additions).toHaveLength(1);
    expect(again.signature.integrity).toBe('intact');
  });

  it('TC-09/ACC-6: the patient reads the signed consultation (private history hidden unless opened) and cannot change it', async () => {
    const r = await call('GET', `/emr/consultations/${ids.c1}`, tokens.patient);
    expect(r.status).toBe(200);
    expect(r.body.data.form.finalDiagnoses).toEqual(['Test final diagnosis (made up)']);
    expect(r.body.data.form.history.items.some((i: any) => i.type === 'sexual')).toBe(false);
    expect((await call('POST', `/emr/consultations/${ids.c1}/additions`, tokens.patient, { text: 'x' })).status).toBe(403);
  });

  it('EMR-2/EMR-5: at a second visit the first is visible and history is carried forward to confirm', async () => {
    const r = await call('POST', '/emr/consultations', tokens.doctor, { appointmentId: ids.visit2 });
    expect(r.status).toBe(201);
    const c2 = r.body.data.consultation;
    ids.c2 = c2.consultationId;
    const first = c2.previousConsultations.find((p: any) => p.consultationId === ids.c1);
    expect(first).toBeTruthy();
    expect(first.finalDiagnoses).toEqual(['Test final diagnosis (made up)']);
    expect(c2.carriedForward.previousAllergyStatus.allergyStatus).toBe('recorded');
    const carried = c2.form.history.items.find((i: any) => i.itemId === createdHistory[0]);
    expect(carried).toMatchObject({ type: 'allergy', detail: 'Test allergen (made up)', confirmedInThisConsultation: false });
    const confirm = await call('POST', `/emr/consultations/${ids.c2}/history/confirm-all`, tokens.doctor, {});
    expect(confirm.status).toBe(200);
    expect(confirm.body.data.confirmed).toBeGreaterThanOrEqual(2);
    const after = (await call('GET', `/emr/consultations/${ids.c2}`, tokens.doctor)).body.data;
    expect(after.form.history.items.find((i: any) => i.itemId === createdHistory[0]).confirmedInThisConsultation).toBe(true);
    expect(after.form.history.allergyStatus).toBe('recorded');
    // The first visit's signed record is unchanged by the second visit's confirmations.
    const firstAgain = (await call('GET', `/emr/consultations/${ids.c1}`, tokens.doctor)).body.data;
    expect(firstAgain.signature.integrity).toBe('intact');
    // One patient file, newest first, with both consultations.
    const file = (await call('GET', `/emr/patients/${ids.patient}/file`, tokens.doctor)).body.data;
    const order = file.consultations.map((x: any) => x.consultationId);
    expect(order.indexOf(ids.c2)).toBeLessThan(order.indexOf(ids.c1));
    const times = file.timeline.map((t: any) => t.at ?? '');
    expect([...times].sort().reverse()).toEqual(times);
    // The patient's own file lists the signed visit with its content and the draft without it.
    const mine = (await call('GET', '/emr/me/file', tokens.patient)).body.data;
    const v1 = mine.consultations.find((x: any) => x.consultationId === ids.c1);
    const v2 = mine.consultations.find((x: any) => x.consultationId === ids.c2);
    expect(v1.readable).toBe(true);
    expect(v2.readable).toBe(false);
    expect(v2.finalDiagnoses).toBeNull();
  });
});
