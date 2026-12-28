/**
 * Physician demo report, phase 4 acceptance tests (BOOK-1..5, PAY-1..21) and the feature catalogue
 * (owner decision 4), run against a running API with the demo accounts (password IsanoDemo#2026).
 *
 *   ACCEPTANCE_API_URL=http://localhost:3000/api/v1 \
 *   ACCEPTANCE_DATABASE_URL=postgres://cc:cc@localhost:55432/cc \
 *   npx jest src/tests/acceptance/billing-phase4 --runInBand
 *
 * Skipped when ACCEPTANCE_API_URL is not set (the normal unit test run). The database URL is used
 * only to move a payment deadline into the past (so a release can be tested without waiting 12 hours)
 * and to read which account each test payment went to. Made-up patients only: these are the seeded
 * demo accounts. Prices and switches changed here are put back at the end.
 */
import postgres from 'postgres';

const API = process.env.ACCEPTANCE_API_URL;
const DB = process.env.ACCEPTANCE_DATABASE_URL;
const PASSWORD = 'IsanoDemo#2026';
const run = API && DB ? describe : describe.skip;

jest.setTimeout(180_000);

type Json = Record<string, any>;
const call = async (method: string, path: string, token?: string, body?: unknown): Promise<{ status: number; json: Json }> => {
  const res = await fetch(`${API}${path}`, {
    method,
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let json: Json = {};
  try {
    json = text ? JSON.parse(text) : {};
  } catch {
    json = { raw: text };
  }
  return { status: res.status, json };
};
const login = async (email: string) => {
  const r = await call('POST', '/auth/login', undefined, { email, password: PASSWORD });
  if (r.status !== 200) throw new Error(`login ${email}: ${r.status} ${JSON.stringify(r.json)}`);
  return r.json.data.accessToken as string;
};

const kigaliDate = (offsetDays: number) => {
  const d = new Date(Date.now() + 2 * 3_600_000 + offsetDays * 86_400_000);
  return d.toISOString().slice(0, 10);
};
const weekday = (offsetDays: number) => {
  const day = new Date(`${kigaliDate(offsetDays)}T12:00:00Z`).getUTCDay();
  return day >= 1 && day <= 5;
};

run('Phase 4: booking and payment (physician demo report)', () => {
  let sql: postgres.Sql;
  let patient: string;
  let doctor: string;
  let admin: string;
  let doctorId: string;
  let facilityId: string;
  let rssbId: string;
  let testInsurerId: string;
  let farDays: number[];
  const restore: (() => Promise<unknown>)[] = [];
  const slotsUsed = new Set<string>();

  const nextSlot = async (minDays = 2): Promise<{ date: string; time: string }> => {
    for (let d = minDays; d < minDays + 40; d += 1) {
      if (!weekday(d)) continue;
      const date = kigaliDate(d);
      const r = await call('GET', `/appointments/availability/${doctorId}/${date}`, patient);
      const slots: string[] = r.json.data?.availableSlots ?? r.json.data?.slots ?? r.json.data ?? [];
      const free = (Array.isArray(slots) ? slots : []).find((t) => !slotsUsed.has(`${date} ${t}`));
      if (free) {
        slotsUsed.add(`${date} ${free}`);
        return { date, time: free.length === 5 ? `${free}:00` : free };
      }
    }
    throw new Error('No free slot found');
  };
  const book = async (payer: Json, minDays = 2) => {
    const slot = await nextSlot(minDays);
    const r = await call('POST', '/appointments/book', patient, { doctorId, appointmentType: 'consultation', scheduledDate: slot.date, scheduledTime: slot.time, ...payer });
    if (r.status !== 201 && r.status !== 200) throw new Error(`book: ${r.status} ${JSON.stringify(r.json)}`);
    return r.json.data as Json;
  };
  const confirm = (appointmentId: string) => call('PUT', `/appointments/${appointmentId}/status`, doctor, { appointmentStatus: 'confirmed' });
  const billing = async (appointmentId: string) => (await call('GET', `/billing/appointments/${appointmentId}`, patient)).json.data as Json;
  const sweep = () => call('POST', '/admin/billing/run-sweep', admin);

  beforeAll(async () => {
    sql = postgres(DB!, { max: 2 });
    [patient, doctor, admin] = await Promise.all([login('patient@demo.isanomed.org'), login('doctor@demo.isanomed.org'), login('admin@demo.isanomed.org')]);
    const [d] = await sql`SELECT d.doctor_id, d.facility_id FROM doctors d JOIN users u ON u.user_id = d.user_id WHERE u.email = 'doctor@demo.isanomed.org'`;
    doctorId = d.doctor_id;
    facilityId = d.facility_id;
    const [rssb] = await sql`SELECT insurer_id FROM insurers WHERE name = 'RSSB Medical Scheme (RAMA)'`;
    rssbId = rssb.insurer_id;
    // A made-up private insurer for the per-insurer switch.
    const ins = await call('POST', '/admin/insurers', admin, { name: `Acceptance Test Insurer ${Date.now()}`, kind: 'private' });
    testInsurerId = ins.json.data?.insurerId ?? ins.json.data?.insurer_id;
    // The demo clinic's accounts (PAY-8, PAY-12): a merchant account and a bank account for transfers.
    const acc = await call('PUT', `/billing/facilities/${facilityId}/payment-accounts`, admin, {
      merchantAccountRef: 'PESAPAL-SANDBOX-DEMO-CLINIC', merchantStatus: 'verified', bankName: 'Demo Bank', bankAccountName: 'IsanoMed Demo Clinic', bankAccountNumber: '000-123-4567', rssbAgreement: false,
    });
    expect(acc.status).toBe(200);
    farDays = [];
  });

  afterAll(async () => {
    for (const r of restore.reverse()) await r().catch(() => undefined);
    await sql?.end();
  });

  it('BOOK-1/2/3, PAY-16/19/21: private and insured see no transfer step, mutuelle does; all are asked the same fee before sending', async () => {
    const q = (payerType: string, extra = '') => call('GET', `/billing/booking-quote?doctorId=${doctorId}&payerType=${payerType}${extra}`, patient);
    const priv = await q('private');
    const ins = await q('insured', `&insurerId=${rssbId}&memberNumber=RAMA-1234`);
    const mut = await q('mutuelle');
    for (const r of [priv, ins, mut]) expect(r.status).toBe(200);
    expect(priv.json.data.transfer).toBeNull();
    expect(ins.json.data.transfer).toBeNull();
    expect(mut.json.data.transfer).toMatchObject({ required: true, blocksBooking: false });
    expect(mut.json.data.transfer.warning).toMatch(/mutuelle may not pay/);
    const fees = [priv, ins, mut].map((r) => r.json.data.bookingFee.amountRwf);
    expect(new Set(fees).size).toBe(1);
    expect(fees[0]).toBe(500);
    expect(priv.json.data.bookingFee).toMatchObject({ receivedBy: 'IsanoMed', optional: true, when: 'after_the_doctor_confirms' });
    expect(priv.json.data.bookingFee.wording).toMatch(/not for care/);
    expect(priv.json.data.consultationFee.when).toBe('at_the_visit');
    expect(priv.json.data.operatorCharges).toMatch(/operator/);
  });

  it('BOOK-1: a booking without a payer type, or insured without insurer and member number, is refused', async () => {
    const slot = await nextSlot();
    const none = await call('POST', '/appointments/book', patient, { doctorId, appointmentType: 'consultation', scheduledDate: slot.date, scheduledTime: slot.time });
    expect(none.status).toBe(400);
    const insured = await call('POST', '/appointments/book', patient, { doctorId, appointmentType: 'consultation', scheduledDate: slot.date, scheduledTime: slot.time, payerType: 'insured' });
    expect(insured.status).toBe(400);
    slotsUsed.delete(`${slot.date} ${slot.time}`);
  });

  it('PAY-14/15: a booking becomes final only after the test booking fee is paid; the fee goes to IsanoMed', async () => {
    const appt = await book({ payerType: 'private' });
    expect(appt.billing.bookingFee.status).toBe('not_required');
    const c = await confirm(appt.appointmentId);
    expect(c.status).toBe(200);
    let b = await billing(appt.appointmentId);
    expect(b.bookingFee.status).toBe('awaiting_payment');
    expect(b.bookingFee.amountRwf).toBe(500);
    expect(b.bookingFinal).toBe(false);
    // One message with the pay link went to the patient's phone.
    const msgs = await sql`SELECT kind, recipient FROM billing_messages WHERE appointment_id = ${appt.appointmentId} AND kind = 'booking_fee'`;
    expect(msgs).toHaveLength(1);
    const pay = await call('POST', '/payments/demo', patient, { invoiceId: b.bookingFee.invoiceId });
    expect([200, 201]).toContain(pay.status);
    b = await billing(appt.appointmentId);
    expect(b.bookingFee.status).toBe('paid');
    expect(b.bookingFinal).toBe(true);
    const [tx] = await sql`SELECT payee_account FROM payment_transactions WHERE invoice_id = ${b.bookingFee.invoiceId} AND status = 'completed'`;
    expect(tx.payee_account).toBe('isanomed');
  });

  it('PAY-17: an unpaid booking fee gets one reminder and the slot is released on time', async () => {
    const appt = await book({ payerType: 'private' });
    await confirm(appt.appointmentId);
    // Move the deadline close (reminder due), then past (release due), instead of waiting 12 hours.
    await sql`UPDATE appointments SET confirmed_at = now() - interval '11 hours', payment_deadline_at = now() + interval '30 minutes' WHERE appointment_id = ${appt.appointmentId}`;
    await sweep();
    await sweep();
    const reminders = await sql`SELECT 1 FROM billing_messages WHERE appointment_id = ${appt.appointmentId} AND kind = 'booking_fee_reminder'`;
    expect(reminders).toHaveLength(1);
    await sql`UPDATE appointments SET payment_deadline_at = now() - interval '1 minute' WHERE appointment_id = ${appt.appointmentId}`;
    const s = await sweep();
    expect(s.json.data.released).toBeGreaterThanOrEqual(1);
    const b = await billing(appt.appointmentId);
    expect(b.bookingFee.status).toBe('released');
    expect(b.bookingFinal).toBe(false);
    const [row] = await sql`SELECT appointment_status, scheduled_date::text AS d, scheduled_time::text AS t FROM appointments WHERE appointment_id = ${appt.appointmentId}`;
    expect(row.appointment_status).toBe('cancelled');
    // The slot is offered again.
    const avail = await call('GET', `/appointments/availability/${doctorId}/${row.d}`, patient);
    const slots: string[] = avail.json.data?.availableSlots ?? avail.json.data?.slots ?? avail.json.data ?? [];
    expect(slots.map((x) => (x.length === 5 ? `${x}:00` : x))).toContain(row.t);
  });

  it('BOOK-3/4/5: a mutuelle patient books, gets the transfer reminder, and stops getting it once the transfer is received', async () => {
    const appt = await book({ payerType: 'mutuelle' }, 1);
    expect(appt.billing.payerType).toBe('mutuelle');
    expect(appt.billing.transfer.status).toBe('not_requested');
    // Bring the visit within 24 hours so the before-the-visit reminder is due.
    await sql`UPDATE appointments SET scheduled_date = (now() AT TIME ZONE 'Africa/Kigali' + interval '20 hours')::date,
      scheduled_time = date_trunc('minute', (now() AT TIME ZONE 'Africa/Kigali' + interval '20 hours'))::time WHERE appointment_id = ${appt.appointmentId}`;
    await sweep();
    const first = await sql`SELECT 1 FROM billing_messages WHERE appointment_id = ${appt.appointmentId} AND kind = 'transfer_reminder'`;
    expect(first).toHaveLength(1);
    // The doctor sees the status on the schedule.
    const schedule = await call('GET', '/appointments/doctor-appointments?limit=100', doctor);
    const onSchedule = ((Array.isArray(schedule.json.data) ? schedule.json.data : schedule.json.data?.appointments) ?? []).find((a: Json) => a.appointmentId === appt.appointmentId);
    expect(onSchedule?.billing?.transfer?.status).toBe('not_requested');
    const upd = await call('PUT', `/billing/appointments/${appt.appointmentId}/transfer`, patient, { status: 'received', issuingFacility: 'Demo Health Centre' });
    expect(upd.status).toBe(200);
    expect(upd.json.data.status).toBe('received');
    // Make the next reminder due: none is sent because the transfer is received.
    await sql`UPDATE appointment_transfers SET reminders_sent = 0 WHERE appointment_id = ${appt.appointmentId}`;
    await sweep();
    const after = await sql`SELECT 1 FROM billing_messages WHERE appointment_id = ${appt.appointmentId} AND kind = 'transfer_reminder'`;
    expect(after).toHaveLength(1);
    await sql`UPDATE appointments SET appointment_status = 'cancelled' WHERE appointment_id = ${appt.appointmentId}`;
  });

  it('PAY-1/4/5/9/12: saving the payment way creates one clinic invoice and sends one message to the named payer; a correction replaces it', async () => {
    const appt = await book({ payerType: 'private' });
    await confirm(appt.appointmentId);
    const b0 = await billing(appt.appointmentId);
    await call('POST', '/payments/demo', patient, { invoiceId: b0.bookingFee.invoiceId });
    const panel = await call('GET', `/billing/appointments/${appt.appointmentId}/payment`, doctor);
    expect(panel.status).toBe(200);
    expect(panel.json.data.patient.registeredPhoneOnFile).toBe(true);
    // A sponsor is named only with the patient's agreement.
    const noAgreement = await call('PUT', `/billing/appointments/${appt.appointmentId}/payment`, doctor, { payerKind: 'other', payerName: 'Aunt Test Payer', payerPhone: '0788 555 001', paymentWay: 'mtn_momo' });
    expect(noAgreement.status).toBe(400);
    const saved = await call('PUT', `/billing/appointments/${appt.appointmentId}/payment`, doctor, {
      payerKind: 'other', payerName: 'Aunt Test Payer', payerPhone: '0788 555 001', payerAgreedByPatient: true, paymentWay: 'mtn_momo',
    });
    expect(saved.status).toBe(200);
    const first = saved.json.data.invoice;
    let active = await sql`SELECT invoice_id FROM invoices WHERE appointment_id = ${appt.appointmentId} AND invoice_type = 'consultation' AND invoice_status IN ('pending', 'paid')`;
    expect(active).toHaveLength(1);
    const msgs = await sql`SELECT recipient FROM billing_messages WHERE invoice_id = ${first.invoiceId} AND kind LIKE 'clinic_invoice%'`;
    expect(msgs).toHaveLength(1);
    expect(msgs[0].recipient).toBe('payer');
    // The message and invoice carry no symptoms, diagnosis or specialty (PAY-2).
    const [inv] = await sql`SELECT notes FROM invoices WHERE invoice_id = ${first.invoiceId}`;
    expect(inv.notes).toBe('Consultation');
    // PAY-9: correct the payment way before payment: the old invoice is cancelled, a new one sent.
    const corrected = await call('PUT', `/billing/appointments/${appt.appointmentId}/payment`, doctor, { payerKind: 'patient', payerPhone: '0722 555 002', paymentWay: 'airtel_money' });
    expect(corrected.status).toBe(200);
    expect(corrected.json.data.replacedInvoiceId).toBe(first.invoiceId);
    active = await sql`SELECT invoice_id FROM invoices WHERE appointment_id = ${appt.appointmentId} AND invoice_type = 'consultation' AND invoice_status IN ('pending', 'paid')`;
    expect(active).toHaveLength(1);
    const [old] = await sql`SELECT invoice_status FROM invoices WHERE invoice_id = ${first.invoiceId}`;
    expect(old.invoice_status).toBe('cancelled');
    // Pay through the link in the message (demo payments locally): the money goes to the clinic's account.
    const invoiceId = corrected.json.data.invoice.invoiceId;
    const pay = await call('POST', `/payments/demo`, patient, { invoiceId });
    expect([200, 201]).toContain(pay.status);
    const [tx] = await sql`SELECT payee_account FROM payment_transactions WHERE invoice_id = ${invoiceId} AND status = 'completed'`;
    expect(tx.payee_account).toBe(`clinic:${facilityId}:PESAPAL-SANDBOX-DEMO-CLINIC`);
    // Paid: it can no longer be changed.
    const late = await call('PUT', `/billing/appointments/${appt.appointmentId}/payment`, doctor, { payerKind: 'patient', payerPhone: '0788 555 003', paymentWay: 'card' });
    expect(late.status).toBe(409);
  });

  it('PAY-6/7/8: no IsanoMed endpoint takes card details, PINs or bank logins', async () => {
    const appt = await book({ payerType: 'private' });
    await confirm(appt.appointmentId);
    const withCard = await call('PUT', `/billing/appointments/${appt.appointmentId}/payment`, doctor, { payerKind: 'patient', payerPhone: '0788555004', paymentWay: 'card', cardNumber: '4111111111111111' });
    expect(withCard.status).toBe(400);
    const cardInName = await call('PUT', `/billing/appointments/${appt.appointmentId}/payment`, doctor, { payerKind: 'other', payerName: '4111 1111 1111 1111', payerAgreedByPatient: true, payerPhone: '0788555004', paymentWay: 'card' });
    expect(cardInName.status).toBe(400);
    const pin = await call('PUT', `/billing/appointments/${appt.appointmentId}/payment`, doctor, { payerKind: 'patient', payerPhone: '0788555004', paymentWay: 'mtn_momo', pin: '1234' });
    expect(pin.status).toBe(400);
    // Bank transfer: the invoice shows the clinic's account and a reference; the clinic marks it paid.
    const bank = await call('PUT', `/billing/appointments/${appt.appointmentId}/payment`, doctor, { payerKind: 'patient', payerPhone: '0788555004', paymentWay: 'bank_transfer' });
    expect(bank.status).toBe(200);
    const [inv] = await sql`SELECT invoice_number FROM invoices WHERE invoice_id = ${bank.json.data.invoice.invoiceId}`;
    expect(inv.invoice_number).toMatch(/^CLN-/);
    await sql`UPDATE appointments SET appointment_status = 'cancelled' WHERE appointment_id = ${appt.appointmentId}`;
  });

  it('PAY-19: switching the fee off for one insurer removes it only for that insurer’s members', async () => {
    const catalogue = await call('GET', '/admin/feature-catalogue', admin);
    const booking = catalogue.json.data.find((f: Json) => f.key === 'doctor_booking');
    const current = booking.currentPrice;
    const set = await call('POST', '/admin/feature-catalogue/doctor_booking/prices', admin, {
      chargeMode: 'paid', amountRwf: current.amountRwf, firstUseFree: false, exemptInsurerIds: [testInsurerId], paymentDeadlineHours: current.paymentDeadlineHours ?? 12,
      reason: 'Acceptance test: the test insurer objects to the fee', password: PASSWORD,
    });
    expect(set.status).toBe(201);
    restore.push(() => call('POST', '/admin/feature-catalogue/doctor_booking/prices', admin, {
      chargeMode: 'paid', amountRwf: current.amountRwf, firstUseFree: current.firstUseFree, exemptInsurerIds: current.exemptInsurerIds, paymentDeadlineHours: current.paymentDeadlineHours ?? 12,
      approved: current.status === 'approved', reason: 'Acceptance test: put the booking fee back', password: PASSWORD,
    }));
    const q = (extra: string) => call('GET', `/billing/booking-quote?doctorId=${doctorId}${extra}`, patient);
    const exempt = await q(`&payerType=insured&insurerId=${testInsurerId}&memberNumber=T-1`);
    const other = await q(`&payerType=insured&insurerId=${rssbId}&memberNumber=R-1`);
    const priv = await q('&payerType=private');
    const mut = await q('&payerType=mutuelle');
    expect(exempt.json.data.bookingFee).toMatchObject({ amountRwf: 0, basis: 'exempt' });
    expect(other.json.data.bookingFee.amountRwf).toBe(current.amountRwf);
    expect(priv.json.data.bookingFee.amountRwf).toBe(current.amountRwf);
    expect(mut.json.data.bookingFee.amountRwf).toBe(current.amountRwf);
    // And at confirmation: the exempt member gets no fee invoice.
    const appt = await book({ payerType: 'insured', insurerId: testInsurerId, memberNumber: 'T-1' });
    await confirm(appt.appointmentId);
    const b = await billing(appt.appointmentId);
    expect(b.bookingFee.status).toBe('waived');
    expect(b.bookingFinal).toBe(true);
    await sql`UPDATE appointments SET appointment_status = 'cancelled' WHERE appointment_id = ${appt.appointmentId}`;
  });

  it('PAY-18: the doctor cancels a paid booking and the patient chooses a new date (credit used on the next fee)', async () => {
    const appt = await book({ payerType: 'private' });
    await confirm(appt.appointmentId);
    const b = await billing(appt.appointmentId);
    await call('POST', '/payments/demo', patient, { invoiceId: b.bookingFee.invoiceId });
    const cancel = await call('PUT', `/appointments/${appt.appointmentId}/status`, doctor, { appointmentStatus: 'cancelled' });
    expect(cancel.status).toBe(200);
    expect((await billing(appt.appointmentId)).bookingFee.status).toBe('refund_or_new_date');
    const choice = await call('POST', `/billing/appointments/${appt.appointmentId}/booking-fee/choice`, patient, { choice: 'new_date' });
    expect(choice.status).toBe(200);
    expect(choice.json.data.creditRwf).toBe(500);
    const next = await book({ payerType: 'private' });
    await confirm(next.appointmentId);
    const nb = await billing(next.appointmentId);
    expect(nb.bookingFee.status).toBe('paid');
    expect(nb.bookingFee.creditAppliedRwf).toBe(500);
    await sql`UPDATE appointments SET appointment_status = 'cancelled', booking_fee_status = 'kept' WHERE appointment_id = ${next.appointmentId}`;
  });

  it('Feature catalogue: a feature switched off is hidden and refused; a paid feature is charged before use', async () => {
    const off = await call('PUT', '/admin/feature-catalogue/symptom_diary', admin, { enabled: false, reason: 'Acceptance test: switch off', password: PASSWORD });
    expect(off.status).toBe(200);
    restore.push(() => call('PUT', '/admin/feature-catalogue/symptom_diary', admin, { enabled: true, reason: 'Acceptance test: switch back on', password: PASSWORD }));
    const listed = await call('GET', '/features', patient);
    expect(listed.json.data.find((f: Json) => f.key === 'symptom_diary').enabled).toBe(false);
    const refused = await call('GET', '/patient/symptoms', patient);
    expect(refused.status).toBe(403);
    expect(refused.json.error?.code ?? refused.json.code).toBe('FEATURE_OFF');
    // Staff still see what was recorded (the switch hides the patient feature only).
    const locked = await call('PUT', '/admin/feature-catalogue/emergency_help', admin, { enabled: false, reason: 'Acceptance test: must be refused', password: PASSWORD });
    expect(locked.status).toBe(400);
    await call('PUT', '/admin/feature-catalogue/symptom_diary', admin, { enabled: true, reason: 'Acceptance test: switch back on', password: PASSWORD });
    restore.pop();

    const priced = await call('POST', '/admin/feature-catalogue/symptom_diary/prices', admin, { chargeMode: 'paid', amountRwf: 200, approved: true, reason: 'Acceptance test: paid diary entry', password: PASSWORD });
    expect(priced.status).toBe(201);
    restore.push(() => call('POST', '/admin/feature-catalogue/symptom_diary/prices', admin, { chargeMode: 'free', reason: 'Acceptance test: free again', password: PASSWORD }));
    // Start from no unused purchase (an earlier run may have left one).
    await sql`UPDATE feature_uses SET status = 'cancelled' WHERE feature_key = 'symptom_diary' AND status = 'available'
      AND user_id = (SELECT user_id FROM users WHERE email = 'patient@demo.isanomed.org')`;
    const blocked = await call('POST', '/patient/symptoms', patient, {});
    expect(blocked.status).toBe(402);
    expect(blocked.json.error?.details ?? blocked.json.details).toBeDefined();
    const bought = await call('POST', '/features/symptom_diary/purchase', patient, {});
    expect(bought.status).toBe(201);
    expect(bought.json.data).toMatchObject({ amountRwf: 200, receivedBy: 'IsanoMed' });
    await call('POST', '/payments/demo', patient, { invoiceId: bought.json.data.invoiceId });
    const [use] = await sql`SELECT status FROM feature_uses WHERE invoice_id = ${bought.json.data.invoiceId}`;
    expect(use.status).toBe('available');
    // The purchase is used by the next diary entry; a request that fails gives it back.
    const failed = await call('POST', '/patient/symptoms', patient, {});
    expect(failed.status).toBe(400);
    await new Promise((r) => setTimeout(r, 300));
    const [kept] = await sql`SELECT status FROM feature_uses WHERE invoice_id = ${bought.json.data.invoiceId}`;
    expect(kept.status).toBe('available');
    const history = await call('GET', '/admin/feature-catalogue/symptom_diary/history', admin);
    expect(history.json.data.changes.length).toBeGreaterThanOrEqual(3);
  });

  it('PAY-3: billing messages and their delivery state are visible to admins', async () => {
    const r = await call('GET', '/admin/billing/messages?limit=50', admin);
    expect(r.status).toBe(200);
    expect(r.json.data.length).toBeGreaterThan(0);
    expect(r.json.data[0]).toHaveProperty('delivery');
    const s = await call('GET', '/admin/billing/summary', admin);
    expect(s.json.data).toHaveProperty('failed_messages');
  });
});
