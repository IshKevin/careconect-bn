import { createHash, randomBytes } from 'crypto';
import { sql, type SQL } from 'drizzle-orm';
import { z } from 'zod';
import { db } from '../config/database';
import { config } from '../config/env';
import { logger } from '../config/logger';
import { PAYER_TYPES, PAYMENT_WAYS, type BookingFeeStatus, type PayerType, type PaymentWay, type TransferStatus } from '../db/schemas/booking-billing';
import { AuthorizationError, ConflictError, NotFoundError, ValidationError } from '../utils/errors';
import { appointmentStart } from './appointment-notify.service';
import { bookingFeatureFor, makeInvoiceNumber, quote, type Quote } from './feature-catalogue.service';
import type { FeatureKey } from './feature-flag.service';
import { assertFacilityRole } from './facility-access.service';
import { syncQueueWithAppointment } from './facility-operations.service';
import { defineRecurring } from './jobs.service';
import { checkPayerPhone, maskPhone, normalizeRwandaMobile, OPERATOR_NAMES } from './mobile-money/phone';
import { notify, notifyAddress } from './notify.service';
import { assertCan } from './permission.service';
import { requestRefund } from './refund.service';
import { webLink } from './site-url';

/**
 * Physician demo changes, part "billing" (BOOK-1..5, PAY-1..21).
 *
 * Booking: the patient chooses who pays (private, insured with insurer and member number, or mutuelle).
 * Mutuelle patients are reminded to request a transfer; a missing transfer never blocks the booking.
 *
 * Booking service fee (PAY-11, 14, 16-21): when the doctor confirms a booking the patient made, the
 * patient is messaged a link to pay IsanoMed's booking service fee (its price comes from the feature
 * catalogue: free, paid, first booking free, exemption per insurer). The booking is final once it is
 * paid. One reminder; the slot is released after the deadline (12 hours by default) or at the visit,
 * whichever is sooner. If the doctor cancels, the patient chooses a refund or a new date; if the
 * patient cancels at least 24 hours before, the fee becomes a credit. One change of date is free.
 *
 * Clinic invoice (PAY-1..10, 12, 15): during the visit the treating doctor records who pays, their
 * telephone and the payment way. That creates the clinic's consultation invoice (consultation only)
 * and messages it at once to the patient or the named payer. Until it is paid the doctor can correct
 * it: the old invoice is cancelled and a new one sent. Card and mobile money are paid on Pesapal's
 * page or by a request the payer approves on their own phone; bank transfers are marked paid by the
 * clinic. IsanoMed never takes card numbers, expiry dates, security codes, PINs or bank logins.
 *
 * Care and the patient's file are never withheld because of an unpaid invoice (PAY-15): nothing here
 * is checked by any clinical route.
 */

const rows = async <T = Record<string, unknown>>(query: SQL): Promise<T[]> => (await db.execute(query)) as unknown as T[];
type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];
const txRows = async <T = Record<string, unknown>>(tx: Tx, query: SQL): Promise<T[]> => (await tx.execute(query)) as unknown as T[];

export interface Actor {
  userId: string;
  userType: string;
}

/** Dates go into raw SQL as ISO text (drizzle's postgres-js driver passes date values through untouched). */
const ts = (d: Date | null | undefined) => (d ? d.toISOString() : null);
const iso = (v: unknown) => (v ? new Date(v as string).toISOString() : null);
const num = (v: unknown) => (v === null || v === undefined ? null : Number(v));
const HOUR = 3_600_000;

export const OPERATOR_CHARGES = 'Your operator’s charges may apply.';
export const NEVER_SHARE = 'Never share your PIN or card details by phone or message.';
export const BOOKING_FEE_WORDING =
  'The booking service fee is for booking through IsanoMed, not for care. It goes only to IsanoMed. It is optional: you can still go to the clinic directly.';
export const TRANSFER_REMINDER =
  'You booked with mutuelle de santé. Please request a transfer from your health centre before your visit and bring it with you. A missing transfer does not stop your booking.';
export const MUTUELLE_WARNING = 'This clinic has no confirmed agreement with RSSB, so mutuelle may not pay for this visit.';

const PAYMENT_WAY_LABEL: Record<PaymentWay, string> = {
  mtn_momo: 'MTN MoMo',
  airtel_money: 'Airtel Money',
  card: 'card',
  bank_transfer: 'bank transfer',
};

// ------------------------------------------------------------------ card safety (PAY-6, 7, 8)

const FORBIDDEN_KEY = /(card.?(number|no|num)|^pan$|cvv|cvc|security.?code|expir|exp.?(month|year|date)|^pin$|.pin$|pin.?code|bank.?(login|username|password|pin)|online.?banking)/i;
const luhn = (digits: string) => {
  let sum = 0;
  for (let i = 0; i < digits.length; i += 1) {
    let d = Number(digits[digits.length - 1 - i]);
    if (i % 2 === 1) {
      d *= 2;
      if (d > 9) d -= 9;
    }
    sum += d;
  }
  return sum % 10 === 0;
};
/** True when a text looks like a payment card number (13 to 19 digits passing the Luhn check). */
export const looksLikeCardNumber = (value: string) => {
  const digits = value.replace(/[\s-]/g, '');
  return /^\d{13,19}$/.test(digits) && luhn(digits);
};
const FREE_TEXT_FIELDS = new Set(['payerName', 'bankReference', 'issuingFacility', 'note', 'notes', 'reason']);

/** Refuses card details, PINs and bank logins anywhere in a billing request; nothing is stored or logged. */
export const assertNoCardData = (body: unknown, path = ''): void => {
  if (!body || typeof body !== 'object') return;
  for (const [key, value] of Object.entries(body as Record<string, unknown>)) {
    if (FORBIDDEN_KEY.test(key)) {
      throw new ValidationError('IsanoMed never takes card numbers, expiry dates, security codes, PINs or bank logins. The payer enters card details only on Pesapal’s page and approves mobile money on their own phone.');
    }
    if (typeof value === 'string' && FREE_TEXT_FIELDS.has(key) && looksLikeCardNumber(value)) {
      throw new ValidationError('This looks like a card number. Never type card details into IsanoMed.', [{ field: `${path}${key}`, message: 'Remove the card number' }]);
    }
    if (value && typeof value === 'object') assertNoCardData(value, `${path}${key}.`);
  }
};

// ------------------------------------------------------------------ payer at booking (BOOK-1..3)

export const payerSchema = z.object({
  payerType: z.enum(PAYER_TYPES, { errorMap: () => ({ message: 'Choose who pays: private, insured or mutuelle' }) }),
  insurerId: z.string().uuid('Choose the insurer').optional(),
  memberNumber: z.string().trim().min(2, 'Enter the member number').max(60, 'The member number is too long').optional(),
});
export type PayerInput = z.infer<typeof payerSchema>;

const cbhiInsurerId = async (): Promise<string | null> => {
  const [row] = await rows<{ insurer_id: string }>(sql`SELECT insurer_id FROM insurers WHERE scheme = 'cbhi' LIMIT 1`);
  return row?.insurer_id ?? null;
};

/** Checks the payer chosen at booking: insured patients give their insurer and member number. */
export const resolvePayer = async (input: PayerInput): Promise<{ payerType: PayerType; insurerId: string | null; memberNumber: string | null }> => {
  if (input.payerType === 'private') return { payerType: 'private', insurerId: null, memberNumber: null };
  if (input.payerType === 'mutuelle') return { payerType: 'mutuelle', insurerId: await cbhiInsurerId(), memberNumber: input.memberNumber ?? null };
  if (!input.insurerId) throw new ValidationError('Choose your insurer', [{ field: 'insurerId', message: 'Choose your insurer' }]);
  if (!input.memberNumber) throw new ValidationError('Enter your member number', [{ field: 'memberNumber', message: 'Enter your member number' }]);
  const [insurer] = await rows<{ active: boolean; scheme: string | null }>(sql`SELECT active, scheme FROM insurers WHERE insurer_id = ${input.insurerId}`);
  if (!insurer || !insurer.active) throw new ValidationError('This insurer is not available', [{ field: 'insurerId', message: 'Choose another insurer' }]);
  if (insurer.scheme === 'cbhi') throw new ValidationError('For mutuelle de santé, choose "mutuelle" as the payer type', [{ field: 'payerType', message: 'Choose mutuelle' }]);
  return { payerType: 'insured', insurerId: input.insurerId, memberNumber: input.memberNumber };
};

interface Clinic {
  facility_id: string;
  name: string;
  rssb_agreement: boolean | null;
  merchant_account_ref: string | null;
  merchant_status: string;
  bank_name: string | null;
  bank_account_name: string | null;
  bank_account_number: string | null;
  bank_branch: string | null;
}

/** The clinic of a visit: the facility of the booked service, else the doctor's facility. */
const clinicOf = async (doctorId: string, facilityId?: string | null): Promise<Clinic | null> => {
  const [row] = await rows<Clinic>(sql`
    SELECT f.facility_id, f.name, f.rssb_agreement, f.merchant_account_ref, f.merchant_status, f.bank_name, f.bank_account_name, f.bank_account_number, f.bank_branch
    FROM facilities f
    WHERE f.facility_id = coalesce(${facilityId ?? null}::uuid, (SELECT facility_id FROM doctors WHERE doctor_id = ${doctorId}))`);
  return row ?? null;
};

const openCreditRwf = async (patientId: string) => {
  const [row] = await rows<{ total: string | null }>(sql`SELECT sum(amount) AS total FROM booking_credits WHERE patient_id = ${patientId} AND used_on IS NULL`);
  return Number(row?.total ?? 0);
};

const presentFee = (q: Quote, creditRwf: number) => ({
  feature: q.feature,
  enabled: q.enabled,
  listPriceRwf: q.listPriceRwf,
  /** What the patient will be asked to pay when the doctor confirms (after first-booking-free or an exemption). */
  amountRwf: q.amountRwf,
  /** After any booking credit the patient holds. */
  amountAfterCreditRwf: Math.max(0, q.amountRwf - creditRwf),
  basis: q.basis,
  priceStatus: q.priceStatus,
  receivedBy: 'IsanoMed' as const,
  when: 'after_the_doctor_confirms' as const,
  paymentDeadlineHours: q.paymentDeadlineHours,
  optional: true,
  wording: BOOKING_FEE_WORDING,
});

