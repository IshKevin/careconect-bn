import fs from 'fs';
import os from 'os';
import path from 'path';
import postgres from 'postgres';

// P0 end-to-end (29 Dec 2026): an allergy the doctor records in the consultation (EMR step 4) protects the
// patient everywhere, through the one source of truth (src/services/emr/current-history.ts):
//   doctor records an ibuprofen allergy in a (draft) consultation
//   -> prescribing ibuprofen gives the serious allergy conflict -> signing needs an override reason
//   -> the pharmacist's dispense check finds it -> the patient's emergency card shows it
//   -> the protocol engine excludes an ibuprofen-based protocol.
// Runs against a RUNNING stack and is skipped unless EMR_LIVE_API is set. The engine step runs in this
// process, so DATABASE_URL must point at the same database:
//   EMR_LIVE_API=http://localhost:3000/api/v1 EMR_LIVE_DB=postgres://cc:cc@localhost:55432/cc \
//   DATABASE_URL=postgres://cc:cc@localhost:55432/cc DATABASE_SSL=disable npx jest src/tests/allergy-safety.live.test.ts --runInBand
// A made-up visit, its consultation and the allergy are removed afterwards (the allergy is first marked
// entered in error by the doctor, the way a wrong entry is corrected). The signed prescription and the
// pharmacy order stay (signed prescriptions cannot be deleted); they are labelled "allergy e2e".

const API = process.env.EMR_LIVE_API ?? '';
const DB = process.env.EMR_LIVE_DB ?? 'postgres://cc:cc@localhost:55432/cc';
const PASSWORD = process.env.EMR_LIVE_PASSWORD ?? 'IsanoDemo#2026';
const live = API ? describe : describe.skip;
const IBU = 'ibuprofen-400mg-tab';
const RUN = Date.now().toString(36);

