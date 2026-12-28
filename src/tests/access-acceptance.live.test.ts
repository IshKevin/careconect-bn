import postgres from 'postgres';

// Phase 1 (ACC-1..6, DOC-1..4) and phase 2 (REG-1..3) acceptance tests of the physician demo report, plus
// guardian delegation (PD10) and consent withdrawal (PF16), against a RUNNING stack. Skipped unless
// ACCESS_LIVE_API is set, so the normal unit run never needs a database. Run (local stack, see
// isanomed-infra/local/up.sh, after `npm run db:seed:demo`):
//   ACCESS_LIVE_API=http://localhost:3000/api/v1 ACCESS_LIVE_DB=postgres://cc:cc@localhost:55432/cc \
//     npx jest src/tests/access-acceptance.live.test.ts --runInBand
// Uses the demo accounts (password IsanoDemo#2026). Made-up patients registered here (emails
// acc-live-*@demo.isanomed.org, which never receive mail) are deleted afterwards (ACCESS_LIVE_KEEP=1 keeps them).
// /auth/register allows 20 calls per 15 minutes per address; one run uses 9.
//
// "Done when" (phase 1): an unapproved doctor, an administrator and an unrelated doctor are each refused a
// patient's clinical file through the API. A patient can open only their own file. An expired licence removes
// the doctor from the list.
// "Done when" (phase 2): a patient registers with identification only. None of the four removed fields is
// accepted by the API. A second account with the same ID is refused.

const API = process.env.ACCESS_LIVE_API ?? '';
const DB = process.env.ACCESS_LIVE_DB ?? 'postgres://cc:cc@localhost:55432/cc';
const PASSWORD = process.env.ACCESS_LIVE_PASSWORD ?? 'IsanoDemo#2026';
const PRIVACY_VERSION = '2026-12';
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

const ACCOUNTS = ['doctor', 'doctor2', 'doctor-pending', 'doctor-expired', 'admin', 'patient', 'nurse', 'pharmacist', 'lab', 'reception', 'facility-admin'];
const run = `${Date.now() % 100000000}`.padStart(8, '0');
// Made-up national ID numbers (16 digits) that no real person holds: the 9 prefix is not used for real IDs.
const madeUpId = (n: number) => `9${run}${String(n).padStart(7, '0')}`;
const madeUpPhone = (n: number) => `+25079${String((Number(run) + n) % 10000000).padStart(7, '0')}`;

const registration = (n: number, extra: Record<string, unknown> = {}) => ({
  email: `acc-live-${run}-${n}@demo.isanomed.org`,
  phoneNumber: madeUpPhone(n),
  password: 'IsanoDemo#2026-live',
  userType: 'patient',
  firstName: 'Made-up',
  lastName: `Patient ${n}`,
  dateOfBirth: '1990-02-03',
  sex: 'female',
  idType: 'national_id',
  idNumber: madeUpId(n),
  dataUseConsent: { accepted: true, version: PRIVACY_VERSION },
  ...extra,
});