/**
 * PAY-16, PAY-21: what the patient sees before sending a booking request: the booking service fee
 * (to IsanoMed, not for care, optional), the consultation fee (to the clinic, at the visit), and for
 * mutuelle the transfer reminder and a warning when the clinic has no RSSB agreement.
 */
export const bookingQuote = async (
  patient: Actor,
  input: { doctorId: string; serviceId?: string | null; payerType: PayerType; insurerId?: string | null; memberNumber?: string | null },
) => {
  const payer = await resolvePayer({ payerType: input.payerType, insurerId: input.insurerId ?? undefined, memberNumber: input.memberNumber ?? (input.payerType === 'insured' ? '—' : undefined) });
  const [doctor] = await rows<{ doctor_id: string; consultation_fee: string; is_active: boolean }>(sql`
    SELECT doctor_id, consultation_fee, is_active FROM doctors WHERE doctor_id = ${input.doctorId}`);
  if (!doctor || !doctor.is_active) throw new NotFoundError('Active doctor');
  let consultationFee = Number(doctor.consultation_fee);
  let facilityId: string | null = null;
  if (input.serviceId) {
    const [service] = await rows<{ price: string; facility_id: string }>(sql`SELECT price, facility_id FROM facility_services WHERE service_id = ${input.serviceId}`);
    if (!service) throw new NotFoundError('Service');
    consultationFee = Number(service.price);
    facilityId = service.facility_id;
  }
  const clinic = await clinicOf(input.doctorId, facilityId);
  const feature = bookingFeatureFor(input.serviceId);
  const q = await quote(feature, patient, { insurerIds: payer.insurerId ? [payer.insurerId] : [] });
  const credit = await openCreditRwf(patient.userId);
  return {
    payerType: payer.payerType,
    insurerId: payer.insurerId,
    bookingFee: presentFee(q, credit),
    consultationFee: {
      amountRwf: consultationFee,
      receivedBy: clinic?.name ?? 'the clinic',
      when: 'at_the_visit' as const,
      wording: 'You pay the consultation fee to the clinic at your visit. It covers the consultation only, not tests or treatment.',
    },
    creditRwf: credit,
    transfer:
      payer.payerType === 'mutuelle'
        ? { required: true, blocksBooking: false, reminder: TRANSFER_REMINDER, mutuelleMayNotPay: clinic?.rssb_agreement !== true, warning: clinic?.rssb_agreement === true ? null : MUTUELLE_WARNING }
        : null,
    operatorCharges: OPERATOR_CHARGES,
  };
};

// ------------------------------------------------------------------ messages (PAY-2, PAY-3)