type Res = { status: number; body: any };
const call = async (method: string, p: string, token?: string, body?: unknown): Promise<Res> => {
  const res = await fetch(`${API}${p}`, {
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

live('allergy recorded by the doctor protects the patient everywhere (live stack)', () => {
  const sql = postgres(DB, { max: 1 });
  const tokens: Record<string, string> = {};
  const ids = { patient: '', visit: '', consultation: '', item: '', rx: '', pharmacy: '', order: '', product: '' };
  let cardBefore: string[] = [];

  beforeAll(async () => {
    for (const who of ['doctor', 'patient', 'pharmacist']) tokens[who] = await login(`${who}@demo.isanomed.org`);
    const [p] = await sql`SELECT user_id FROM users WHERE email = 'patient@demo.isanomed.org'`;
    const [d] = await sql`SELECT d.doctor_id, d.facility_id FROM doctors d JOIN users u ON u.user_id = d.user_id WHERE u.email = 'doctor@demo.isanomed.org'`;
    ids.patient = p.user_id;
    const t = `06:${String(Math.floor(Math.random() * 59)).padStart(2, '0')}:${String(1 + Math.floor(Math.random() * 58)).padStart(2, '0')}`;
    const [v] = await sql`INSERT INTO appointments (patient_id, doctor_id, appointment_type, appointment_status, scheduled_date, scheduled_time, facility_id)
      VALUES (${ids.patient}, ${d.doctor_id}, 'consultation', 'in_progress', CURRENT_DATE, ${t}, ${d.facility_id}) RETURNING appointment_id`;
    ids.visit = v.appointment_id;
    const card = await call('GET', '/patient/emergency-card', tokens.patient);
    cardBefore = card.body?.data?.choices?.items ?? [];
  }, 60_000);

  afterAll(async () => {
    if (ids.consultation && ids.item) await call('PATCH', `/emr/consultations/${ids.consultation}/history/${ids.item}`, tokens.doctor, { action: 'entered_in_error' });
    await call('PUT', '/patient/emergency-card', tokens.patient, { items: cardBefore });
    if (ids.item) await sql`DELETE FROM history_items WHERE item_id = ${ids.item}`;
    if (ids.visit) {
      await sql`DELETE FROM consultation_links WHERE consultation_id IN (SELECT consultation_id FROM consultations WHERE appointment_id = ${ids.visit} AND status <> 'signed')`;
      await sql`DELETE FROM consultations WHERE appointment_id = ${ids.visit} AND status <> 'signed'`;
      await sql`DELETE FROM appointments WHERE appointment_id = ${ids.visit}`.catch(() => undefined);
    }
    await sql.end();
  }, 60_000);

  it('the doctor records an ibuprofen allergy in a draft consultation (patients cannot write it)', async () => {
    const refused = await call('POST', '/patient/allergies', tokens.patient, { allergenType: 'drug', allergenName: 'Ibuprofen' });
    expect(refused.status).toBe(403);
    const started = await call('POST', '/emr/consultations', tokens.doctor, { appointmentId: ids.visit });
    expect(started.status).toBe(201);
    ids.consultation = started.body.data.consultation.consultationId;
    const added = await call('POST', `/emr/consultations/${ids.consultation}/history`, tokens.doctor, { type: 'allergy', detail: `Ibuprofen - hives (allergy e2e ${RUN})` });
    expect(added.status).toBe(201);
    ids.item = added.body.data.itemId;
    const [c] = await sql`SELECT status FROM consultations WHERE consultation_id = ${ids.consultation}`;
    expect(c.status).toBe('draft');
  });

  it('prescribing ibuprofen gives the serious allergy conflict', async () => {
    const rx = await call('POST', `/emr/consultations/${ids.consultation}/prescriptions`, tokens.doctor, {
      items: [{ medicineCode: IBU, dose: '1 tablet', frequency: 'three times a day', durationDays: 3, quantity: '9 tablets' }],
      notes: `allergy e2e ${RUN}`,
    });
    expect(rx.status).toBe(201);
    ids.rx = rx.body.data.prescriptionId;
    const sc = await call('GET', `/clinical/prescriptions/${ids.rx}/safety-check`, tokens.doctor);
    expect(sc.status).toBe(200);
    expect(sc.body.data.overrideRequired).toBe(true);
    expect(sc.body.data.findings.some((f: any) => f.severity === 'serious' && String(f.check).startsWith('allergy') && String(f.allergen).includes(RUN))).toBe(true);
  });

  it('signing needs an override reason', async () => {
    const refused = await call('POST', `/clinical/prescriptions/${ids.rx}/sign`, tokens.doctor, { password: PASSWORD });
    expect(refused.status).toBe(409);
    expect(JSON.stringify(refused.body)).toContain('MEDICATION_SAFETY_OVERRIDE_REQUIRED');
    const ok = await call('POST', `/clinical/prescriptions/${ids.rx}/sign`, tokens.doctor, { password: PASSWORD, safetyOverrideReason: `Test only: allergy e2e ${RUN}` });
    expect(ok.status).toBe(200);
    const [stored] = await sql`SELECT highest_severity, override_reason FROM medication_safety_checks WHERE prescription_id = ${ids.rx} AND context = 'prescribe' ORDER BY created_at DESC LIMIT 1`;
    expect(stored.highest_severity).toBe('serious');
    expect(stored.override_reason).toContain(RUN);
  });

  it("the pharmacist's dispense check finds it and refuses to dispense without a reason", async () => {
    const [m] = await sql`SELECT fm.facility_id FROM facility_memberships fm JOIN users u ON u.user_id = fm.user_id WHERE u.email = 'pharmacist@demo.isanomed.org' LIMIT 1`;
    ids.pharmacy = m.facility_id;
    const [product] = await sql`SELECT product_id FROM pharmacy_products WHERE facility_id = ${ids.pharmacy} AND medicine_code = ${IBU} AND status = 'active' LIMIT 1`;
    ids.product = product.product_id;
    const stock = await call('POST', `/pharmacy/${ids.pharmacy}/stock/movements`, tokens.pharmacist, { productId: ids.product, kind: 'receive', quantity: 9, batchNumber: `E2E${RUN}`.slice(0, 20), expiryDate: '2028-12-31' });
    expect(stock.status).toBe(201);
    const sent = await call('POST', '/pharmacy/orders', tokens.patient, { prescriptionId: ids.rx, facilityId: ids.pharmacy, fulfilment: 'collection' });
    expect(sent.status).toBe(201);
    ids.order = sent.body.data.orderId;
    for (const [p, body] of [['verify', undefined], ['availability', { items: [{ itemIndex: 0, status: 'available' }] }], ['accept', undefined]] as const) {
      expect((await call('POST', `/pharmacy/${ids.pharmacy}/orders/${ids.order}/${p}`, tokens.pharmacist, body)).status).toBe(200);
    }
    const sc = await call('GET', `/pharmacy/${ids.pharmacy}/orders/${ids.order}/safety-check`, tokens.pharmacist);
    expect(sc.status).toBe(200);
    expect(sc.body.data.overrideRequired).toBe(true);
    expect(sc.body.data.findings.some((f: any) => String(f.allergen).includes(RUN))).toBe(true);
    const refused = await call('POST', `/pharmacy/${ids.pharmacy}/orders/${ids.order}/dispense`, tokens.pharmacist, { lines: [{ itemIndex: 0, productId: ids.product, quantity: 9 }] });
    expect(refused.status).toBe(409);
  });

  it("the patient's emergency card shows it", async () => {
    const set = await call('PUT', '/patient/emergency-card', tokens.patient, { items: ['allergies'] });
    expect(set.status).toBe(200);
    expect(set.body.data.card.allergies.some((a: any) => String(a.name).includes(RUN))).toBe(true);
  });

  it('the protocol engine excludes an ibuprofen-based protocol (test-only protocol in a copy of the content)', async () => {
    // Loaded here so the database module connects to DATABASE_URL (the live database) only for this step.
    const { config } = await import('../config/env');
    const engine = await import('../services/engine.service');
    const safety = await import('../services/medication-safety.service');
    const realDir = config.clinicalContent.dir;
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-e2e-'));
    try {
      const src = path.resolve(process.cwd(), realDir);
      for (const d of ['clinical-content', 'rules']) fs.cpSync(path.join(src, d), path.join(tmp, d), { recursive: true });
      const [, id, version] = /^([a-z0-9-]+)@(.+)$/.exec(config.clinicalContent.treatmentProtocols)!;
      const file = path.join(tmp, 'clinical-content', id, `${version}.json`);
      const doc = JSON.parse(fs.readFileSync(file, 'utf8'));
      const base = doc.protocols.find((p: { id: string }) => p.id === 'mild-pain-adult');
      doc.protocols.unshift({ ...base, id: 'test-ibuprofen-pain', items: [{ ...base.items[0], medicineCode: IBU }] });
      fs.writeFileSync(file, JSON.stringify(doc));
      (config.clinicalContent as { dir: string }).dir = tmp;
      engine.clearEngineContentCache();
      safety.clearMedicationRuleCache();
      const proposal = await engine.proposeTreatment(ids.patient, { texts: ['I have a headache'], answers: {}, redFlag: false });
      expect(proposal).not.toBeNull();
      const considered = proposal!.considered.find((c: { id: string }) => c.id === 'test-ibuprofen-pain');
      expect(considered?.excludedBy).toContain(`medicine-safety:${IBU}`);
      expect(proposal!.items.some((i: { medicineCode: string }) => i.medicineCode === IBU)).toBe(false);
    } finally {
      (config.clinicalContent as { dir: string }).dir = realDir;
      engine.clearEngineContentCache();
      safety.clearMedicationRuleCache();
      fs.rmSync(tmp, { recursive: true, force: true });
      await (await import('../config/database')).closeConnection().catch(() => undefined);
    }
  }, 60_000);

  it('once the doctor marks it entered in error it no longer blocks', async () => {
    const r = await call('PATCH', `/emr/consultations/${ids.consultation}/history/${ids.item}`, tokens.doctor, { action: 'entered_in_error' });
    expect(r.status).toBe(200);
    const sc = await call('GET', `/pharmacy/${ids.pharmacy}/orders/${ids.order}/safety-check`, tokens.pharmacist);
    expect(sc.body.data.findings.some((f: any) => String(f.allergen ?? '').includes(RUN))).toBe(false);
  });
});