live('Physician demo phases 1 and 2: access, licences, registration (live stack)', () => {
  const sql = postgres(DB, { max: 1 });
  const tokens: Record<string, string> = {};
  const ids = { patient: '', otherPatient: '', expiredDoctorId: '', pendingDoctorId: '' };
  const createdUsers: string[] = [];

  beforeAll(async () => {
    for (const who of ACCOUNTS) tokens[who] = await login(`${who}@demo.isanomed.org`);
    const [p] = await sql`SELECT user_id FROM users WHERE email = 'patient@demo.isanomed.org'`;
    const [e] = await sql`SELECT d.doctor_id FROM doctors d JOIN users u ON u.user_id = d.user_id WHERE u.email = 'doctor-expired@demo.isanomed.org'`;
    const [n] = await sql`SELECT d.doctor_id FROM doctors d JOIN users u ON u.user_id = d.user_id WHERE u.email = 'doctor-pending@demo.isanomed.org'`;
    ids.patient = p.user_id;
    // Another made-up patient, so the test does not depend on what else is in the database.
    const other = await call('POST', '/auth/register', undefined, registration(90));
    if (other.status !== 201) throw new Error(`register other patient: ${other.status} ${JSON.stringify(other.body)}`);
    ids.otherPatient = other.body.data.userId;
    createdUsers.push(ids.otherPatient);
    ids.expiredDoctorId = e.doctor_id;
    ids.pendingDoctorId = n.doctor_id;
  }, 60_000);

  afterAll(async () => {
    if (!process.env.ACCESS_LIVE_KEEP && createdUsers.length) {
      await sql`DELETE FROM patient_guardians WHERE patient_user_id IN ${sql(createdUsers)} OR guardian_user_id IN ${sql(createdUsers)}`;
      await sql`DELETE FROM patient_consents WHERE patient_user_id IN ${sql(createdUsers)}`;
      await sql`DELETE FROM patients WHERE user_id IN ${sql(createdUsers)}`;
      await sql`DELETE FROM users WHERE user_id IN ${sql(createdUsers)}`;
    }
    await sql.end();
  });

  const clinicalPaths = () => [`/emr/patients/${ids.patient}/file`, `/patient/doctor/${ids.patient}/medical-history`, `/patient/doctor/${ids.patient}/allergies`];

  describe('phase 1: access and licences', () => {
    it('the treating doctor opens the file (control)', async () => {
      for (const path of clinicalPaths()) expect([path, (await call('GET', path, tokens.doctor)).status]).toEqual([path, 200]);
    });

    it.each([
      ['an unapproved doctor (licence pending)', 'doctor-pending'],
      ['a doctor whose licence expired (30 June)', 'doctor-expired'],
      ['an administrator', 'admin'],
      ['an unrelated doctor', 'doctor2'],
    ])('%s is refused the clinical file', async (_label, who) => {
      for (const path of clinicalPaths()) expect([path, (await call('GET', path, tokens[who])).status]).toEqual([path, 403]);
      const perms = await call('GET', `/access/patients/${ids.patient}/permissions`, tokens[who]);
      if (perms.status === 200) expect(perms.body.data.allowed).not.toContain('clinical.view');
    });

    it('the admin clinical routes are closed, the access matrix shows no clinical action for admins', async () => {
      for (const part of ['medical-summary', 'medical-history', 'allergies', 'medications']) {
        expect((await call('GET', `/patient/admin/${ids.patient}/${part}`, tokens.admin)).status).toBe(403);
      }
      const matrix = await call('GET', '/access/matrix', tokens.admin);
      expect(matrix.status).toBe(200);
      const perms = await call('GET', `/access/patients/${ids.patient}/permissions`, tokens.admin);
      expect(perms.body.data.relations).toEqual(['platform_admin']);
      expect(perms.body.data.allowed.filter((a: string) => a.startsWith('clinical.'))).toEqual([]);
    });

    it('refusals are written to the access log (ACC-3)', async () => {
      await call('GET', `/emr/patients/${ids.patient}/file`, tokens.doctor2);
      const [doctor2] = await sql`SELECT user_id FROM users WHERE email = 'doctor2@demo.isanomed.org'`;
      const [row] = await sql`SELECT count(*)::int AS n FROM access_log WHERE user_id = ${doctor2.user_id}
        AND patient_user_id = ${ids.patient} AND outcome = 'denied' AND timestamp > now() - interval '5 minutes'`;
      expect(row.n).toBeGreaterThan(0);
      const log = await call('GET', `/access/admin/access-log?patientUserId=${ids.patient}&outcome=denied&limit=5`, tokens.admin);
      expect(log.status).toBe(200);
    });

    it('a patient opens only their own file', async () => {
      expect((await call('GET', '/emr/me/file', tokens.patient)).status).toBe(200);
      expect((await call('GET', `/emr/patients/${ids.patient}/file`, tokens.patient)).status).toBe(200);
      expect(ids.otherPatient).not.toBe('');
      expect((await call('GET', `/emr/patients/${ids.otherPatient}/file`, tokens.patient)).status).toBe(403);
      expect((await call('GET', `/access/patients/${ids.otherPatient}/identity`, tokens.patient)).status).toBe(403);
      expect((await call('GET', `/patient/doctor/${ids.otherPatient}/medical-history`, tokens.patient)).status).toBe(403);
    });

    it('hospital roles: nurse reads; pharmacist, lab, reception and facility admin never see the clinical file', async () => {
      expect((await call('GET', `/emr/patients/${ids.patient}/file`, tokens.nurse)).status).toBe(200);
      for (const who of ['pharmacist', 'lab', 'reception', 'facility-admin']) {
        expect([who, (await call('GET', `/emr/patients/${ids.patient}/file`, tokens[who])).status]).toEqual([who, 403]);
        const perms = await call('GET', `/access/patients/${ids.patient}/permissions`, tokens[who]);
        expect(perms.status).toBe(200);
        expect(perms.body.data.allowed).not.toContain('clinical.view');
      }
      // Reception at the clinic where the patient is booked: name and phone only.
      const reception = await call('GET', `/access/patients/${ids.patient}/permissions`, tokens.reception);
      expect(reception.body.data.identityFields).toEqual(['name', 'phone']);
      const identity = await call('GET', `/access/patients/${ids.patient}/identity`, tokens.reception);
      expect(Object.keys(identity.body.data).sort()).toEqual(['name', 'patientUserId', 'phone', 'visibleFields']);
    });

    it('lab staff see name, age and sex only while their laboratory holds an order for the patient', async () => {
      const lab = () => call('GET', `/access/patients/${ids.patient}/permissions`, tokens.lab);
      const [labStaff] = await sql`SELECT m.facility_id FROM facility_memberships m JOIN users u ON u.user_id = m.user_id
        WHERE u.email = 'lab@demo.isanomed.org' AND m.role = 'lab_technician' LIMIT 1`;
      const [doctor] = await sql`SELECT user_id FROM users WHERE email = 'doctor@demo.isanomed.org'`;
      await sql`DELETE FROM lab_orders WHERE patient_user_id = ${ids.patient} AND clinical_note = 'acc-live made-up order'`;
      const before = await lab();
      const hadOrder = before.body.data.relations.includes('lab');
      const [order] = await sql`INSERT INTO lab_orders (facility_id, patient_user_id, ordered_by, priority, clinical_note, status)
        VALUES (${labStaff.facility_id}, ${ids.patient}, ${doctor.user_id}, 'routine', 'acc-live made-up order', 'sent') RETURNING order_id`;
      try {
        const during = await lab();
        expect(during.body.data.relations).toEqual(['lab']);
        expect(during.body.data.identityFields).toEqual(['name', 'age', 'sex']);
        expect(during.body.data.allowed).toEqual(expect.arrayContaining(['identity.view', 'lab_order.view', 'lab_result.write']));
        if (!hadOrder) expect(before.body.data.identityFields).toEqual([]);
        // The pharmacist has no order for this patient: no relation, nothing visible.
        const pharmacist = await call('GET', `/access/patients/${ids.patient}/permissions`, tokens.pharmacist);
        if (!pharmacist.body.data.relations.length) {
          expect(pharmacist.body.data.identityFields).toEqual([]);
          expect((await call('GET', `/access/patients/${ids.patient}/identity`, tokens.pharmacist)).status).toBe(403);
        }
      } finally {
        await sql`DELETE FROM lab_orders WHERE order_id = ${order.order_id}`;
      }
    });

    it('an expired or unapproved licence removes the doctor from the list and the profile (DOC-1..4)', async () => {
      const list = await call('GET', '/doctors/public/search?limit=100');
      expect(list.status).toBe(200);
      const listed = (list.body.data as any[]).map((d) => d.doctorId);
      expect(listed).not.toContain(ids.expiredDoctorId);
      expect(listed).not.toContain(ids.pendingDoctorId);
      for (const d of list.body.data as any[]) {
        expect(d.licence.status).toBe('licensed');
        expect(d.licence.validTo <= `${new Date().getUTCFullYear() + 1}-06-30`).toBe(true);
      }
      expect((await call('GET', `/doctors/public/${ids.expiredDoctorId}/profile`)).status).toBe(404);
      expect((await call('GET', `/doctors/public/${ids.pendingDoctorId}/profile`)).status).toBe(404);
    });
  });

  describe('phase 2: registration', () => {
    let registeredId = '';

    it('a patient registers with identification only (REG-1)', async () => {
      const r = await call('POST', '/auth/register', undefined, registration(1));
      expect(r.status).toBe(201);
      registeredId = r.body.data.userId;
      createdUsers.push(registeredId);
      const [patient] = await sql`SELECT id_type, id_number_last4, id_number_digest FROM patients WHERE user_id = ${registeredId}`;
      expect(patient.id_type).toBe('national_id');
      expect(patient.id_number_last4).toBe(madeUpId(1).slice(-4));
      expect(patient.id_number_digest).not.toContain(madeUpId(1)); // stored as a digest, never in clear
      const [consent] = await sql`SELECT status, policy_version FROM patient_consents WHERE patient_user_id = ${registeredId} AND purpose = 'privacy_notice'`;
      expect(consent).toMatchObject({ status: 'granted', policy_version: PRIVACY_VERSION });
      for (const table of ['patient_medical_history', 'patient_allergies', 'patient_medications']) {
        const [row] = await sql`SELECT count(*)::int AS n FROM ${sql(table)} WHERE patient_id IN (SELECT patient_id FROM patients WHERE user_id = ${registeredId})`;
        expect([table, row.n]).toEqual([table, 0]);
      }
    });

    it.each([
      ['medicalHistory', 'Asthma since childhood'],
      ['allergies', ['Penicillin']],
      ['medications', ['Salbutamol']],
      ['sponsor', { name: 'A relative', phoneNumber: '+250788000000' }],
    ])('the removed field %s is refused by the API', async (field, value) => {
      const r = await call('POST', '/auth/register', undefined, registration(10, { [field]: value }));
      expect(r.status).toBe(400);
      expect(JSON.stringify(r.body)).toContain(field);
    });

    it('a second account with the same identity document is refused', async () => {
      const r = await call('POST', '/auth/register', undefined, registration(2, { idNumber: madeUpId(1) }));
      expect(r.status).toBe(409);
    });

    it('under 16 cannot register alone, and sponsor accounts cannot be made', async () => {
      const minor = await call('POST', '/auth/register', undefined, registration(3, { dateOfBirth: `${new Date().getUTCFullYear() - 10}-01-01` }));
      expect(minor.status).toBe(400);
      const sponsor = await call('POST', '/auth/register', undefined, registration(4, { userType: 'sponsor' }));
      expect(sponsor.status).toBe(400);
    });

    it('patients view their history, allergies and medicines but cannot change them', async () => {
      for (const part of ['medical-history', 'allergies', 'medications']) {
        expect((await call('GET', `/patient/${part}`, tokens.patient)).status).toBe(200);
        const w = await call('POST', `/patient/${part}`, tokens.patient, { condition: 'x', allergen: 'x', medicationName: 'x' });
        expect([part, w.status, w.body?.error?.code ?? w.body?.code]).toEqual([part, 403, 'PATIENT_RECORD_READ_ONLY']);
      }
    });
  });

  describe('guardians and consent (PD10, PF15, PF16)', () => {
    it('a parent registers a child, sees the child as a guardian, and withdraws a consent for the child', async () => {
      const consent = await call('GET', '/patient/guardian-consent', tokens.patient);
      expect(consent.status).toBe(200);
      const child = await call('POST', '/patient/dependents', tokens.patient, {
        firstName: 'Made-up',
        lastName: 'Child',
        dateOfBirth: `${new Date().getUTCFullYear() - 6}-04-05`,
        sex: 'male',
        idType: 'birth_certificate',
        idNumber: `LIVE-${run}`,
        relationship: 'parent',
        guardianConsent: { accepted: true, version: consent.body.data.version },
        dataUseConsent: { accepted: true, version: PRIVACY_VERSION },
      });
      expect(child.status).toBe(201);
      const childId = child.body.data.patientUserId ?? child.body.data.userId;
      expect(childId).toBeTruthy();
      createdUsers.push(childId);

      const perms = await call('GET', `/access/patients/${childId}/permissions`, tokens.patient);
      expect(perms.body.data.relations).toContain('guardian');
      expect((await call('GET', `/emr/patients/${childId}/file`, tokens.patient)).status).toBe(200);
      // Not the treating doctor of the child: refused.
      expect((await call('GET', `/emr/patients/${childId}/file`, tokens.doctor)).status).toBe(403);

      const grant = await call('PUT', `/patient/dependents/${childId}/consents/research_analytics`, tokens.patient, { decision: 'granted' });
      expect(grant.status).toBe(200);
      const withdraw = await call('PUT', `/patient/dependents/${childId}/consents/research_analytics`, tokens.patient, { decision: 'withdrawn' });
      expect(withdraw.status).toBe(200);
      const rows = await sql`SELECT status FROM patient_consents WHERE patient_user_id = ${childId} AND purpose = 'research_analytics' ORDER BY recorded_at`;
      expect(rows.map((r) => r.status)).toEqual(['granted', 'withdrawn']);

      // Another patient is not this child's guardian.
      const outsider = await call('GET', `/patient/dependents/${childId}/consents`, tokens.reception);
      expect(outsider.status).toBe(403);
    });
  });
});