const fmtDate = (date: string) =>
  new Date(`${date}T12:00:00+02:00`).toLocaleDateString('en-GB', { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric', timeZone: 'Africa/Kigali' });
const fmtDateTime = (d: Date) =>
  `${d.toLocaleDateString('en-GB', { day: 'numeric', month: 'short', timeZone: 'Africa/Kigali' })} ${d.toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit', timeZone: 'Africa/Kigali' })}`;

/** A pay link: the token goes in the message, only its hash is kept. */
const newPayToken = () => {
  const token = randomBytes(18).toString('base64url');
  return { token, hash: createHash('sha256').update(token).digest('hex') };
};
const hashToken = (token: string) => createHash('sha256').update(token).digest('hex');
const payLink = (token: string) => webLink(`/pay/${token}`);

interface SendInput {
  kind: string;
  template: string;
  data: Record<string, string>;
  appointmentId?: string | null;
  invoiceId?: string | null;
  /** The person paying or the patient: the number the message goes to. */
  phone: string | null;
  recipient: 'patient' | 'payer';
  /** The patient's account, for the in-app copy (only when the patient is the one told). */
  inboxUserId?: string | null;
  link?: string;
  dedupeKey: string;
}

/**
 * Sends one billing message: a text message to the number (retried by the notification layer and
 * shown to admins when it fails: PAY-3), and the in-app copy for the patient. Never throws.
 */
export const sendBillingMessage = async (input: SendInput) => {
  try {
    let deliveryId: string | null = null;
    let notificationId: string | null = null;
    const phone = input.phone ? normalizeRwandaMobile(input.phone) ?? input.phone : null;
    if (phone) {
      const sent = await notifyAddress({ channel: 'sms', to: phone, userId: input.inboxUserId ?? undefined, template: input.template, data: input.data, dedupeKey: `${input.dedupeKey}:sms` });
      deliveryId = sent.deliveryId;
    }
    if (input.inboxUserId) {
      const n = await notify({ userId: input.inboxUserId, template: input.template, data: input.data, link: input.link, dedupeKey: `${input.dedupeKey}:app` });
      notificationId = n.notificationId;
    }
    await rows(sql`
      INSERT INTO billing_messages (kind, appointment_id, invoice_id, recipient, phone_masked, delivery_id, notification_id)
      VALUES (${input.kind}, ${input.appointmentId ?? null}, ${input.invoiceId ?? null}, ${input.recipient}, ${phone ? maskPhone(phone) : null}, ${deliveryId}, ${notificationId})`);
    return { deliveryId, notificationId };
  } catch (error) {
    logger.error('Billing message could not be recorded', { kind: input.kind, error: (error as Error).message });
    return { deliveryId: null, notificationId: null };
  }
};

interface ApptRow {
  appointment_id: string;
  patient_id: string;
  doctor_id: string;
  appointment_status: string;
  scheduled_date: string;
  scheduled_time: string;
  consultation_fee: string;
  facility_id: string | null;
  payer_type: PayerType | null;
  insurer_id: string | null;
  member_number: string | null;
  booked_by: 'patient' | 'doctor';
  booking_feature_key: string | null;
  booking_fee_status: BookingFeeStatus;
  booking_fee_invoice_id: string | null;
  confirmed_at: string | null;
  payment_deadline_at: string | null;
  fee_reminder_sent_at: string | null;
  date_changes: number;
  cancelled_by: string | null;
  updated_at: string;
}

const lockAppointment = async (tx: Tx, appointmentId: string) => {
  const [a] = await txRows<ApptRow>(tx, sql`SELECT * FROM appointments WHERE appointment_id = ${appointmentId} FOR UPDATE`);
  return a ?? null;
};

const people = async (appointmentId: string) => {
  const [p] = await rows<{ patient_phone: string | null; patient_first: string | null; patient_last: string | null; doctor_first: string | null; doctor_last: string | null }>(sql`
    SELECT u.phone_number AS patient_phone, up.first_name AS patient_first, up.last_name AS patient_last, dp.first_name AS doctor_first, dp.last_name AS doctor_last
    FROM appointments a JOIN users u ON u.user_id = a.patient_id LEFT JOIN user_profiles up ON up.user_id = a.patient_id
    JOIN doctors d ON d.doctor_id = a.doctor_id LEFT JOIN user_profiles dp ON dp.user_id = d.user_id
    WHERE a.appointment_id = ${appointmentId}`);
  return {
    patientPhone: p?.patient_phone ?? null,
    patientName: [p?.patient_first, p?.patient_last].filter(Boolean).join(' ') || 'the patient',
    doctorName: [p?.doctor_first, p?.doctor_last].filter(Boolean).join(' ') || 'your doctor',
  };
};

// ------------------------------------------------------------------ booking hooks

/** BOOK-1..4: stores who pays; a mutuelle booking gets a transfer to track and an in-app reminder. */
export const afterBooking = async (appointmentId: string, payer: { payerType: PayerType; insurerId: string | null; memberNumber: string | null } | null, opts: { bookedBy: 'patient' | 'doctor'; serviceId?: string | null }) => {
  const feature: FeatureKey = bookingFeatureFor(opts.serviceId);
  await rows(sql`
    UPDATE appointments SET payer_type = ${payer?.payerType ?? null}, insurer_id = ${payer?.insurerId ?? null}, member_number = ${payer?.memberNumber ?? null},
      booked_by = ${opts.bookedBy}, booking_feature_key = ${opts.bookedBy === 'patient' ? feature : null}, updated_at = now()
    WHERE appointment_id = ${appointmentId}`);
  if (payer?.payerType === 'mutuelle') {
    await rows(sql`INSERT INTO appointment_transfers (appointment_id) VALUES (${appointmentId}) ON CONFLICT (appointment_id) DO NOTHING`);
    const [a] = await rows<{ patient_id: string; scheduled_date: string; scheduled_time: string }>(sql`SELECT patient_id, scheduled_date, scheduled_time FROM appointments WHERE appointment_id = ${appointmentId}`);
    if (a) {
      await notify({
        userId: a.patient_id,
        template: 'transfer-reminder',
        data: { date: fmtDate(a.scheduled_date), time: String(a.scheduled_time).slice(0, 5) },
        link: '/patient/appointments',
        dedupeKey: `transfer-booked:${appointmentId}`,
      });
    }
  }
};

/**
 * PAY-14: the doctor confirmed a booking the patient made. Issues the booking service fee (or records
 * why none is due) and messages the patient a link to pay it. Safe to call twice.
 */
export const onAppointmentConfirmed = async (appointmentId: string) => {
  const issued = await db.transaction(async (tx) => {
    const a = await lockAppointment(tx, appointmentId);
    if (!a || a.confirmed_at || a.booking_fee_status !== 'not_required') return null;
    if (!['confirmed', 'in_progress', 'completed'].includes(a.appointment_status)) return null;
    const now = new Date();
    const start = appointmentStart(a.scheduled_date, String(a.scheduled_time));
    const markConfirmed = (status: BookingFeeStatus = 'not_required') =>
      txRows(tx, sql`UPDATE appointments SET confirmed_at = ${ts(now)}::timestamptz, booking_fee_status = ${status}, updated_at = now() WHERE appointment_id = ${appointmentId}`);
    if (a.booked_by !== 'patient' || !a.booking_feature_key || start.getTime() <= now.getTime()) {
      await markConfirmed();
      return null;
    }
    const feature = a.booking_feature_key as FeatureKey;
    const q = await quote(feature, { userId: a.patient_id, userType: 'patient' }, { insurerIds: a.insurer_id ? [a.insurer_id] : [] });
    if (q.listPriceRwf === 0 && q.basis === 'free') {
      await markConfirmed();
      return null;
    }
    if (q.amountRwf === 0) {
      await markConfirmed('waived');
      await txRows(tx, sql`INSERT INTO feature_uses (feature_key, user_id, basis, status, reference, used_at) VALUES (${feature}, ${a.patient_id}, ${q.basis}, 'used', ${appointmentId}, now())`);
      return null;
    }

    // Credits from earlier cancelled bookings pay first (PAY-18).
    const credits = await txRows<{ credit_id: string; amount: string }>(tx, sql`
      SELECT credit_id, amount FROM booking_credits WHERE patient_id = ${a.patient_id} AND used_on IS NULL ORDER BY created_at FOR UPDATE`);
    let creditLeft = q.amountRwf;
    const usedCredits: string[] = [];
    for (const c of credits) {
      if (creditLeft <= 0) break;
      usedCredits.push(c.credit_id);
      creditLeft -= Number(c.amount);
    }
    const creditApplied = Math.min(q.amountRwf, q.amountRwf - Math.max(creditLeft, 0));
    const due = q.amountRwf - creditApplied;
    const hours = q.paymentDeadlineHours ?? 12;
    const deadline = new Date(Math.min(now.getTime() + hours * HOUR, start.getTime()));
    const pay = newPayToken();
    const people0 = await txRows<{ phone_number: string | null }>(tx, sql`SELECT phone_number FROM users WHERE user_id = ${a.patient_id}`);
    const [invoice] = await txRows<{ invoice_id: string; invoice_number: string }>(tx, sql`
      INSERT INTO invoices (patient_id, doctor_id, invoice_number, notes, total_amount, invoice_status, paid_at, invoice_type, payee, appointment_id, facility_id,
        payer_kind, payer_phone, issued_at, due_at, credit_applied, pay_token_hash)
      VALUES (${a.patient_id}, ${a.doctor_id}, ${makeInvoiceNumber('BKF')}, 'IsanoMed booking service fee (not for care)', ${due.toFixed(2)},
        ${due === 0 ? 'paid' : 'pending'}, ${due === 0 ? ts(now) : null}::timestamptz, 'booking_fee', 'isanomed', ${appointmentId}, ${a.facility_id},
        'patient', ${people0[0]?.phone_number ?? null}, ${ts(now)}::timestamptz, ${ts(deadline)}::timestamptz, ${creditApplied > 0 ? creditApplied.toFixed(2) : null}, ${due === 0 ? null : pay.hash})
      RETURNING invoice_id, invoice_number`);
    if (usedCredits.length) {
      await txRows(tx, sql`UPDATE booking_credits SET used_invoice_id = ${invoice.invoice_id}, used_on = now() WHERE credit_id = ANY(${`{${usedCredits.join(',')}}`}::uuid[])`);
    }
    if (due === 0) {
      await txRows(tx, sql`
        INSERT INTO payment_transactions (tx_ref, invoice_id, patient_id, provider, payment_method, amount, currency, status, completed_at, payee_account)
        VALUES (${`credit-${invoice.invoice_id}`}, ${invoice.invoice_id}, ${a.patient_id}, 'credit', 'booking credit', ${creditApplied.toFixed(2)}, ${config.pesapal.currency}, 'completed', now(), 'isanomed')`);
    }
    await txRows(tx, sql`
      UPDATE appointments SET confirmed_at = ${ts(now)}::timestamptz, booking_fee_status = ${due === 0 ? 'paid' : 'awaiting_payment'}, booking_fee_invoice_id = ${invoice.invoice_id},
        payment_deadline_at = ${due === 0 ? null : ts(deadline)}::timestamptz, fee_reminder_sent_at = NULL, updated_at = now()
      WHERE appointment_id = ${appointmentId}`);
    await txRows(tx, sql`
      INSERT INTO feature_uses (feature_key, user_id, basis, invoice_id, status, reference, used_at)
      VALUES (${feature}, ${a.patient_id}, 'paid', ${invoice.invoice_id}, 'used', ${appointmentId}, now())`);
    return due === 0 ? null : { invoiceId: invoice.invoice_id, invoiceNumber: invoice.invoice_number, token: pay.token, due, deadline, a };
  });
  if (!issued) return;
  const who = await people(appointmentId);
  const link = payLink(issued.token);
  await sendBillingMessage({
    kind: 'booking_fee',
    template: 'booking-fee-request',
    data: {
      doctorName: who.doctorName,
      date: fmtDate(issued.a.scheduled_date),
      time: String(issued.a.scheduled_time).slice(0, 5),
      amount: String(issued.due),
      deadline: fmtDateTime(issued.deadline),
      link,
    },
    appointmentId,
    invoiceId: issued.invoiceId,
    phone: who.patientPhone,
    recipient: 'patient',
    inboxUserId: issued.a.patient_id,
    link: '/patient/invoices',
    dedupeKey: `booking-fee:${issued.invoiceId}`,
  });
};

const makeCredit = async (tx: Tx, patientId: string, invoiceId: string, reason: 'patient_cancelled' | 'doctor_cancelled_new_date') => {
  const [paid] = await txRows<{ total: string | null }>(tx, sql`
    SELECT sum(amount) AS total FROM payment_transactions WHERE invoice_id = ${invoiceId} AND status = 'completed'`);
  const amount = Number(paid?.total ?? 0);
  if (amount <= 0) return 0;
  await txRows(tx, sql`
    INSERT INTO booking_credits (patient_id, amount, reason, original_invoice_id) VALUES (${patientId}, ${amount.toFixed(2)}, ${reason}, ${invoiceId})
    ON CONFLICT (original_invoice_id) DO NOTHING`);
  return amount;
};

const paidOnlyByCredit = async (tx: Tx, invoiceId: string) => {
  const [r] = await txRows<{ real: number }>(tx, sql`
    SELECT count(*)::int AS real FROM payment_transactions WHERE invoice_id = ${invoiceId} AND status = 'completed' AND provider <> 'credit'`);
  return Number(r?.real ?? 0) === 0;
};

/**
 * A booking was cancelled (or the patient did not come). PAY-17/18: an unpaid fee is cancelled; a
 * paid fee becomes a choice of refund or new date when the doctor or clinic cancelled, a credit when
 * the patient cancelled at least 24 hours before, and is kept otherwise. Safe to call twice.
 */
export const onAppointmentCancelled = async (appointmentId: string) => {
  const outcome = await db.transaction(async (tx) => {
    const a = await lockAppointment(tx, appointmentId);
    if (!a || !['cancelled', 'no_show'].includes(a.appointment_status)) return null;
    const invoiceId = a.booking_fee_invoice_id;
    if (a.booking_fee_status === 'awaiting_payment') {
      if (invoiceId) {
        await txRows(tx, sql`UPDATE invoices SET invoice_status = 'cancelled', cancelled_at = now(), cancel_reason = 'The visit was cancelled before the fee was paid', updated_at = now()
          WHERE invoice_id = ${invoiceId} AND invoice_status = 'pending'`);
        await txRows(tx, sql`UPDATE feature_uses SET status = 'cancelled' WHERE invoice_id = ${invoiceId}`);
      }
      await txRows(tx, sql`UPDATE appointments SET booking_fee_status = 'cancelled', payment_deadline_at = NULL, updated_at = now() WHERE appointment_id = ${appointmentId}`);
      return null;
    }
    if (a.booking_fee_status !== 'paid' || !invoiceId) return null;
    const byPatient = a.cancelled_by === a.patient_id;
    const start = appointmentStart(a.scheduled_date, String(a.scheduled_time));
    if (a.appointment_status === 'no_show') {
      await txRows(tx, sql`UPDATE appointments SET booking_fee_status = 'kept', updated_at = now() WHERE appointment_id = ${appointmentId}`);
      return null;
    }
    if (byPatient) {
      const early = start.getTime() - new Date(a.updated_at).getTime() >= 24 * HOUR;
      if (early) await makeCredit(tx, a.patient_id, invoiceId, 'patient_cancelled');
      await txRows(tx, sql`UPDATE appointments SET booking_fee_status = ${early ? 'credited' : 'kept'}, updated_at = now() WHERE appointment_id = ${appointmentId}`);
      return null;
    }
    // The doctor or clinic cancelled. A fee paid with a credit simply becomes a credit again.
    if (await paidOnlyByCredit(tx, invoiceId)) {
      await makeCredit(tx, a.patient_id, invoiceId, 'doctor_cancelled_new_date');
      await txRows(tx, sql`UPDATE appointments SET booking_fee_status = 'credited', updated_at = now() WHERE appointment_id = ${appointmentId}`);
      return null;
    }
    await txRows(tx, sql`UPDATE appointments SET booking_fee_status = 'refund_or_new_date', updated_at = now() WHERE appointment_id = ${appointmentId}`);
    return { patientId: a.patient_id, date: a.scheduled_date, time: String(a.scheduled_time).slice(0, 5) };
  });
  if (!outcome) return;
  const who = await people(appointmentId);
  await sendBillingMessage({
    kind: 'booking_fee_choice',
    template: 'booking-fee-choice',
    data: { date: fmtDate(outcome.date), time: outcome.time },
    appointmentId,
    phone: who.patientPhone,
    recipient: 'patient',
    inboxUserId: outcome.patientId,
    link: '/patient/appointments',
    dedupeKey: `booking-fee-choice:${appointmentId}`,
  });
};

/** PAY-18: the patient moved their visit. The first change keeps the fee; later ones need a new fee when the doctor confirms. */
export const onAppointmentMovedByPatient = async (appointmentId: string) => {
  return db.transaction(async (tx) => {
    const a = await lockAppointment(tx, appointmentId);
    if (!a) return null;
    const changes = Number(a.date_changes) + 1;
    const start = appointmentStart(a.scheduled_date, String(a.scheduled_time));
    if (changes > 1 && ['paid', 'waived'].includes(a.booking_fee_status) && a.booked_by === 'patient') {
      await txRows(tx, sql`UPDATE appointments SET date_changes = ${changes}, booking_fee_status = 'not_required', booking_fee_invoice_id = NULL, confirmed_at = NULL, updated_at = now()
        WHERE appointment_id = ${appointmentId}`);
      return { dateChanges: changes, newFeeOnConfirmation: true };
    }
    if (a.booking_fee_status === 'awaiting_payment' && a.payment_deadline_at && start.getTime() < new Date(a.payment_deadline_at).getTime()) {
      await txRows(tx, sql`UPDATE appointments SET payment_deadline_at = ${ts(start)}::timestamptz WHERE appointment_id = ${appointmentId}`);
      if (a.booking_fee_invoice_id) await txRows(tx, sql`UPDATE invoices SET due_at = ${ts(start)}::timestamptz WHERE invoice_id = ${a.booking_fee_invoice_id}`);
    }
    await txRows(tx, sql`UPDATE appointments SET date_changes = ${changes}, updated_at = now() WHERE appointment_id = ${appointmentId}`);
    return { dateChanges: changes, newFeeOnConfirmation: false };
  });
};

/** PAY-18: after the doctor cancelled a paid booking, the patient chooses a refund or a new date (a credit). */
export const chooseAfterDoctorCancelled = async (actor: Actor, appointmentId: string, choice: 'refund' | 'new_date') => {
  const [a] = await rows<ApptRow>(sql`SELECT * FROM appointments WHERE appointment_id = ${appointmentId}`);
  if (!a) throw new NotFoundError('Appointment');
  await assertCan(actor, 'booking.act', a.patient_id, { message: 'Appointment not found' });
  if (a.booking_fee_status !== 'refund_or_new_date' || !a.booking_fee_invoice_id) throw new ConflictError('There is no booking fee to refund or carry over for this visit');
  const invoiceId = a.booking_fee_invoice_id;
  if (choice === 'refund') {
    const [paid] = await rows<{ total: string | null }>(sql`SELECT sum(amount) AS total FROM payment_transactions WHERE invoice_id = ${invoiceId} AND status = 'completed' AND provider <> 'credit'`);
    const refund = await requestRefund({ userId: actor.userId }, invoiceId, {
      amount: Number(paid?.total ?? 0),
      reason: 'The doctor cancelled the visit; the patient chose a refund of the booking service fee (PAY-18).',
    });
    await rows(sql`UPDATE appointments SET booking_fee_status = 'refund_requested', updated_at = now() WHERE appointment_id = ${appointmentId}`);
    return { bookingFeeStatus: 'refund_requested' as const, refundId: refund.refundId, creditRwf: 0 };
  }
  const credit = await db.transaction(async (tx) => {
    const amount = await makeCredit(tx, a.patient_id, invoiceId, 'doctor_cancelled_new_date');
    await txRows(tx, sql`UPDATE appointments SET booking_fee_status = 'credited', updated_at = now() WHERE appointment_id = ${appointmentId}`);
    return amount;
  });
  return { bookingFeeStatus: 'credited' as const, refundId: null, creditRwf: credit };
};

// ------------------------------------------------------------------ status for apps and the schedule

export interface BillingStatus {
  payerType: PayerType | null;
  insurer: { insurerId: string; name: string } | null;
  memberNumber: string | null;
  transfer: { status: TransferStatus; issuingFacility: string | null; receivedOn: string | null; hasNote: boolean } | null;
  bookingFee: {
    status: BookingFeeStatus;
    invoiceId: string | null;
    invoiceNumber: string | null;
    amountRwf: number | null;
    creditAppliedRwf: number | null;
    deadline: string | null;
    receivedBy: 'IsanoMed';
  };
  /** PAY-14: final once the booking service fee is paid (or none is due). */
  bookingFinal: boolean;
  freeDateChangesLeft: number;
  clinicInvoice: { invoiceId: string; invoiceNumber: string; status: string; amountRwf: number; paymentWay: string | null; payerKind: string | null } | null;
}

/** BOOK-5: payer, transfer and fee status per appointment (for the doctor's schedule and the patient's list). */
export const billingStatusFor = async (appointmentIds: string[]): Promise<Map<string, BillingStatus>> => {
  const out = new Map<string, BillingStatus>();
  if (!appointmentIds.length) return out;
  try {
    const list = `{${appointmentIds.join(',')}}`;
    const found = await rows<Record<string, unknown>>(sql`
      SELECT a.appointment_id, a.appointment_status, a.payer_type, a.insurer_id, ins.name AS insurer_name, a.member_number, a.booking_fee_status, a.booking_fee_invoice_id,
             a.payment_deadline_at, a.date_changes, a.booked_by,
             bf.invoice_number AS fee_number, bf.total_amount AS fee_amount, bf.credit_applied AS fee_credit,
             t.status AS transfer_status, t.issuing_facility, t.received_on, t.file_id,
             ci.invoice_id AS ci_id, ci.invoice_number AS ci_number, ci.invoice_status AS ci_status, ci.total_amount AS ci_amount, ci.payment_way AS ci_way, ci.payer_kind AS ci_payer
      FROM appointments a
      LEFT JOIN insurers ins ON ins.insurer_id = a.insurer_id
      LEFT JOIN invoices bf ON bf.invoice_id = a.booking_fee_invoice_id
      LEFT JOIN appointment_transfers t ON t.appointment_id = a.appointment_id
      LEFT JOIN LATERAL (
        SELECT * FROM invoices i WHERE i.appointment_id = a.appointment_id AND i.invoice_type = 'consultation' AND i.invoice_status IN ('pending', 'paid')
        ORDER BY i.created_at DESC LIMIT 1) ci ON true
      WHERE a.appointment_id = ANY(${list}::uuid[])`);
    for (const r of found) {
      const status = r.booking_fee_status as BookingFeeStatus;
      out.set(String(r.appointment_id), {
        payerType: (r.payer_type as PayerType) ?? null,
        insurer: r.insurer_id ? { insurerId: String(r.insurer_id), name: String(r.insurer_name ?? '') } : null,
        memberNumber: (r.member_number as string) ?? null,
        transfer: r.transfer_status
          ? { status: r.transfer_status as TransferStatus, issuingFacility: (r.issuing_facility as string) ?? null, receivedOn: r.received_on ? String(r.received_on).slice(0, 10) : null, hasNote: Boolean(r.file_id) }
          : null,
        bookingFee: {
          status,
          invoiceId: (r.booking_fee_invoice_id as string) ?? null,
          invoiceNumber: (r.fee_number as string) ?? null,
          amountRwf: num(r.fee_amount),
          creditAppliedRwf: num(r.fee_credit),
          deadline: iso(r.payment_deadline_at),
          receivedBy: 'IsanoMed',
        },
        bookingFinal: ['paid', 'waived', 'not_required'].includes(status) && !['cancelled', 'no_show'].includes(String(r.appointment_status)),
        freeDateChangesLeft: r.booked_by === 'patient' ? Math.max(0, 1 - Number(r.date_changes ?? 0)) : 0,
        clinicInvoice: r.ci_id
          ? { invoiceId: String(r.ci_id), invoiceNumber: String(r.ci_number), status: String(r.ci_status), amountRwf: Number(r.ci_amount), paymentWay: (r.ci_way as string) ?? null, payerKind: (r.ci_payer as string) ?? null }
          : null,
      });
    }
  } catch (error) {
    // Before migration 0036 the columns do not exist; lists still work without billing details.
    logger.warn('Billing status unavailable', { error: (error as Error).message });
  }
  return out;
};

// ------------------------------------------------------------------ transfer (BOOK-5)

const transferAppointment = async (actor: Actor, appointmentId: string) => {
  const [a] = await rows<ApptRow>(sql`SELECT * FROM appointments WHERE appointment_id = ${appointmentId}`);
  if (!a) throw new NotFoundError('Appointment');
  if (actor.userType === 'patient') {
    await assertCan(actor, 'booking.act', a.patient_id, { message: 'Appointment not found' });
    return { a, by: 'patient' as const };
  }
  if (actor.userType === 'doctor') {
    const [mine] = await rows(sql`SELECT 1 FROM doctors WHERE doctor_id = ${a.doctor_id} AND user_id = ${actor.userId}`);
    if (!mine) throw new AuthorizationError('Only the patient’s doctor or the clinic can change this transfer');
    return { a, by: 'clinic' as const };
  }
  const clinic = await clinicOf(a.doctor_id, a.facility_id);
  if (!clinic) throw new AuthorizationError('Only the patient’s doctor or the clinic can change this transfer');
  await assertFacilityRole(actor, clinic.facility_id, ['facility_admin', 'receptionist', 'nurse']);
  return { a, by: 'clinic' as const };
};

export const transferSchema = z
  .object({
    status: z.enum(['not_requested', 'requested', 'received']),
    issuingFacility: z.string().trim().min(2).max(200).optional(),
    receivedOn: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Use YYYY-MM-DD').optional(),
  })
  .strict();

export const getTransfer = async (actor: Actor, appointmentId: string) => {
  const { a } = await transferAppointment(actor, appointmentId);
  const status = (await billingStatusFor([appointmentId])).get(appointmentId);
  if (a.payer_type !== 'mutuelle' || !status?.transfer) throw new NotFoundError('Transfer');
  return { appointmentId, ...status.transfer, reminder: TRANSFER_REMINDER };
};

/** BOOK-5: the patient says they requested or received the transfer; the doctor or clinic can mark it received. */
export const updateTransfer = async (actor: Actor, appointmentId: string, input: z.infer<typeof transferSchema>, fileId?: string | null) => {
  const { a } = await transferAppointment(actor, appointmentId);
  if (a.payer_type !== 'mutuelle') throw new ValidationError('Only mutuelle bookings have a transfer');
  const receivedOn = input.status === 'received' ? input.receivedOn ?? new Date().toISOString().slice(0, 10) : null;
  await rows(sql`
    INSERT INTO appointment_transfers (appointment_id, status, issuing_facility, file_id, received_on, updated_by, updated_at)
    VALUES (${appointmentId}, ${input.status}, ${input.issuingFacility ?? null}, ${fileId ?? null}, ${receivedOn}, ${actor.userId}, now())
    ON CONFLICT (appointment_id) DO UPDATE SET status = EXCLUDED.status, issuing_facility = coalesce(EXCLUDED.issuing_facility, appointment_transfers.issuing_facility),
      file_id = coalesce(EXCLUDED.file_id, appointment_transfers.file_id), received_on = EXCLUDED.received_on, updated_by = EXCLUDED.updated_by, updated_at = now()`);
  return getTransfer(actor, appointmentId);
};

// ------------------------------------------------------------------ the payment panel (PAY-1..9)

export const paymentWaySchema = z
  .object({
    payerKind: z.enum(['patient', 'other']),
    payerName: z.string().trim().min(2, 'Enter the payer’s name').max(200).optional(),
    payerPhone: z.string().trim().min(9, 'Enter the payer’s telephone').max(20).optional(),
    /**
     * "registered": the patient pays from the telephone on their account. The doctor never sees or types the
     * full number (the panel shows it masked); only for payerKind "patient", and without payerPhone.
     */
    payerPhoneSource: z.enum(['registered', 'entered']).optional(),
    /** PAY-5: someone other than the patient is named only with the patient's agreement. */
    payerAgreedByPatient: z.boolean().optional(),
    paymentWay: z.enum(PAYMENT_WAYS),
  })
  .strict();
export type PaymentWayInput = z.infer<typeof paymentWaySchema>;

const doctorAppointment = async (actor: Actor, appointmentId: string) => {
  const [a] = await rows<ApptRow & { doctor_user_id: string }>(sql`
    SELECT a.*, d.user_id AS doctor_user_id FROM appointments a JOIN doctors d ON d.doctor_id = a.doctor_id WHERE a.appointment_id = ${appointmentId}`);
  if (!a) throw new NotFoundError('Appointment');
  if (actor.userType !== 'doctor' || a.doctor_user_id !== actor.userId) throw new AuthorizationError('Only the doctor of this visit records how it is paid');
  await assertCan(actor, 'billing.record_payer', a.patient_id);
  return a;
};

const presentClinicInvoice = (r: Record<string, unknown>) => ({
  invoiceId: String(r.invoice_id),
  invoiceNumber: String(r.invoice_number),
  status: String(r.invoice_status),
  amountRwf: Number(r.total_amount),
  payee: 'clinic' as const,
  payerKind: (r.payer_kind as string) ?? null,
  payerName: (r.payer_name as string) ?? null,
  payerPhone: maskPhone((r.payer_phone as string) ?? null),
  paymentWay: (r.payment_way as string) ?? null,
  issuedAt: iso(r.issued_at),
  paidAt: iso(r.paid_at),
  cancelledAt: iso(r.cancelled_at),
  cancelReason: (r.cancel_reason as string) ?? null,
  replacesInvoiceId: (r.replaces_invoice_id as string) ?? null,
});

const clinicReadiness = (clinic: Clinic | null) => ({
  facilityId: clinic?.facility_id ?? null,
  name: clinic?.name ?? null,
  merchantAccount: clinic?.merchant_account_ref ? { status: clinic.merchant_status } : null,
  bankAccount: clinic?.bank_account_number ? { bankName: clinic.bank_name, accountName: clinic.bank_account_name } : null,
  paymentWays: PAYMENT_WAYS.map((way) => ({
    way,
    label: PAYMENT_WAY_LABEL[way],
    available: way === 'bank_transfer' ? Boolean(clinic?.bank_account_number) : Boolean(clinic?.merchant_account_ref),
  })),
});

/** The payment panel of a visit: kept apart from the clinical record. */
export const getPaymentPanel = async (actor: Actor, appointmentId: string) => {
  const a = await doctorAppointment(actor, appointmentId);
  const clinic = await clinicOf(a.doctor_id, a.facility_id);
  const who = await people(appointmentId);
  const invoicesFound = await rows<Record<string, unknown>>(sql`
    SELECT * FROM invoices WHERE appointment_id = ${appointmentId} AND invoice_type = 'consultation' ORDER BY created_at DESC`);
  const current = invoicesFound.find((i) => ['pending', 'paid'].includes(String(i.invoice_status)));
  const messages = current
    ? await rows<Record<string, unknown>>(sql`
        SELECT m.kind, m.recipient, m.phone_masked, m.created_at, d.status AS delivery_status, d.attempts, d.detail
        FROM billing_messages m LEFT JOIN notification_deliveries d ON d.delivery_id = m.delivery_id
        WHERE m.invoice_id = ${String(current.invoice_id)} ORDER BY m.created_at`)
    : [];
  return {
    appointmentId,
    visit: { date: a.scheduled_date, time: String(a.scheduled_time).slice(0, 5), status: a.appointment_status },
    patient: { name: who.patientName, registeredPhone: maskPhone(who.patientPhone), registeredPhoneOnFile: Boolean(who.patientPhone) },
    consultationFeeRwf: Number(a.consultation_fee),
    clinic: clinicReadiness(clinic),
    current: current ? presentClinicInvoice(current) : null,
    canChange: !current || current.invoice_status === 'pending',
    history: invoicesFound.filter((i) => i !== current).map(presentClinicInvoice),
    messages: messages.map((m) => ({ kind: m.kind, recipient: m.recipient, phone: m.phone_masked, sentAt: iso(m.created_at), deliveryStatus: m.delivery_status ?? null, attempts: num(m.attempts) })),
    rules: {
      invoiceCovers: 'consultation only (PAY-10)',
      cardDetails: 'Choose "card" only. The payer types the card details on Pesapal’s page, opened from the message.',
      mobileMoney: 'The payer approves the request on their own phone. Never ask for a PIN.',
      bankTransfer: 'The invoice shows the clinic’s account and a reference. The clinic marks it paid when the money arrives.',
    },
  };
};

/**
 * PAY-1, 4, 5, 9: saves who pays and how; creates the clinic's invoice and messages it at once to
 * the patient or the named payer. A correction before payment cancels the old invoice and sends a new one.
 */
export const recordPaymentWay = async (actor: Actor, appointmentId: string, body: unknown) => {
  assertNoCardData(body);
  const input = paymentWaySchema.parse(body);
  const a = await doctorAppointment(actor, appointmentId);
  if (['cancelled', 'no_show'].includes(a.appointment_status)) throw new ValidationError('No clinic invoice is made for a visit that was cancelled or missed');
  if (!['confirmed', 'in_progress', 'completed', 'rescheduled', 'scheduled'].includes(a.appointment_status)) throw new ValidationError('This visit cannot be invoiced');
  const amount = Number(a.consultation_fee);
  if (!(amount > 0)) throw new ValidationError('No consultation fee is set for this visit');
  if (!Number.isInteger(amount)) throw new ValidationError('The consultation fee must be in whole francs');
  const clinic = await clinicOf(a.doctor_id, a.facility_id);
  if (!clinic) throw new ValidationError('Your clinic is not set up in IsanoMed yet, so it cannot send an invoice');
  if (input.paymentWay === 'bank_transfer' && !clinic.bank_account_number) throw new ValidationError('The clinic has no bank account set up for transfers. Choose another way or ask the clinic to add one.');
  if (input.paymentWay !== 'bank_transfer' && !clinic.merchant_account_ref) throw new ValidationError('The clinic has no merchant account for card or mobile money yet. Choose bank transfer or ask the clinic to add one.');

  const who = await people(appointmentId);
  const useRegistered = input.payerPhoneSource === 'registered';
  if (useRegistered && input.payerKind !== 'patient') {
    throw new ValidationError('The registered telephone is the patient’s own: enter the payer’s telephone', [{ field: 'payerPhoneSource', message: 'Only when the patient pays' }]);
  }
  if (useRegistered && input.payerPhone) {
    throw new ValidationError('Send either the registered telephone or a typed one, not both', [{ field: 'payerPhone', message: 'Leave empty to use the registered telephone' }]);
  }
  if (useRegistered && !who.patientPhone) {
    throw new ValidationError('The patient has no telephone on file: enter the number they will pay from', [{ field: 'payerPhone', message: 'Enter the payer’s telephone' }]);
  }
  if (!useRegistered && !input.payerPhone) {
    throw new ValidationError('Enter the payer’s telephone', [{ field: 'payerPhone', message: 'Enter the payer’s telephone' }]);
  }
  const rawPhone = useRegistered ? who.patientPhone! : input.payerPhone!;
  let phone: string;
  if (input.paymentWay === 'mtn_momo' || input.paymentWay === 'airtel_money') {
    const check = checkPayerPhone(rawPhone, input.paymentWay);
    if (!check.ok) throw new ValidationError((check as { message: string }).message, [{ field: 'payerPhone', message: (check as { message: string }).message }]);
    phone = (check as { e164: string }).e164;
  } else {
    const e164 = normalizeRwandaMobile(rawPhone);
    if (!e164) throw new ValidationError(useRegistered ? 'The registered telephone is not a Rwandan mobile number: enter the number they will pay from' : 'Enter a Rwandan mobile number, for example 078 123 4567', [{ field: 'payerPhone', message: 'Enter a Rwandan mobile number' }]);
    phone = e164;
  }
  if (input.payerKind === 'other') {
    if (!input.payerName) throw new ValidationError('Enter the name of the person who pays', [{ field: 'payerName', message: 'Enter the payer’s name' }]);
    if (input.payerAgreedByPatient !== true) {
      throw new ValidationError('Someone else can be named as payer only with the patient’s agreement', [{ field: 'payerAgreedByPatient', message: 'Confirm the patient agrees' }]);
    }
  }

  const pay = newPayToken();
  const created = await db.transaction(async (tx) => {
    await lockAppointment(tx, appointmentId);
    const [existing] = await txRows<Record<string, unknown>>(tx, sql`
      SELECT * FROM invoices WHERE appointment_id = ${appointmentId} AND invoice_type = 'consultation' AND invoice_status IN ('pending', 'paid')
      ORDER BY created_at DESC LIMIT 1 FOR UPDATE`);
    if (existing?.invoice_status === 'paid') throw new ConflictError('This invoice is already paid and can no longer be changed');
    if (existing) {
      const [busy] = await txRows(tx, sql`SELECT 1 FROM payment_transactions WHERE invoice_id = ${String(existing.invoice_id)} AND status = 'pending' AND created_at > now() - interval '15 minutes'`);
      if (busy) throw new ConflictError('A payment for this invoice is in progress. Wait a few minutes before changing it.');
      await txRows(tx, sql`UPDATE invoices SET invoice_status = 'cancelled', cancelled_at = now(), cancel_reason = 'Corrected by the doctor: a new invoice was sent', pay_token_hash = NULL, updated_at = now()
        WHERE invoice_id = ${String(existing.invoice_id)}`);
    }
    const now = new Date();
    const [invoice] = await txRows<Record<string, unknown>>(tx, sql`
      INSERT INTO invoices (patient_id, doctor_id, invoice_number, notes, total_amount, invoice_status, invoice_type, payee, appointment_id, facility_id,
        payer_kind, payer_name, payer_phone, payer_agreed_by_patient, payment_way, recorded_by, issued_at, due_at, replaces_invoice_id, pay_token_hash)
      VALUES (${a.patient_id}, ${a.doctor_id}, ${makeInvoiceNumber('CLN')}, 'Consultation', ${amount.toFixed(2)}, 'pending', 'consultation', 'clinic', ${appointmentId}, ${clinic.facility_id},
        ${input.payerKind}, ${input.payerKind === 'other' ? input.payerName! : who.patientName}, ${phone}, ${input.payerKind === 'other' ? true : null}, ${input.paymentWay}, ${actor.userId},
        ${ts(now)}::timestamptz, ${ts(new Date(now.getTime() + 7 * 24 * HOUR))}::timestamptz, ${(existing?.invoice_id as string) ?? null}, ${pay.hash})
      RETURNING *`);
    return { invoice, replaced: (existing?.invoice_id as string) ?? null };
  });

  const invoiceId = String(created.invoice.invoice_id);
  const sent = await sendBillingMessage({
    kind: created.replaced ? 'clinic_invoice_corrected' : 'clinic_invoice',
    template: 'clinic-invoice',
    data: {
      invoiceNumber: String(created.invoice.invoice_number),
      facilityName: clinic.name,
      patientName: who.patientName,
      date: fmtDate(a.scheduled_date),
      amount: String(amount),
      paymentWay: PAYMENT_WAY_LABEL[input.paymentWay],
      link: payLink(pay.token),
    },
    appointmentId,
    invoiceId,
    phone,
    recipient: input.payerKind === 'patient' ? 'patient' : 'payer',
    // The patient always sees their own bill in the app, whoever pays it.
    inboxUserId: a.patient_id,
    link: '/patient/invoices',
    dedupeKey: `clinic-invoice:${invoiceId}`,
  });
  return { invoice: presentClinicInvoice(created.invoice), replacedInvoiceId: created.replaced, message: { deliveryId: sent.deliveryId, to: maskPhone(phone) } };
};

// ------------------------------------------------------------------ clinic side

/** Clinic billing staff: their clinic's invoices, with the payer's name only (no clinical detail). */
export const listClinicInvoices = async (actor: Actor, facilityId: string, filters: { status?: string; limit?: number } = {}) => {
  await assertFacilityRole(actor, facilityId, ['facility_admin', 'receptionist']);
  const status = filters.status && ['pending', 'paid', 'cancelled', 'refunded'].includes(filters.status) ? filters.status : null;
  const found = await rows<Record<string, unknown>>(sql`
    SELECT i.*, up.first_name, up.last_name, a.scheduled_date
    FROM invoices i LEFT JOIN user_profiles up ON up.user_id = i.patient_id LEFT JOIN appointments a ON a.appointment_id = i.appointment_id
    WHERE i.facility_id = ${facilityId} AND i.invoice_type = 'consultation' AND (${status}::text IS NULL OR i.invoice_status::text = ${status})
    ORDER BY i.created_at DESC LIMIT ${Math.min(Math.max(filters.limit ?? 100, 1), 500)}`);
  return found.map((r) => ({
    ...presentClinicInvoice(r),
    patientName: [r.first_name, r.last_name].filter(Boolean).join(' '),
    visitDate: r.scheduled_date ? String(r.scheduled_date).slice(0, 10) : null,
    bankReference: (r.bank_reference as string) ?? null,
  }));
};

export const markPaidSchema = z
  .object({
    bankReference: z.string().trim().min(3, 'Enter the bank’s reference').max(100),
    paidOn: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Use YYYY-MM-DD').optional(),
  })
  .strict();

/** PAY-8: the clinic marks a bank transfer as paid when the money has arrived in its account. */
export const markBankTransferPaid = async (actor: Actor, facilityId: string, invoiceId: string, body: unknown) => {
  assertNoCardData(body);
  const input = markPaidSchema.parse(body);
  await assertFacilityRole(actor, facilityId, ['facility_admin', 'receptionist']);
  const done = await db.transaction(async (tx) => {
    const [inv] = await txRows<Record<string, unknown>>(tx, sql`SELECT * FROM invoices WHERE invoice_id = ${invoiceId} AND facility_id = ${facilityId} FOR UPDATE`);
    if (!inv) throw new NotFoundError('Invoice');
    if (inv.payment_way !== 'bank_transfer') throw new ValidationError('Only invoices paid by bank transfer are marked paid by the clinic');
    if (inv.invoice_status !== 'pending') throw new ConflictError(`This invoice is ${String(inv.invoice_status)}`);
    const paidAt = input.paidOn ? new Date(`${input.paidOn}T12:00:00+02:00`) : new Date();
    const [clinic] = await txRows<{ bank_account_number: string | null }>(tx, sql`SELECT bank_account_number FROM facilities WHERE facility_id = ${facilityId}`);
    await txRows(tx, sql`
      INSERT INTO payment_transactions (tx_ref, invoice_id, patient_id, provider, payment_method, confirmation_code, amount, currency, status, completed_at, payee_account)
      VALUES (${`bank-${invoiceId}`}, ${invoiceId}, ${String(inv.patient_id)}, 'bank_transfer', 'bank transfer', ${input.bankReference}, ${String(inv.total_amount)}, ${config.pesapal.currency},
        'completed', ${ts(paidAt)}::timestamptz, ${`clinic:${facilityId}:bank:${clinic?.bank_account_number ?? 'unknown'}`})`);
    const [updated] = await txRows<Record<string, unknown>>(tx, sql`
      UPDATE invoices SET invoice_status = 'paid', paid_at = ${ts(paidAt)}::timestamptz, marked_paid_by = ${actor.userId}, bank_reference = ${input.bankReference}, pay_token_hash = NULL, updated_at = now()
      WHERE invoice_id = ${invoiceId} RETURNING *`);
    return updated;
  });
  return presentClinicInvoice(done);
};

export const paymentAccountsSchema = z
  .object({
    merchantAccountRef: z.string().trim().min(3).max(120).nullable().optional(),
    bankName: z.string().trim().min(2).max(120).nullable().optional(),
    bankAccountName: z.string().trim().min(2).max(200).nullable().optional(),
    bankAccountNumber: z.string().trim().regex(/^[0-9A-Za-z -]{5,40}$/, 'Use the account number as the bank writes it').nullable().optional(),
    bankBranch: z.string().trim().min(2).max(120).nullable().optional(),
    rssbAgreement: z.boolean().nullable().optional(),
    /** Platform admins only: the merchant account was checked with Pesapal. */
    merchantStatus: z.enum(['pending', 'verified', 'rejected']).optional(),
  })
  .strict();

const presentAccounts = (f: Record<string, unknown>) => ({
  facilityId: String(f.facility_id),
  name: String(f.name),
  merchantProvider: (f.merchant_provider as string) ?? null,
  merchantAccountRef: (f.merchant_account_ref as string) ?? null,
  merchantStatus: String(f.merchant_status),
  merchantVerifiedAt: iso(f.merchant_verified_at),
  bankName: (f.bank_name as string) ?? null,
  bankAccountName: (f.bank_account_name as string) ?? null,
  bankAccountNumber: (f.bank_account_number as string) ?? null,
  bankBranch: (f.bank_branch as string) ?? null,
  rssbAgreement: (f.rssb_agreement as boolean | null) ?? null,
  updatedAt: iso(f.payment_accounts_updated_at),
});

export const getPaymentAccounts = async (actor: Actor, facilityId: string) => {
  if (!['admin', 'super_admin'].includes(actor.userType)) await assertFacilityRole(actor, facilityId, ['facility_admin', 'receptionist']);
  const [f] = await rows<Record<string, unknown>>(sql`SELECT * FROM facilities WHERE facility_id = ${facilityId}`);
  if (!f) throw new NotFoundError('Facility');
  return presentAccounts(f);
};

/** The clinic's merchant and bank accounts. A changed merchant account must be checked again by a platform admin. */
export const setPaymentAccounts = async (actor: Actor, facilityId: string, body: unknown) => {
  assertNoCardData(body);
  const input = paymentAccountsSchema.parse(body);
  const platform = ['admin', 'super_admin'].includes(actor.userType);
  if (!platform) await assertFacilityRole(actor, facilityId, ['facility_admin']);
  if (input.merchantStatus && !platform) throw new AuthorizationError('Only IsanoMed administrators confirm a merchant account');
  const [f] = await rows<Record<string, unknown>>(sql`SELECT * FROM facilities WHERE facility_id = ${facilityId}`);
  if (!f) throw new NotFoundError('Facility');
  const pick = <T>(v: T | undefined, current: unknown) => (v === undefined ? (current as T) : v);
  const merchantRef = pick(input.merchantAccountRef, f.merchant_account_ref);
  const merchantChanged = merchantRef !== f.merchant_account_ref;
  let merchantStatus = String(f.merchant_status);
  if (!merchantRef) merchantStatus = 'not_set';
  else if (input.merchantStatus) merchantStatus = input.merchantStatus;
  else if (merchantChanged) merchantStatus = 'pending';
  const verified = merchantStatus === 'verified' && (input.merchantStatus === 'verified');
  const [updated] = await rows<Record<string, unknown>>(sql`
    UPDATE facilities SET
      merchant_provider = ${merchantRef ? 'pesapal' : null}, merchant_account_ref = ${merchantRef ?? null}, merchant_status = ${merchantStatus},
      merchant_verified_by = ${verified ? actor.userId : merchantChanged ? null : (f.merchant_verified_by as string) ?? null},
      merchant_verified_at = ${verified ? ts(new Date()) : merchantChanged ? null : (f.merchant_verified_at as string) ?? null}::timestamptz,
      bank_name = ${pick(input.bankName, f.bank_name) ?? null}, bank_account_name = ${pick(input.bankAccountName, f.bank_account_name) ?? null},
      bank_account_number = ${pick(input.bankAccountNumber, f.bank_account_number) ?? null}, bank_branch = ${pick(input.bankBranch, f.bank_branch) ?? null},
      rssb_agreement = ${pick(input.rssbAgreement, f.rssb_agreement) ?? null},
      payment_accounts_updated_by = ${actor.userId}, payment_accounts_updated_at = now(), updated_at = now()
    WHERE facility_id = ${facilityId} RETURNING *`);
  return presentAccounts(updated);
};

// ------------------------------------------------------------------ the pay link (no account needed)

interface PayLinkInvoice {
  invoice_id: string;
  invoice_number: string;
  invoice_type: string;
  invoice_status: string;
  total_amount: string;
  payee: string;
  payment_way: string | null;
  payer_name: string | null;
  payer_phone: string | null;
  patient_id: string;
  facility_id: string | null;
  due_at: string | null;
  appointment_id: string | null;
  clinic_name: string | null;
  bank_name: string | null;
  bank_account_name: string | null;
  bank_account_number: string | null;
  bank_branch: string | null;
  scheduled_date: string | null;
  first_name: string | null;
  last_name: string | null;
}

export const findByPayToken = async (token: string): Promise<PayLinkInvoice> => {
  if (!/^[A-Za-z0-9_-]{16,64}$/.test(token)) throw new NotFoundError('Invoice');
  const [inv] = await rows<PayLinkInvoice>(sql`
    SELECT i.invoice_id, i.invoice_number, i.invoice_type, i.invoice_status, i.total_amount, i.payee, i.payment_way, i.payer_name, i.payer_phone, i.patient_id,
           i.facility_id, i.due_at, i.appointment_id, f.name AS clinic_name, f.bank_name, f.bank_account_name, f.bank_account_number, f.bank_branch,
           a.scheduled_date, up.first_name, up.last_name
    FROM invoices i LEFT JOIN facilities f ON f.facility_id = i.facility_id LEFT JOIN appointments a ON a.appointment_id = i.appointment_id
    LEFT JOIN user_profiles up ON up.user_id = i.patient_id
    WHERE i.pay_token_hash = ${hashToken(token)}`);
  if (!inv) throw new NotFoundError('Invoice');
  return inv;
};

/** What the pay page shows: who is paid, how much, and how. No symptoms, diagnosis or specialty (PAY-2). */
export const payLinkView = async (token: string, options: { checkout: boolean; demo: boolean; mobileMoney: { operator: string; available: boolean }[] }) => {
  const inv = await findByPayToken(token);
  const way = (inv.payment_way as PaymentWay | null) ?? null;
  return {
    invoiceNumber: inv.invoice_number,
    kind: inv.invoice_type === 'booking_fee' ? 'booking_service_fee' : inv.invoice_type === 'feature' ? 'isanomed_service' : 'consultation',
    receivedBy: inv.payee === 'isanomed' ? 'IsanoMed' : inv.clinic_name ?? 'the clinic',
    patientName: [inv.first_name, inv.last_name].filter(Boolean).join(' '),
    visitDate: inv.scheduled_date ? String(inv.scheduled_date).slice(0, 10) : null,
    amount: { amount: Number(inv.total_amount), currency: config.pesapal.currency },
    status: inv.invoice_status,
    dueAt: iso(inv.due_at),
    paymentWay: way,
    bankTransfer:
      way === 'bank_transfer'
        ? { bankName: inv.bank_name, accountName: inv.bank_account_name, accountNumber: inv.bank_account_number, branch: inv.bank_branch, reference: inv.invoice_number }
        : null,
    options: inv.invoice_status === 'pending' && way !== 'bank_transfer' ? options : { checkout: false, demo: false, mobileMoney: [] },
    notes: [
      inv.invoice_type === 'booking_fee' ? BOOKING_FEE_WORDING : null,
      OPERATOR_CHARGES,
      NEVER_SHARE,
      'Card details are typed only on Pesapal’s secure page. Mobile money is approved on your own phone.',
    ].filter(Boolean),
  };
};

export const payLinkActor = (inv: PayLinkInvoice) => ({ userId: inv.patient_id, userType: 'patient' });
export const payLinkPayer = (inv: PayLinkInvoice) => ({ phone: inv.payer_phone, name: inv.payer_name });

// ------------------------------------------------------------------ the sweeper (PAY-17, BOOK-4, PAY-3)

const reminderLeadMs = (confirmedAt: Date, deadline: Date) => Math.min(3 * HOUR, (deadline.getTime() - confirmedAt.getTime()) / 2);

/**
 * Runs every minute: one booking fee reminder; release of unpaid slots; transfer reminders until the
 * transfer is received; receipts; clinic invoice reminders; and catching up on confirmations and
 * cancellations made outside the doctor's own screens (front desk, queue). Every step is safe to repeat.
 */
export const runBillingSweep = async (now: Date = new Date()) => {
  const result = { confirmed: 0, cancelled: 0, feeReminders: 0, released: 0, transferReminders: 0, receipts: 0, clinicReminders: 0 };

  // Confirmations and cancellations made elsewhere.
  const toConfirm = await rows<{ appointment_id: string }>(sql`
    SELECT appointment_id FROM appointments WHERE booking_fee_status = 'not_required' AND confirmed_at IS NULL AND booked_by = 'patient'
      AND booking_feature_key IS NOT NULL AND appointment_status IN ('confirmed', 'in_progress', 'completed') LIMIT 200`);
  for (const r of toConfirm) {
    await onAppointmentConfirmed(r.appointment_id);
    result.confirmed += 1;
  }
  const toCancel = await rows<{ appointment_id: string }>(sql`
    SELECT appointment_id FROM appointments WHERE booking_fee_status IN ('awaiting_payment', 'paid') AND appointment_status IN ('cancelled', 'no_show') LIMIT 200`);
  for (const r of toCancel) {
    await onAppointmentCancelled(r.appointment_id);
    result.cancelled += 1;
  }

  // PAY-17: one reminder before the deadline.
  const due = await rows<ApptRow>(sql`
    SELECT * FROM appointments WHERE booking_fee_status = 'awaiting_payment' AND fee_reminder_sent_at IS NULL AND payment_deadline_at > ${ts(now)}::timestamptz LIMIT 500`);
  for (const a of due) {
    const deadline = new Date(a.payment_deadline_at!);
    const confirmed = new Date(a.confirmed_at ?? a.updated_at);
    if (now.getTime() < deadline.getTime() - reminderLeadMs(confirmed, deadline)) continue;
    const [claimed] = await rows(sql`UPDATE appointments SET fee_reminder_sent_at = now() WHERE appointment_id = ${a.appointment_id} AND fee_reminder_sent_at IS NULL RETURNING 1`);
    if (!claimed || !a.booking_fee_invoice_id) continue;
    const pay = newPayToken();
    const [inv] = await rows<{ total_amount: string }>(sql`UPDATE invoices SET pay_token_hash = ${pay.hash} WHERE invoice_id = ${a.booking_fee_invoice_id} AND invoice_status = 'pending' RETURNING total_amount`);
    if (!inv) continue;
    const who = await people(a.appointment_id);
    await sendBillingMessage({
      kind: 'booking_fee_reminder',
      template: 'booking-fee-reminder',
      data: { date: fmtDate(a.scheduled_date), time: String(a.scheduled_time).slice(0, 5), amount: String(Number(inv.total_amount)), deadline: fmtDateTime(deadline), link: payLink(pay.token) },
      appointmentId: a.appointment_id,
      invoiceId: a.booking_fee_invoice_id,
      phone: who.patientPhone,
      recipient: 'patient',
      inboxUserId: a.patient_id,
      link: '/patient/invoices',
      dedupeKey: `booking-fee-reminder:${a.booking_fee_invoice_id}`,
    });
    result.feeReminders += 1;
  }

  // PAY-17: release slots whose fee was not paid in time.
  const late = await rows<{ appointment_id: string }>(sql`
    SELECT appointment_id FROM appointments WHERE booking_fee_status = 'awaiting_payment' AND payment_deadline_at <= ${ts(now)}::timestamptz LIMIT 500`);
  for (const r of late) {
    const released = await db.transaction(async (tx) => {
      const a = await lockAppointment(tx, r.appointment_id);
      if (!a || a.booking_fee_status !== 'awaiting_payment' || !a.payment_deadline_at || new Date(a.payment_deadline_at).getTime() > now.getTime()) return null;
      // Paid at the last moment: the payment wins.
      if (a.booking_fee_invoice_id) {
        const [inv] = await txRows<{ invoice_status: string }>(tx, sql`SELECT invoice_status FROM invoices WHERE invoice_id = ${a.booking_fee_invoice_id} FOR UPDATE`);
        if (inv?.invoice_status === 'paid') {
          await txRows(tx, sql`UPDATE appointments SET booking_fee_status = 'paid', payment_deadline_at = NULL WHERE appointment_id = ${a.appointment_id}`);
          return null;
        }
        await txRows(tx, sql`UPDATE invoices SET invoice_status = 'cancelled', cancelled_at = now(), cancel_reason = 'Not paid in time: the slot was released', pay_token_hash = NULL, updated_at = now()
          WHERE invoice_id = ${a.booking_fee_invoice_id} AND invoice_status = 'pending'`);
        await txRows(tx, sql`UPDATE feature_uses SET status = 'cancelled' WHERE invoice_id = ${a.booking_fee_invoice_id}`);
      }
      await txRows(tx, sql`
        UPDATE appointments SET appointment_status = 'cancelled', cancellation_reason = 'The booking service fee was not paid in time, so the slot was released',
          cancelled_by = NULL, booking_fee_status = 'released', released_at = now(), payment_deadline_at = NULL, updated_at = now()
        WHERE appointment_id = ${a.appointment_id}`);
      return a;
    });
    if (!released) continue;
    await syncQueueWithAppointment(released.appointment_id, 'cancelled').catch(() => undefined);
    const who = await people(released.appointment_id);
    await sendBillingMessage({
      kind: 'booking_released',
      template: 'booking-released',
      data: { date: fmtDate(released.scheduled_date), time: String(released.scheduled_time).slice(0, 5) },
      appointmentId: released.appointment_id,
      invoiceId: released.booking_fee_invoice_id,
      phone: who.patientPhone,
      recipient: 'patient',
      inboxUserId: released.patient_id,
      link: '/patient/appointments',
      dedupeKey: `booking-released:${released.appointment_id}`,
    });
    result.released += 1;
  }

  // BOOK-4: transfer reminders before the visit (a day before, and on the day), until it is received.
  const transfers = await rows<{ appointment_id: string; patient_id: string; scheduled_date: string; scheduled_time: string; reminders_sent: number; phone_number: string | null }>(sql`
    SELECT a.appointment_id, a.patient_id, a.scheduled_date, a.scheduled_time, t.reminders_sent, u.phone_number
    FROM appointments a JOIN appointment_transfers t ON t.appointment_id = a.appointment_id JOIN users u ON u.user_id = a.patient_id
    WHERE a.payer_type = 'mutuelle' AND t.status <> 'received' AND a.appointment_status IN ('scheduled', 'confirmed', 'rescheduled') AND t.reminders_sent < 2
      AND (a.scheduled_date + a.scheduled_time) AT TIME ZONE 'Africa/Kigali' > ${ts(now)}::timestamptz
      AND (a.scheduled_date + a.scheduled_time) AT TIME ZONE 'Africa/Kigali' <= ${ts(new Date(now.getTime() + 24 * HOUR))}::timestamptz
    LIMIT 500`);
  for (const t of transfers) {
    const start = appointmentStart(t.scheduled_date, String(t.scheduled_time));
    const hoursLeft = (start.getTime() - now.getTime()) / HOUR;
    const step = hoursLeft <= 4 ? 2 : 1;
    if (Number(t.reminders_sent) >= step) continue;
    const [claimed] = await rows(sql`UPDATE appointment_transfers SET reminders_sent = ${step}, last_reminder_at = now() WHERE appointment_id = ${t.appointment_id} AND reminders_sent < ${step} AND status <> 'received' RETURNING 1`);
    if (!claimed) continue;
    await rows(sql`UPDATE appointments SET transfer_reminder_sent_at = now() WHERE appointment_id = ${t.appointment_id}`);
    await sendBillingMessage({
      kind: 'transfer_reminder',
      template: 'transfer-reminder',
      data: { date: fmtDate(t.scheduled_date), time: String(t.scheduled_time).slice(0, 5) },
      appointmentId: t.appointment_id,
      phone: t.phone_number,
      recipient: 'patient',
      inboxUserId: t.patient_id,
      link: '/patient/appointments',
      dedupeKey: `transfer-reminder:${t.appointment_id}:${step}`,
    });
    result.transferReminders += 1;
  }

  // PAY-15: a receipt for each payment, to the number that was billed.
  const paid = await rows<{ invoice_id: string; invoice_number: string; total_amount: string; payer_phone: string | null; patient_id: string; payer_kind: string | null; appointment_id: string | null }>(sql`
    SELECT i.invoice_id, i.invoice_number, i.total_amount, coalesce(i.payer_phone, u.phone_number) AS payer_phone, i.patient_id, i.payer_kind, i.appointment_id
    FROM invoices i JOIN users u ON u.user_id = i.patient_id
    WHERE i.invoice_status = 'paid' AND i.invoice_type IN ('booking_fee', 'consultation', 'feature') AND i.issued_at IS NOT NULL AND i.paid_at > now() - interval '7 days'
      AND NOT EXISTS (SELECT 1 FROM billing_messages m WHERE m.invoice_id = i.invoice_id AND m.kind = 'receipt')
    LIMIT 200`);
  for (const p of paid) {
    await sendBillingMessage({
      kind: 'receipt',
      template: 'payment-received',
      data: { invoiceNumber: p.invoice_number, amount: String(Number(p.total_amount)) },
      appointmentId: p.appointment_id,
      invoiceId: p.invoice_id,
      phone: p.payer_phone,
      recipient: p.payer_kind === 'other' ? 'payer' : 'patient',
      inboxUserId: p.patient_id,
      link: '/patient/invoices',
      dedupeKey: `receipt:${p.invoice_id}`,
    });
    result.receipts += 1;
  }

  // "The booking fee is paid, the clinic's fee is not": the clinic invoice stays open with reminders (after 1 and 3 days).
  const open = await rows<{ invoice_id: string; invoice_number: string; total_amount: string; payer_phone: string; patient_id: string; payer_kind: string; issued_at: string; reminders: number; payment_way: string }>(sql`
    SELECT i.invoice_id, i.invoice_number, i.total_amount, i.payer_phone, i.patient_id, i.payer_kind, i.issued_at, i.payment_way,
      (SELECT count(*)::int FROM billing_messages m WHERE m.invoice_id = i.invoice_id AND m.kind = 'clinic_invoice_reminder') AS reminders
    FROM invoices i
    WHERE i.invoice_type = 'consultation' AND i.invoice_status = 'pending' AND i.issued_at IS NOT NULL AND i.payer_phone IS NOT NULL AND i.issued_at < ${ts(new Date(now.getTime() - 24 * HOUR))}::timestamptz
    LIMIT 200`);
  for (const o of open) {
    const ageDays = (now.getTime() - new Date(o.issued_at).getTime()) / (24 * HOUR);
    const wanted = ageDays >= 3 ? 2 : 1;
    if (Number(o.reminders) >= wanted) continue;
    const pay = newPayToken();
    await rows(sql`UPDATE invoices SET pay_token_hash = ${pay.hash} WHERE invoice_id = ${o.invoice_id} AND invoice_status = 'pending'`);
    await sendBillingMessage({
      kind: 'clinic_invoice_reminder',
      template: 'clinic-invoice-reminder',
      data: { invoiceNumber: o.invoice_number, amount: String(Number(o.total_amount)), link: payLink(pay.token) },
      invoiceId: o.invoice_id,
      phone: o.payer_phone,
      recipient: o.payer_kind === 'other' ? 'payer' : 'patient',
      inboxUserId: o.payer_kind === 'other' ? null : o.patient_id,
      link: '/patient/invoices',
      dedupeKey: `clinic-invoice-reminder:${o.invoice_id}:${wanted}`,
    });
    result.clinicReminders += 1;
  }
  return result;
};

defineRecurring('billing-sweep', 60_000, () => runBillingSweep());

// ------------------------------------------------------------------ admin views (PAY-3)

/** Every billing message with its delivery state; failed ones are retried by the notification layer and can be retried by hand. */
export const listBillingMessages = async (filters: { status?: string; kind?: string; limit?: number } = {}) => {
  const status = filters.status ?? null;
  const kind = filters.kind ?? null;
  const found = await rows<Record<string, unknown>>(sql`
    SELECT m.message_id, m.kind, m.recipient, m.phone_masked, m.created_at, m.appointment_id, m.invoice_id, i.invoice_number,
           d.delivery_id, d.status AS delivery_status, d.attempts, d.detail, d.next_attempt_at, d.failed_at, d.resolved_at
    FROM billing_messages m LEFT JOIN notification_deliveries d ON d.delivery_id = m.delivery_id LEFT JOIN invoices i ON i.invoice_id = m.invoice_id
    WHERE (${status}::text IS NULL OR d.status::text = ${status}) AND (${kind}::text IS NULL OR m.kind = ${kind})
    ORDER BY m.created_at DESC LIMIT ${Math.min(Math.max(filters.limit ?? 200, 1), 500)}`);
  return found.map((m) => ({
    messageId: m.message_id,
    kind: m.kind,
    recipient: m.recipient,
    phone: m.phone_masked,
    invoiceNumber: m.invoice_number ?? null,
    appointmentId: m.appointment_id ?? null,
    createdAt: iso(m.created_at),
    delivery: m.delivery_id
      ? { deliveryId: m.delivery_id, status: m.delivery_status, attempts: num(m.attempts), detail: m.detail ?? null, nextAttemptAt: iso(m.next_attempt_at), failedAt: iso(m.failed_at), resolvedAt: iso(m.resolved_at) }
      : null,
    retryPath: m.delivery_id ? `/api/${config.apiVersion}/admin/notifications/deliveries/${String(m.delivery_id)}/retry` : null,
  }));
};

export const billingSummary = async () => {
  const [counts] = await rows<Record<string, number>>(sql`
    SELECT
      (SELECT count(*)::int FROM billing_messages m JOIN notification_deliveries d ON d.delivery_id = m.delivery_id WHERE d.status = 'failed' AND d.resolved_at IS NULL) AS failed_messages,
      (SELECT count(*)::int FROM billing_flags WHERE resolved_at IS NULL) AS open_flags,
      (SELECT count(*)::int FROM appointments WHERE booking_fee_status = 'awaiting_payment') AS fees_awaiting,
      (SELECT count(*)::int FROM invoices WHERE invoice_type = 'consultation' AND invoice_status = 'pending' AND issued_at IS NOT NULL) AS clinic_invoices_open,
      (SELECT count(*)::int FROM appointments WHERE booking_fee_status = 'refund_or_new_date') AS awaiting_patient_choice`);
  return counts;
};

export const listFlags = async (openOnly = true) =>
  (await rows<Record<string, unknown>>(sql`
    SELECT f.*, i.invoice_number, i.invoice_type FROM billing_flags f JOIN invoices i ON i.invoice_id = f.invoice_id
    WHERE (${!openOnly} OR f.resolved_at IS NULL) ORDER BY f.created_at DESC LIMIT 200`)).map((f) => ({
    flagId: f.flag_id,
    kind: f.kind,
    invoiceId: f.invoice_id,
    invoiceNumber: f.invoice_number,
    invoiceType: f.invoice_type,
    transactionId: f.transaction_id ?? null,
    detail: f.detail ?? null,
    createdAt: iso(f.created_at),
    resolvedAt: iso(f.resolved_at),
    resolution: f.resolution ?? null,
  }));

export const resolveFlag = async (actor: Actor, flagId: string, resolution: string) => {
  if (!resolution?.trim() || resolution.trim().length < 5) throw new ValidationError('Say how it was resolved (for example, who refunded the extra payment)');
  const [f] = await rows(sql`UPDATE billing_flags SET resolved_at = now(), resolved_by = ${actor.userId}, resolution = ${resolution.trim()} WHERE flag_id = ${flagId} AND resolved_at IS NULL RETURNING flag_id`);
  if (!f) throw new NotFoundError('Open flag');
  return { flagId, resolved: true };
};

/** The booking fee and other invoices a patient (or their guardian) can see, IsanoMed's and the clinic's apart. */
export const appointmentBilling = async (actor: Actor, appointmentId: string) => {
  const [a] = await rows<ApptRow>(sql`SELECT * FROM appointments WHERE appointment_id = ${appointmentId}`);
  if (!a) throw new NotFoundError('Appointment');
  if (actor.userType === 'patient') await assertCan(actor, 'billing.view', a.patient_id, { message: 'Appointment not found' });
  else if (actor.userType === 'doctor') {
    const [mine] = await rows(sql`SELECT 1 FROM doctors WHERE doctor_id = ${a.doctor_id} AND user_id = ${actor.userId}`);
    if (!mine) throw new NotFoundError('Appointment');
  } else if (!['admin', 'super_admin'].includes(actor.userType)) {
    const clinic = await clinicOf(a.doctor_id, a.facility_id);
    if (!clinic) throw new NotFoundError('Appointment');
    await assertFacilityRole(actor, clinic.facility_id, ['facility_admin', 'receptionist']);
  }
  const status = (await billingStatusFor([appointmentId])).get(appointmentId);
  return { appointmentId, ...status, wording: { bookingFee: BOOKING_FEE_WORDING, operatorCharges: OPERATOR_CHARGES, transfer: a.payer_type === 'mutuelle' ? TRANSFER_REMINDER : null } };
};

export const _test = { reminderLeadMs, newPayToken, hashToken, OPERATOR_NAMES };
