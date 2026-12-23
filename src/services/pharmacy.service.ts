import { publishEvent } from './events.service';
import { randomInt } from 'crypto';
import { and, asc, desc, eq, gte, inArray, isNull, lte, sql } from 'drizzle-orm';
import { db } from '../config/database';
import { logger } from '../config/logger';
import {
  dispenseLines,
  facilities,
  organizations,
  pharmacyOrderEvents,
  pharmacyOrders,
  pharmacyProducts,
  prescriptions,
  stockMovements,
  substitutionRequests,
  userProfiles,
  OPEN_PHARMACY_ORDER,
  type ItemAvailability,
  type PharmacyOrder,
  type PharmacyOrderStatus,
  type PrescriptionCheck,
  type Prescription,
  type StockKind,
} from '../db/schemas';
import type { MembershipRole } from '../db/schemas/organizations';
import { AuthorizationError, ConflictError, NotFoundError, ValidationError, isUniqueViolation } from '../utils/errors';
import { assertFacilityRole, FacilityActor, getEffectiveMembership, getFacilityOrThrow } from './facility-access.service';
import { assertLicensedOperational, kigaliToday } from './facility-registry.service';
import { notifyFacilityRoles, notifyUsers } from './facility-notification.service';
import { checkIntegrity, medicineCatalog } from './clinical-orders.service';
import { checkForPatient, recordCheck, requireOverrideIfSerious } from './medication-safety.service';
import { assertVerified, hasVerifiedLicence, nameOf, professionalStatus } from './professional.service';
import { assertFeature } from './feature-flag.service';

// Section 10, pharmacy (PH01-PH12).
//
// A patient sends a signed prescription to one pharmacy. A licensed pharmacist verifies it, confirms
// what is in stock, accepts it and dispenses it. Dispensing writes what was handed over, takes it out
// of stock and marks the prescription used, all in one transaction, so a prescription cannot be
// dispensed twice. Notices to patients and prescribers never contain medicine names or doses.

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];

const PHARMACY_STAFF: MembershipRole[] = ['pharmacist', 'staff', 'facility_admin'];
const PRODUCT_MANAGERS: MembershipRole[] = ['pharmacist', 'facility_admin'];

/** Days a dispensed order may wait for collection before reconciliation lists it. */
export const STALE_DISPENSED_DAYS = 7;

const pharmacyMember = async (actor: FacilityActor, facilityId: string, roles: MembershipRole[] = PHARMACY_STAFF) => {
  const context = await assertFacilityRole(actor, facilityId, roles);
  if (context.facility.facilityType !== 'pharmacy') throw new ValidationError(`${context.facility.name} is not a pharmacy`);
  return context;
};

/** PH04/PH09: verifying and dispensing need a pharmacist membership and a verified pharmacy licence. */
const assertPharmacist = async (actor: FacilityActor, facilityId: string) => {
  const context = await getFacilityOrThrow(facilityId);
  if (context.facility.facilityType !== 'pharmacy') throw new ValidationError(`${context.facility.name} is not a pharmacy`);
  const membership = await getEffectiveMembership(actor.userId, facilityId);
  if (membership?.role !== 'pharmacist') throw new AuthorizationError('Only this pharmacy’s pharmacists can do this');
  if (!(await hasVerifiedLicence(actor.userId, 'pharmacy_licence'))) {
    throw new AuthorizationError('Your pharmacy licence is not verified or has expired');
  }
  return { ...context, membership };
};

const orderOf = async (facilityId: string, orderId: string) => {
  const [order] = await db.select().from(pharmacyOrders).where(eq(pharmacyOrders.orderId, orderId)).limit(1);
  if (!order || order.facilityId !== facilityId) throw new NotFoundError('Order');
  return order;
};

const recordEvent = (tx: Pick<typeof db, 'insert'>, orderId: string, kind: string, actorUserId: string | null, from?: string | null, to?: string | null, note?: string | null) =>
  tx.insert(pharmacyOrderEvents).values({ orderId, kind, actorUserId, fromStatus: from ?? null, toStatus: to ?? null, note: note ?? null });

/** Moves an order only if it is still in one of the expected states, so two staff cannot act at once. */
const transition = async (
  tx: Tx,
  order: PharmacyOrder,
  from: PharmacyOrderStatus[],
  to: PharmacyOrderStatus,
  actorUserId: string,
  kind: string,
  extra: Partial<typeof pharmacyOrders.$inferInsert> = {},
  note?: string,
) => {
  if (!from.includes(order.status)) throw new ConflictError(`This order is ${order.status.replace(/_/g, ' ')}`);
  const [row] = await tx
    .update(pharmacyOrders)
    .set({ ...extra, status: to, updatedAt: new Date() })
    .where(and(eq(pharmacyOrders.orderId, order.orderId), inArray(pharmacyOrders.status, from)))
    .returning();
  if (!row) throw new ConflictError('Someone else changed this order. Refresh and try again');
  await recordEvent(tx, order.orderId, kind, actorUserId, order.status, to, note);
  return row;
};

/** Section 16.2: the medicines reached the patient (collected or delivered). No medicines in the event. */
const handedOver = async (tx: Tx, order: PharmacyOrder, row: PharmacyOrder) => {
  await publishEvent(
    {
      type: 'prescription.dispensed',
      subjectId: order.prescriptionId,
      dedupeKey: `prescription.dispensed:${order.orderId}`,
      data: {
        patientId: order.patientUserId,
        pharmacyOrderId: order.orderId,
        pharmacyFacilityId: order.facilityId,
        complete: !(order.availability ?? []).some((i) => i.status !== 'available'),
      },
    },
    tx,
  );
  return row;
};

const notifyPatient = (order: PharmacyOrder, kind: string, title: string, body: string) =>
  notifyUsers(order.facilityId, [order.patientUserId], { kind, title, body, path: '/patient/pharmacy-orders' });

// ---------------------------------------------------------------------------
// PH04: prescription checks
// ---------------------------------------------------------------------------

/** Every check a pharmacy relies on, recomputed from the stored prescription. */
export const checkPrescription = async (p: Prescription, patientUserId: string, orderId?: string): Promise<PrescriptionCheck> => {
  const integrity = checkIntegrity(p);
  const prescriber = await professionalStatus({ userId: p.prescriberUserId, userType: 'doctor' });
  const base = { checkedAt: new Date().toISOString(), integrity, prescriberVerified: prescriber.verified };
  if (integrity !== 'intact') {
    if (integrity === 'tampered') logger.error(`Prescription ${p.prescriptionId} failed its integrity check at a pharmacy`);
    return { ...base, verdict: 'tampered', reason: integrity === 'unsigned' ? 'The prescription is not signed' : 'The signed content does not match its signature' };
  }
  if (p.patientUserId !== patientUserId) return { ...base, verdict: 'wrong_patient', reason: 'The prescription belongs to another patient' };
  if (p.status === 'cancelled') return { ...base, verdict: 'cancelled', reason: p.cancelReason ? `Cancelled by the prescriber: ${p.cancelReason}` : 'Cancelled by the prescriber' };
  if (p.validUntil && p.validUntil < new Date()) return { ...base, verdict: 'expired', reason: `Expired on ${p.validUntil.toISOString().slice(0, 10)}` };
  if (p.dispensedOrderId && p.dispensedOrderId !== orderId) return { ...base, verdict: 'already_dispensed', reason: 'This prescription has already been dispensed' };
  if (!prescriber.verified) return { ...base, verdict: 'prescriber_not_verified', reason: `The prescriber is not verified now: ${prescriber.reason}` };
  return { ...base, verdict: 'valid', reason: null };
};

const prescriptionOf = async (prescriptionId: string, tx: Pick<typeof db, 'select'> = db) => {
  const [p] = await tx.select().from(prescriptions).where(eq(prescriptions.prescriptionId, prescriptionId)).limit(1);
  if (!p) throw new NotFoundError('Prescription');
  return p;
};

// ---------------------------------------------------------------------------
// Patient side: choosing a pharmacy and sending a prescription (PD06, PD07, CC03)
// ---------------------------------------------------------------------------

/** Verified, licensed pharmacies, with how they hand over medicines. */
export const pharmacyDirectory = async (filters: { district?: string; deliversTo?: string; q?: string }) => {
  const rows = await db
    .select({
      facilityId: facilities.facilityId,
      name: facilities.name,
      district: facilities.district,
      address: facilities.address,
      contactPhone: facilities.contactPhone,
      openingHours: facilities.openingHours,
      offersCollection: facilities.offersCollection,
      offersDelivery: facilities.offersDelivery,
      deliveryDistricts: facilities.deliveryDistricts,
    })
    .from(facilities)
    .innerJoin(organizations, eq(organizations.organizationId, facilities.organizationId))
    .where(and(
      eq(facilities.facilityType, 'pharmacy'),
      eq(facilities.verificationStatus, 'verified'),
      eq(organizations.status, 'active'),
      gte(facilities.licenceExpiresOn, kigaliToday()),
      ...(filters.district ? [sql`lower(${facilities.district}) = lower(${filters.district})`] : []),
      ...(filters.q ? [sql`${facilities.name} ilike ${`%${filters.q}%`}`] : []),
    ))
    .orderBy(asc(facilities.name))
    .limit(100);
  const deliversTo = filters.deliversTo?.toLowerCase();
  return rows.filter((r) => !deliversTo || (r.offersDelivery && (!r.deliveryDistricts?.length || r.deliveryDistricts.some((d) => d.toLowerCase() === deliversTo))));
};

export interface SendPrescriptionInput {
  prescriptionId: string;
  facilityId: string;
  fulfilment: 'collection' | 'delivery';
  deliveryAddress?: string;
  deliveryDistrict?: string;
}

/** PH03: the patient sends one of their signed prescriptions to a pharmacy. Only valid ones are accepted. */
export const sendPrescription = async (patientUserId: string, input: SendPrescriptionInput) => {
  const p = await prescriptionOf(input.prescriptionId);
  if (p.patientUserId !== patientUserId) throw new NotFoundError('Prescription');
  const check = await checkPrescription(p, patientUserId);
  if (check.verdict !== 'valid') throw new ValidationError(`This prescription cannot be sent to a pharmacy: ${check.reason}`);

  const context = await getFacilityOrThrow(input.facilityId);
  assertLicensedOperational(context, 'pharmacy');
  const { facility } = context;
  if (input.fulfilment === 'collection' && !facility.offersCollection) throw new ValidationError(`${facility.name} does not offer collection`);
  if (input.fulfilment === 'delivery') {
    await assertFeature('pharmacy_delivery', 'patient');
    if (!facility.offersDelivery) throw new ValidationError(`${facility.name} does not deliver`);
    if (!input.deliveryAddress?.trim()) throw new ValidationError('Give a delivery address');
    const districts = facility.deliveryDistricts ?? [];
    if (districts.length && !districts.some((d) => d.toLowerCase() === (input.deliveryDistrict ?? '').toLowerCase())) {
      throw new ValidationError(`${facility.name} delivers only to ${districts.join(', ')}`);
    }
  }

  try {
    const order = await db.transaction(async (tx) => {
      const [row] = await tx
        .insert(pharmacyOrders)
        .values({
          facilityId: input.facilityId,
          prescriptionId: p.prescriptionId,
          patientUserId,
          fulfilment: input.fulfilment,
          deliveryAddress: input.fulfilment === 'delivery' ? input.deliveryAddress!.trim() : null,
          deliveryDistrict: input.fulfilment === 'delivery' ? input.deliveryDistrict?.trim() || null : null,
        })
        .returning();
      await recordEvent(tx, row.orderId, 'sent', patientUserId, null, 'sent');
      return row;
    });
    void notifyFacilityRoles(input.facilityId, {
      kind: 'pharmacy_order_received',
      title: 'New prescription received',
      body: `A patient sent a prescription for ${input.fulfilment}.`,
      path: `/facility/${input.facilityId}/pharmacy-orders/${order.orderId}`,
    }, ['pharmacist']);
    return presentForPatient(order);
  } catch (error) {
    if (isUniqueViolation(error)) throw new ConflictError('This prescription is already with a pharmacy. Cancel that order first to send it elsewhere');
    throw error;
  }
};

const presentForPatient = async (order: PharmacyOrder) => {
  const [facility] = await db.select({ name: facilities.name, contactPhone: facilities.contactPhone, address: facilities.address }).from(facilities).where(eq(facilities.facilityId, order.facilityId)).limit(1);
  const events = await db
    .select({ kind: pharmacyOrderEvents.kind, toStatus: pharmacyOrderEvents.toStatus, note: pharmacyOrderEvents.note, createdAt: pharmacyOrderEvents.createdAt })
    .from(pharmacyOrderEvents)
    .where(eq(pharmacyOrderEvents.orderId, order.orderId))
    .orderBy(asc(pharmacyOrderEvents.createdAt));
  const handover = ['dispensed', 'out_for_delivery', 'delivery_failed'].includes(order.status);
  return {
    orderId: order.orderId,
    prescriptionId: order.prescriptionId,
    pharmacy: { facilityId: order.facilityId, ...facility },
    status: order.status,
    fulfilment: order.fulfilment,
    deliveryAddress: order.deliveryAddress,
    deliveryDistrict: order.deliveryDistrict,
    availability: order.availability,
    availabilityCheckedAt: order.availabilityCheckedAt,
    decisionReason: order.decisionReason,
    /** Shown to the patient only while the medicines wait to be handed over. */
    collectionCode: handover ? order.collectionCode : null,
    // Staff notes stay internal; the patient sees each status change and its reason.
    history: events.filter((e) => e.toStatus).map((e) => ({ status: e.toStatus, at: e.createdAt, note: ['rejected', 'cancelled', 'delivery_failed', 'returned'].includes(e.toStatus) ? e.note : null })),
    createdAt: order.createdAt,
    updatedAt: order.updatedAt,
  };
};

export const myPharmacyOrders = async (patientUserId: string) => {
  const rows = await db.select().from(pharmacyOrders).where(eq(pharmacyOrders.patientUserId, patientUserId)).orderBy(desc(pharmacyOrders.createdAt)).limit(100);
  return Promise.all(rows.map(presentForPatient));
};

export const myPharmacyOrder = async (patientUserId: string, orderId: string) => {
  const [order] = await db.select().from(pharmacyOrders).where(eq(pharmacyOrders.orderId, orderId)).limit(1);
  if (!order || order.patientUserId !== patientUserId) throw new NotFoundError('Order');
  return presentForPatient(order);
};

/** The patient can withdraw an order until it is dispensed. */
export const cancelMyPharmacyOrder = async (patientUserId: string, orderId: string, reason?: string) => {
  const [order] = await db.select().from(pharmacyOrders).where(eq(pharmacyOrders.orderId, orderId)).limit(1);
  if (!order || order.patientUserId !== patientUserId) throw new NotFoundError('Order');
  const row = await db.transaction(async (tx) => {
    await tx
      .update(substitutionRequests)
      .set({ status: 'withdrawn', decidedAt: new Date(), decisionNote: 'The patient cancelled the order' })
      .where(and(eq(substitutionRequests.orderId, orderId), eq(substitutionRequests.status, 'pending')));
    return transition(tx, order, ['sent', 'accepted'], 'cancelled', patientUserId, 'cancelled', { decisionReason: reason?.trim() || null }, reason?.trim() || 'Cancelled by the patient');
  });
  void notifyFacilityRoles(order.facilityId, {
    kind: 'pharmacy_order_cancelled',
    title: 'A patient cancelled an order',
    body: 'An order in your inbox was cancelled by the patient.',
    path: `/facility/${order.facilityId}/pharmacy-orders/${orderId}`,
  }, ['pharmacist']);
  return presentForPatient(row);
};

// ---------------------------------------------------------------------------
// PH05: the pharmacy's products (each one a medicine on the approved list)
// ---------------------------------------------------------------------------

export interface ProductInput {
  medicineCode: string;
  brandName: string;
  packSize?: string | null;
  unitPrice?: number;
  status?: 'active' | 'inactive';
}

const catalogMedicine = (code: string) => {
  const medicine = medicineCatalog().medicines.find((m) => m.code === code);
  if (!medicine) throw new ValidationError(`${code} is not on the approved medicines list`);
  return medicine;
};

/** Stock on hand per product: the sum of its movements. Nothing else changes stock. */
const balances = async (productIds: string[], tx: Pick<typeof db, 'select'> = db) => {
  if (!productIds.length) return new Map<string, number>();
  const rows = await tx
    .select({ productId: stockMovements.productId, balance: sql<number>`coalesce(sum(${stockMovements.quantity}), 0)::int` })
    .from(stockMovements)
    .where(inArray(stockMovements.productId, productIds))
    .groupBy(stockMovements.productId);
  return new Map(rows.map((r) => [r.productId, r.balance]));
};

export const listProducts = async (actor: FacilityActor, facilityId: string) => {
  await pharmacyMember(actor, facilityId);
  const rows = await db.select().from(pharmacyProducts).where(eq(pharmacyProducts.facilityId, facilityId)).orderBy(asc(pharmacyProducts.medicineCode), asc(pharmacyProducts.brandName));
  const stock = await balances(rows.map((r) => r.productId));
  let catalog: ReturnType<typeof medicineCatalog> | null = null;
  try { catalog = medicineCatalog(); } catch { catalog = null; }
  return rows.map((r) => {
    const m = catalog?.medicines.find((x) => x.code === r.medicineCode);
    return { ...r, medicine: m ? { name: m.name, form: m.form, strength: m.strength } : null, stockOnHand: stock.get(r.productId) ?? 0 };
  });
};

export const createProduct = async (actor: FacilityActor, facilityId: string, input: ProductInput) => {
  await pharmacyMember(actor, facilityId, PRODUCT_MANAGERS);
  catalogMedicine(input.medicineCode);
  try {
    const [row] = await db
      .insert(pharmacyProducts)
      .values({
        facilityId,
        medicineCode: input.medicineCode,
        brandName: input.brandName.trim(),
        packSize: input.packSize ?? null,
        unitPrice: (input.unitPrice ?? 0).toFixed(2),
        status: input.status ?? 'active',
        createdBy: actor.userId,
        updatedBy: actor.userId,
      })
      .returning();
    return row;
  } catch (error) {
    if (isUniqueViolation(error)) throw new ConflictError('This product is already in your list');
    throw error;
  }
};

/** Returns the changed fields too, for the audit log ("updates are traceable"). */
export const updateProduct = async (actor: FacilityActor, facilityId: string, productId: string, input: Partial<Omit<ProductInput, 'medicineCode'>>) => {
  await pharmacyMember(actor, facilityId, PRODUCT_MANAGERS);
  const [current] = await db.select().from(pharmacyProducts).where(eq(pharmacyProducts.productId, productId)).limit(1);
  if (!current || current.facilityId !== facilityId) throw new NotFoundError('Product');
  const next = {
    brandName: input.brandName?.trim() ?? current.brandName,
    packSize: input.packSize === undefined ? current.packSize : input.packSize,
    unitPrice: input.unitPrice === undefined ? current.unitPrice : input.unitPrice.toFixed(2),
    status: input.status ?? current.status,
  };
  const changes: Record<string, { from: unknown; to: unknown }> = {};
  for (const key of Object.keys(next) as (keyof typeof next)[]) {
    if (current[key] !== next[key]) changes[key] = { from: current[key], to: next[key] };
  }
  if (!Object.keys(changes).length) return { product: current, changes };
  try {
    const [row] = await db
      .update(pharmacyProducts)
      .set({ ...next, updatedBy: actor.userId, updatedAt: new Date() })
      .where(eq(pharmacyProducts.productId, productId))
      .returning();
    return { product: row, changes };
  } catch (error) {
    if (isUniqueViolation(error)) throw new ConflictError('Another product already has this brand name');
    throw error;
  }
};

// ---------------------------------------------------------------------------
// PH06: stock movements
// ---------------------------------------------------------------------------

export interface MovementInput {
  productId: string;
  kind: Extract<StockKind, 'receive' | 'adjust' | 'expire'>;
  quantity: number;
  batchNumber?: string;
  expiryDate?: string;
  reason?: string;
}

/**
 * Staff record deliveries, counted corrections and expired stock. Dispensing and returns are
 * recorded by the order workflow. The product row is locked so two movements cannot both spend
 * the same stock, and stock can never go below zero.
 */
export const recordMovement = async (actor: FacilityActor, facilityId: string, input: MovementInput) => {
  await pharmacyMember(actor, facilityId);
  if (!Number.isInteger(input.quantity) || input.quantity === 0) throw new ValidationError('Enter a whole, non-zero quantity');
  if (input.kind === 'receive') {
    if (input.quantity < 0) throw new ValidationError('A delivery adds stock');
    if (!input.batchNumber || !input.expiryDate) throw new ValidationError('Record the batch number and expiry date of a delivery');
    if (input.expiryDate < kigaliToday()) throw new ValidationError('This batch has already expired');
  }
  if (input.kind === 'expire' && input.quantity > 0) input.quantity = -input.quantity;
  if (input.kind !== 'receive' && !input.reason?.trim()) throw new ValidationError('Say why the stock changed');

  return db.transaction(async (tx) => {
    const [product] = await tx.select().from(pharmacyProducts).where(eq(pharmacyProducts.productId, input.productId)).for('update');
    if (!product || product.facilityId !== facilityId) throw new NotFoundError('Product');
    const balance = (await balances([product.productId], tx)).get(product.productId) ?? 0;
    if (balance + input.quantity < 0) throw new ConflictError(`Only ${balance} in stock`);
    const [row] = await tx
      .insert(stockMovements)
      .values({
        facilityId,
        productId: product.productId,
        kind: input.kind,
        quantity: input.quantity,
        batchNumber: input.batchNumber ?? null,
        expiryDate: input.expiryDate ?? null,
        reason: input.reason?.trim() || null,
        createdBy: actor.userId,
      })
      .returning();
    return { movement: row, stockOnHand: balance + input.quantity };
  });
};

export const listMovements = async (actor: FacilityActor, facilityId: string, filter: { productId?: string; from?: string; to?: string }) => {
  await pharmacyMember(actor, facilityId);
  return db
    .select({ movement: stockMovements, brandName: pharmacyProducts.brandName, medicineCode: pharmacyProducts.medicineCode })
    .from(stockMovements)
    .innerJoin(pharmacyProducts, eq(pharmacyProducts.productId, stockMovements.productId))
    .where(and(
      eq(stockMovements.facilityId, facilityId),
      ...(filter.productId ? [eq(stockMovements.productId, filter.productId)] : []),
      ...(filter.from ? [gte(stockMovements.createdAt, new Date(`${filter.from}T00:00:00+02:00`))] : []),
      ...(filter.to ? [lte(stockMovements.createdAt, new Date(`${filter.to}T23:59:59.999+02:00`))] : []),
    ))
    .orderBy(desc(stockMovements.createdAt))
    .limit(500);
};

// ---------------------------------------------------------------------------
// PH03, PH04, PH07, PH08: inbox, verification, availability and acceptance
// ---------------------------------------------------------------------------

export const pharmacyInbox = async (actor: FacilityActor, facilityId: string, filter: { status?: PharmacyOrderStatus | 'open' }) => {
  await pharmacyMember(actor, facilityId);
  const status = filter.status ?? 'open';
  const rows = await db
    .select({ order: pharmacyOrders, firstName: userProfiles.firstName, lastName: userProfiles.lastName })
    .from(pharmacyOrders)
    .leftJoin(userProfiles, eq(userProfiles.userId, pharmacyOrders.patientUserId))
    .where(and(
      eq(pharmacyOrders.facilityId, facilityId),
      status === 'open' ? inArray(pharmacyOrders.status, OPEN_PHARMACY_ORDER) : eq(pharmacyOrders.status, status),
    ))
    .orderBy(asc(pharmacyOrders.createdAt))
    .limit(200);
  return rows.map((r) => ({
    orderId: r.order.orderId,
    status: r.order.status,
    fulfilment: r.order.fulfilment,
    patientName: [r.firstName, r.lastName].filter(Boolean).join(' '),
    verdict: r.order.verification?.verdict ?? null,
    createdAt: r.order.createdAt,
    updatedAt: r.order.updatedAt,
  }));
};

/** Everything the pharmacy needs to fill one order, and nothing else from the patient's record. */
export const pharmacyOrderDetail = async (actor: FacilityActor, facilityId: string, orderId: string) => {
  await pharmacyMember(actor, facilityId);
  const order = await orderOf(facilityId, orderId);
  const p = await prescriptionOf(order.prescriptionId);
  const [patient] = await db.select({ firstName: userProfiles.firstName, lastName: userProfiles.lastName, dateOfBirth: userProfiles.dateOfBirth }).from(userProfiles).where(eq(userProfiles.userId, order.patientUserId)).limit(1);
  const [events, substitutions, lines] = await Promise.all([
    db.select().from(pharmacyOrderEvents).where(eq(pharmacyOrderEvents.orderId, orderId)).orderBy(asc(pharmacyOrderEvents.createdAt)),
    db.select().from(substitutionRequests).where(eq(substitutionRequests.orderId, orderId)).orderBy(asc(substitutionRequests.createdAt)),
    db.select().from(dispenseLines).where(eq(dispenseLines.orderId, orderId)).orderBy(asc(dispenseLines.itemIndex)),
  ]);
  const integrity = checkIntegrity(p);
  return {
    ...order,
    patient: { name: [patient?.firstName, patient?.lastName].filter(Boolean).join(' '), dateOfBirth: patient?.dateOfBirth ?? null },
    prescription: {
      prescriptionId: p.prescriptionId,
      prescriber: { userId: p.prescriberUserId, name: await nameOf(p.prescriberUserId) },
      signedAt: p.signedAt,
      validUntil: p.validUntil,
      status: p.status,
      // A tampered prescription's content cannot be trusted, so it is not shown.
      items: integrity === 'tampered' ? [] : p.items,
      notes: integrity === 'tampered' ? null : p.notes,
      dispensedOrderId: p.dispensedOrderId,
    },
    events,
    substitutions,
    dispenseLines: lines,
  };
};

/** EM16: the medication safety checks on the prescribed medicines, before dispensing (pharmacy members). */
export const orderSafetyCheck = async (actor: FacilityActor, facilityId: string, orderId: string) => {
  await pharmacyMember(actor, facilityId);
  const order = await orderOf(facilityId, orderId);
  const p = await prescriptionOf(order.prescriptionId);
  const approved = await db.select().from(substitutionRequests).where(and(eq(substitutionRequests.orderId, orderId), eq(substitutionRequests.status, 'approved')));
  const codes = p.items.map((i, index) => approved.find((s) => s.itemIndex === index)?.proposedCode ?? i.medicineCode);
  return { patientUserId: order.patientUserId, check: await checkForPatient(order.patientUserId, codes, { excludePrescriptionId: p.prescriptionId }) };
};

/** PH04: the pharmacist runs the checks; the result is kept with the order. */
export const verifyOrder = async (actor: FacilityActor, facilityId: string, orderId: string) => {
  await assertPharmacist(actor, facilityId);
  const order = await orderOf(facilityId, orderId);
  if (!['sent', 'accepted'].includes(order.status)) throw new ConflictError(`This order is ${order.status.replace(/_/g, ' ')}`);
  const check = await checkPrescription(await prescriptionOf(order.prescriptionId), order.patientUserId, order.orderId);
  const [row] = await db
    .update(pharmacyOrders)
    .set({ verification: check, verifiedBy: actor.userId, verifiedAt: new Date(), updatedAt: new Date() })
    .where(eq(pharmacyOrders.orderId, orderId))
    .returning();
  await recordEvent(db, orderId, 'verified', actor.userId, null, null, check.verdict === 'valid' ? 'Prescription valid' : check.reason);
  return row;
};

/**
 * PH07: staff confirm, item by item, what they can supply. The stock the system held at that moment
 * is stored next to it, with the time, so the patient sees when availability was last confirmed.
 */
export const confirmAvailability = async (
  actor: FacilityActor,
  facilityId: string,
  orderId: string,
  items: { itemIndex: number; status: ItemAvailability['status']; quantityAvailable?: number | null }[],
) => {
  await pharmacyMember(actor, facilityId);
  const order = await orderOf(facilityId, orderId);
  if (!['sent', 'accepted'].includes(order.status)) throw new ConflictError(`This order is ${order.status.replace(/_/g, ' ')}`);
  const p = await prescriptionOf(order.prescriptionId);
  const indexes = items.map((i) => i.itemIndex);
  if (new Set(indexes).size !== indexes.length || indexes.length !== p.items.length || indexes.some((i) => i < 0 || i >= p.items.length)) {
    throw new ValidationError(`Confirm each of the ${p.items.length} prescribed items once`);
  }
  const products = await db.select().from(pharmacyProducts).where(and(eq(pharmacyProducts.facilityId, facilityId), eq(pharmacyProducts.status, 'active')));
  const stock = await balances(products.map((x) => x.productId));
  const availability: ItemAvailability[] = items
    .sort((a, b) => a.itemIndex - b.itemIndex)
    .map((i) => {
      const code = p.items[i.itemIndex].medicineCode;
      const onHand = products.filter((x) => x.medicineCode === code).reduce((sum, x) => sum + (stock.get(x.productId) ?? 0), 0);
      if (i.status === 'partial' && !(i.quantityAvailable > 0)) throw new ValidationError('Say how much is available for a partly available item');
      return { itemIndex: i.itemIndex, medicineCode: code, status: i.status, quantityAvailable: i.status === 'unavailable' ? 0 : i.quantityAvailable ?? null, stockOnHand: onHand };
    });
  const now = new Date();
  const [row] = await db
    .update(pharmacyOrders)
    .set({ availability, availabilityCheckedBy: actor.userId, availabilityCheckedAt: now, updatedAt: now })
    .where(and(eq(pharmacyOrders.orderId, orderId), inArray(pharmacyOrders.status, ['sent', 'accepted'])))
    .returning();
  if (!row) throw new ConflictError('Someone else changed this order. Refresh and try again');
  await recordEvent(db, orderId, 'availability_confirmed', actor.userId, null, null, availability.map((a) => `${a.medicineCode}: ${a.status}`).join(', '));
  void notifyPatient(row, 'pharmacy_availability', 'Your pharmacy checked availability', 'Open the order to see what the pharmacy has in stock.');
  return row;
};

/** PH08: accepting needs a fresh, valid verification; rejecting needs a reason. Both are recorded. */
export const decideOrder = async (actor: FacilityActor, facilityId: string, orderId: string, decision: 'accept' | 'reject', reason?: string) => {
  await assertPharmacist(actor, facilityId);
  const order = await orderOf(facilityId, orderId);
  if (decision === 'reject') {
    if (!reason?.trim()) throw new ValidationError('Give the patient a reason');
    const row = await db.transaction(async (tx) => {
      await tx
        .update(substitutionRequests)
        .set({ status: 'withdrawn', decidedAt: new Date(), decisionNote: 'The pharmacy rejected the order' })
        .where(and(eq(substitutionRequests.orderId, orderId), eq(substitutionRequests.status, 'pending')));
      return transition(tx, order, ['sent', 'accepted'], 'rejected', actor.userId, 'rejected', { decisionReason: reason.trim() }, reason.trim());
    });
    void notifyPatient(row, 'pharmacy_order_rejected', 'Your pharmacy could not fill your prescription', 'Open the order to see why. You can send the prescription to another pharmacy.');
    return row;
  }
  const context = await getFacilityOrThrow(facilityId);
  assertLicensedOperational(context, 'pharmacy');
  const check = await checkPrescription(await prescriptionOf(order.prescriptionId), order.patientUserId, order.orderId);
  if (check.verdict !== 'valid') throw new ValidationError(`The prescription failed verification: ${check.reason}. Reject the order instead`);
  const row = await db.transaction(async (tx) =>
    transition(tx, order, ['sent'], 'accepted', actor.userId, 'accepted', { verification: check, verifiedBy: actor.userId, verifiedAt: new Date() }));
  void notifyPatient(row, 'pharmacy_order_accepted', 'Your pharmacy accepted your prescription', 'The pharmacy is preparing your order.');
  return row;
};

// ---------------------------------------------------------------------------
// PH11: substitutions need the prescriber's approval
// ---------------------------------------------------------------------------

export const requestSubstitution = async (actor: FacilityActor, facilityId: string, orderId: string, input: { itemIndex: number; proposedCode: string; reason: string }) => {
  await assertPharmacist(actor, facilityId);
  const order = await orderOf(facilityId, orderId);
  if (!['sent', 'accepted'].includes(order.status)) throw new ConflictError(`This order is ${order.status.replace(/_/g, ' ')}`);
  const p = await prescriptionOf(order.prescriptionId);
  const item = p.items[input.itemIndex];
  if (!item) throw new ValidationError('No such prescribed item');
  if (item.medicineCode === input.proposedCode) throw new ValidationError('A substitute must be a different medicine. Another brand of the same medicine needs no approval');
  catalogMedicine(input.proposedCode);
  try {
    const [row] = await db
      .insert(substitutionRequests)
      .values({ orderId, itemIndex: input.itemIndex, originalCode: item.medicineCode, proposedCode: input.proposedCode, reason: input.reason.trim(), requestedBy: actor.userId })
      .returning();
    await recordEvent(db, orderId, 'substitution_requested', actor.userId, null, null, `${item.medicineCode} → ${input.proposedCode}`);
    void notifyUsers(facilityId, [p.prescriberUserId], {
      kind: 'substitution_requested',
      title: 'A pharmacy asks to substitute a medicine',
      body: 'Open your substitution requests to approve or decline it.',
      path: '/clinical/substitutions',
    });
    return row;
  } catch (error) {
    if (isUniqueViolation(error)) throw new ConflictError('There is already a pending substitution for this item');
    throw error;
  }
};

export const withdrawSubstitution = async (actor: FacilityActor, facilityId: string, orderId: string, requestId: string) => {
  await assertPharmacist(actor, facilityId);
  await orderOf(facilityId, orderId);
  const [row] = await db
    .update(substitutionRequests)
    .set({ status: 'withdrawn', decidedAt: new Date(), decidedBy: actor.userId })
    .where(and(eq(substitutionRequests.requestId, requestId), eq(substitutionRequests.orderId, orderId), eq(substitutionRequests.status, 'pending')))
    .returning();
  if (!row) throw new ConflictError('This request is no longer pending');
  return row;
};

/** The prescriber's pending substitution requests. */
export const mySubstitutionRequests = async (actor: FacilityActor, filter: { status?: 'pending' | 'all' }) => {
  const rows = await db
    .select({ request: substitutionRequests, order: pharmacyOrders, pharmacyName: facilities.name, prescriberUserId: prescriptions.prescriberUserId, firstName: userProfiles.firstName, lastName: userProfiles.lastName })
    .from(substitutionRequests)
    .innerJoin(pharmacyOrders, eq(pharmacyOrders.orderId, substitutionRequests.orderId))
    .innerJoin(prescriptions, eq(prescriptions.prescriptionId, pharmacyOrders.prescriptionId))
    .innerJoin(facilities, eq(facilities.facilityId, pharmacyOrders.facilityId))
    .leftJoin(userProfiles, eq(userProfiles.userId, pharmacyOrders.patientUserId))
    .where(and(eq(prescriptions.prescriberUserId, actor.userId), ...(filter.status === 'all' ? [] : [eq(substitutionRequests.status, 'pending')])))
    .orderBy(desc(substitutionRequests.createdAt))
    .limit(200);
  let catalog: ReturnType<typeof medicineCatalog> | null = null;
  try { catalog = medicineCatalog(); } catch { catalog = null; }
  const describe = (code: string) => {
    const m = catalog?.medicines.find((x) => x.code === code);
    return m ? `${m.name} ${m.strength} ${m.form}` : code;
  };
  return rows.map((r) => ({
    ...r.request,
    original: describe(r.request.originalCode),
    proposed: describe(r.request.proposedCode),
    pharmacyName: r.pharmacyName,
    patientName: [r.firstName, r.lastName].filter(Boolean).join(' '),
    patientUserId: r.order.patientUserId,
    prescriptionId: r.order.prescriptionId,
  }));
};

/** Only the verified prescriber of that prescription can approve or decline. */
export const decideSubstitution = async (actor: FacilityActor, requestId: string, input: { decision: 'approved' | 'declined'; note?: string }) => {
  await assertVerified(actor, ['doctor']);
  const [row] = await db
    .select({ request: substitutionRequests, order: pharmacyOrders, prescriberUserId: prescriptions.prescriberUserId })
    .from(substitutionRequests)
    .innerJoin(pharmacyOrders, eq(pharmacyOrders.orderId, substitutionRequests.orderId))
    .innerJoin(prescriptions, eq(prescriptions.prescriptionId, pharmacyOrders.prescriptionId))
    .where(eq(substitutionRequests.requestId, requestId))
    .limit(1);
  if (!row || row.prescriberUserId !== actor.userId) throw new NotFoundError('Substitution request');
  if (input.decision === 'declined' && !input.note?.trim()) throw new ValidationError('Say why you decline');
  const [updated] = await db
    .update(substitutionRequests)
    .set({ status: input.decision, decidedBy: actor.userId, decidedAt: new Date(), decisionNote: input.note?.trim() || null })
    .where(and(eq(substitutionRequests.requestId, requestId), eq(substitutionRequests.status, 'pending')))
    .returning();
  if (!updated) throw new ConflictError('This request is no longer pending');
  await recordEvent(db, row.order.orderId, `substitution_${input.decision}`, actor.userId, null, null, input.note?.trim() || null);
  void notifyFacilityRoles(row.order.facilityId, {
    kind: 'substitution_decided',
    title: `Substitution ${input.decision}`,
    body: `The prescriber ${input.decision} a substitution request.`,
    path: `/facility/${row.order.facilityId}/pharmacy-orders/${row.order.orderId}`,
  }, ['pharmacist']);
  return updated;
};

// ---------------------------------------------------------------------------
// PH09: dispensing
// ---------------------------------------------------------------------------

export interface DispenseLineInput {
  itemIndex: number;
  productId: string;
  quantity: number;
  batchNumber?: string;
}

const newCollectionCode = () => String(randomInt(0, 1_000_000)).padStart(6, '0');

/**
 * Records what was handed over for every prescribed item, takes it out of stock and marks the
 * prescription used, in one transaction. A second dispensing of the same prescription fails.
 */
export const dispenseOrder = async (actor: FacilityActor, facilityId: string, orderId: string, lines: DispenseLineInput[], safetyOverrideReason?: string) => {
  await assertPharmacist(actor, facilityId);
  const order = await orderOf(facilityId, orderId);
  if (order.status !== 'accepted') throw new ConflictError(order.status === 'sent' ? 'Accept the order before dispensing' : `This order is ${order.status.replace(/_/g, ' ')}`);

  const result = await db.transaction(async (tx) => {
    // Lock the prescription first: two pharmacies, or two pharmacists, cannot both dispense it.
    const [p] = await tx.select().from(prescriptions).where(eq(prescriptions.prescriptionId, order.prescriptionId)).for('update');
    const check = await checkPrescription(p, order.patientUserId, order.orderId);
    if (check.verdict !== 'valid') throw new ValidationError(`The prescription failed verification: ${check.reason}`);
    if (p.dispensedOrderId) throw new ConflictError('This prescription has already been dispensed');

    const indexes = lines.map((l) => l.itemIndex);
    if (new Set(indexes).size !== indexes.length || indexes.length !== p.items.length || indexes.some((i) => i < 0 || i >= p.items.length)) {
      throw new ValidationError(`Record one line for each of the ${p.items.length} prescribed items`);
    }
    const approved = await tx
      .select()
      .from(substitutionRequests)
      .where(and(eq(substitutionRequests.orderId, orderId), eq(substitutionRequests.status, 'approved')));

    const productIds = [...new Set(lines.map((l) => l.productId))];
    const products = await tx.select().from(pharmacyProducts).where(inArray(pharmacyProducts.productId, productIds)).for('update');
    const stock = await balances(productIds, tx);
    const used = new Map<string, number>();

    const planned = lines.map((l) => {
      const product = products.find((x) => x.productId === l.productId);
      if (!product || product.facilityId !== facilityId) throw new ValidationError('Unknown product');
      if (product.status !== 'active') throw new ValidationError(`${product.brandName} is switched off`);
      if (!Number.isInteger(l.quantity) || l.quantity <= 0) throw new ValidationError('Quantities are whole numbers above zero');
      const prescribed = p.items[l.itemIndex].medicineCode;
      let substitutionId: string | null = null;
      if (product.medicineCode !== prescribed) {
        const sub = approved.find((s) => s.itemIndex === l.itemIndex && s.proposedCode === product.medicineCode);
        if (!sub) throw new AuthorizationError(`${product.brandName} is not the prescribed medicine and no approved substitution covers it`);
        substitutionId = sub.requestId;
      }
      const total = (used.get(product.productId) ?? 0) + l.quantity;
      used.set(product.productId, total);
      const onHand = stock.get(product.productId) ?? 0;
      if (total > onHand) throw new ConflictError(`Only ${onHand} of ${product.brandName} in stock`);
      return { l, product, prescribed, substitutionId };
    });

    // EM16: allergy and interaction checks on what is handed over. A serious finding needs a reason.
    const safety = await checkForPatient(order.patientUserId, planned.map((x) => x.product.medicineCode), { excludePrescriptionId: p.prescriptionId });
    requireOverrideIfSerious(safety, safetyOverrideReason);
    await recordCheck(tx, { patientUserId: order.patientUserId, context: 'dispense', prescriptionId: p.prescriptionId, orderId, actorUserId: actor.userId, check: safety, overrideReason: safetyOverrideReason });

    for (const { l, product, prescribed, substitutionId } of planned) {
      const [line] = await tx
        .insert(dispenseLines)
        .values({
          orderId,
          itemIndex: l.itemIndex,
          prescribedCode: prescribed,
          productId: product.productId,
          dispensedCode: product.medicineCode,
          quantity: l.quantity,
          batchNumber: l.batchNumber ?? null,
          substitutionId,
          dispensedBy: actor.userId,
        })
        .returning();
      await tx.insert(stockMovements).values({
        facilityId,
        productId: product.productId,
        kind: 'dispense',
        quantity: -l.quantity,
        batchNumber: l.batchNumber ?? null,
        orderId,
        dispenseLineId: line.lineId,
        createdBy: actor.userId,
      });
    }
    const now = new Date();
    const [marked] = await tx
      .update(prescriptions)
      .set({ dispensedOrderId: orderId, dispensedAt: now, updatedAt: now })
      .where(and(eq(prescriptions.prescriptionId, p.prescriptionId), isNull(prescriptions.dispensedOrderId)))
      .returning({ id: prescriptions.prescriptionId });
    if (!marked) throw new ConflictError('This prescription has already been dispensed');
    return transition(tx, order, ['accepted'], 'dispensed', actor.userId, 'dispensed', { collectionCode: newCollectionCode() });
  });

  void notifyPatient(
    result,
    'pharmacy_order_dispensed',
    result.fulfilment === 'collection' ? 'Your medicines are ready to collect' : 'Your medicines are ready for delivery',
    result.fulfilment === 'collection' ? 'Show your collection code at the pharmacy.' : 'Give your code to the delivery person when the medicines arrive.',
  );
  return result;
};

// ---------------------------------------------------------------------------
// PH10: collection and delivery
// ---------------------------------------------------------------------------

const checkCode = (order: PharmacyOrder, code: string) => {
  if (!order.collectionCode || order.collectionCode !== code.trim()) throw new ValidationError('The collection code does not match');
};

export type FulfilmentAction = 'collect' | 'dispatch' | 'deliver' | 'delivery_failed' | 'return';
export const FULFILMENT_ACTIONS: FulfilmentAction[] = ['collect', 'dispatch', 'deliver', 'delivery_failed', 'return'];

/**
 * Every order ends in a final state: collected, delivered, returned, rejected or cancelled.
 * A return puts the medicines back in stock and frees the prescription to be sent again.
 */
export const fulfilOrder = async (actor: FacilityActor, facilityId: string, orderId: string, action: FulfilmentAction, input: { code?: string; reason?: string }) => {
  await pharmacyMember(actor, facilityId);
  const order = await orderOf(facilityId, orderId);
  const reason = input.reason?.trim();

  const row = await db.transaction(async (tx) => {
    switch (action) {
      case 'collect':
        if (order.fulfilment !== 'collection') throw new ValidationError('This order is for delivery');
        checkCode(order, input.code ?? '');
        return handedOver(tx, order, await transition(tx, order, ['dispensed'], 'collected', actor.userId, 'collected'));
      case 'dispatch':
        if (order.fulfilment !== 'delivery') throw new ValidationError('This order is for collection');
        return transition(tx, order, ['dispensed', 'delivery_failed'], 'out_for_delivery', actor.userId, 'dispatched', {}, reason);
      case 'deliver':
        checkCode(order, input.code ?? '');
        return handedOver(tx, order, await transition(tx, order, ['out_for_delivery'], 'delivered', actor.userId, 'delivered'));
      case 'delivery_failed':
        if (!reason) throw new ValidationError('Say why the delivery failed');
        return transition(tx, order, ['out_for_delivery'], 'delivery_failed', actor.userId, 'delivery_failed', { decisionReason: reason }, reason);
      case 'return': {
        if (!reason) throw new ValidationError('Say why the medicines are returned');
        const moved = await transition(tx, order, ['dispensed', 'delivery_failed'], 'returned', actor.userId, 'returned', { decisionReason: reason }, reason);
        const lines = await tx.select().from(dispenseLines).where(eq(dispenseLines.orderId, orderId));
        for (const line of lines) {
          await tx.insert(stockMovements).values({
            facilityId,
            productId: line.productId,
            kind: 'return',
            quantity: line.quantity,
            batchNumber: line.batchNumber,
            reason: `Order returned: ${reason}`,
            orderId,
            createdBy: actor.userId,
          });
        }
        await tx
          .update(prescriptions)
          .set({ dispensedOrderId: null, dispensedAt: null, updatedAt: new Date() })
          .where(and(eq(prescriptions.prescriptionId, order.prescriptionId), eq(prescriptions.dispensedOrderId, orderId)));
        return moved;
      }
      default:
        throw new ValidationError('Unknown action');
    }
  });

  const notices: Partial<Record<FulfilmentAction, [string, string]>> = {
    dispatch: ['Your medicines are on their way', 'Have your code ready for the delivery person.'],
    delivery_failed: ['Your delivery did not reach you', 'Open the order to see what happened. The pharmacy will try again or contact you.'],
    return: ['Your order was returned to stock', 'Your prescription can be sent to a pharmacy again while it is valid.'],
  };
  const notice = notices[action];
  if (notice) void notifyPatient(row, `pharmacy_${action}`, notice[0], notice[1]);
  return row;
};

// ---------------------------------------------------------------------------
// PH12: reconciliation
// ---------------------------------------------------------------------------

/**
 * Orders, dispensing and stock side by side for a period, with anything that does not match listed
 * so staff can investigate: dispensing without its stock movement, dispensed orders without lines,
 * orders waiting too long for collection, and negative stock.
 */
export const reconciliation = async (actor: FacilityActor, facilityId: string, period: { from: string; to: string }) => {
  await pharmacyMember(actor, facilityId, PRODUCT_MANAGERS);
  if (period.to < period.from) throw new ValidationError('The end date is before the start date');
  const from = new Date(`${period.from}T00:00:00+02:00`);
  const to = new Date(`${period.to}T23:59:59.999+02:00`);

  const products = await db.select().from(pharmacyProducts).where(eq(pharmacyProducts.facilityId, facilityId));
  const totals = await db
    .select({
      productId: stockMovements.productId,
      kind: stockMovements.kind,
      quantity: sql<number>`sum(${stockMovements.quantity})::int`,
    })
    .from(stockMovements)
    .where(and(eq(stockMovements.facilityId, facilityId), gte(stockMovements.createdAt, from), lte(stockMovements.createdAt, to)))
    .groupBy(stockMovements.productId, stockMovements.kind);
  const stock = await balances(products.map((x) => x.productId));
  const byProduct = products.map((x) => {
    const of = (kind: StockKind) => totals.find((t) => t.productId === x.productId && t.kind === kind)?.quantity ?? 0;
    return {
      productId: x.productId,
      medicineCode: x.medicineCode,
      brandName: x.brandName,
      received: of('receive'),
      dispensed: -of('dispense'),
      returned: of('return'),
      adjusted: of('adjust'),
      expired: -of('expire'),
      stockOnHand: stock.get(x.productId) ?? 0,
    };
  });

  const linesWithoutMovement = await db
    .select({ lineId: dispenseLines.lineId, orderId: dispenseLines.orderId, productId: dispenseLines.productId, quantity: dispenseLines.quantity })
    .from(dispenseLines)
    .innerJoin(pharmacyOrders, eq(pharmacyOrders.orderId, dispenseLines.orderId))
    .leftJoin(stockMovements, eq(stockMovements.dispenseLineId, dispenseLines.lineId))
    .where(and(eq(pharmacyOrders.facilityId, facilityId), isNull(stockMovements.movementId), gte(dispenseLines.createdAt, from), lte(dispenseLines.createdAt, to)));
  const mismatchedQuantities = await db
    .select({ lineId: dispenseLines.lineId, orderId: dispenseLines.orderId, lineQuantity: dispenseLines.quantity, movementQuantity: stockMovements.quantity })
    .from(dispenseLines)
    .innerJoin(stockMovements, eq(stockMovements.dispenseLineId, dispenseLines.lineId))
    .where(and(eq(stockMovements.facilityId, facilityId), sql`${stockMovements.quantity} <> -${dispenseLines.quantity}`, gte(dispenseLines.createdAt, from), lte(dispenseLines.createdAt, to)));
  const dispensedWithoutLines = await db
    .select({ orderId: pharmacyOrders.orderId, status: pharmacyOrders.status })
    .from(pharmacyOrders)
    .leftJoin(dispenseLines, eq(dispenseLines.orderId, pharmacyOrders.orderId))
    .where(and(
      eq(pharmacyOrders.facilityId, facilityId),
      inArray(pharmacyOrders.status, ['dispensed', 'out_for_delivery', 'delivery_failed', 'collected', 'delivered']),
      isNull(dispenseLines.lineId),
    ));
  const staleBefore = new Date(Date.now() - STALE_DISPENSED_DAYS * 86_400_000);
  const waiting = await db
    .select({ orderId: pharmacyOrders.orderId, status: pharmacyOrders.status, updatedAt: pharmacyOrders.updatedAt })
    .from(pharmacyOrders)
    .where(and(eq(pharmacyOrders.facilityId, facilityId), inArray(pharmacyOrders.status, ['dispensed', 'delivery_failed']), lte(pharmacyOrders.updatedAt, staleBefore)));
  const statusCounts = await db
    .select({ status: pharmacyOrders.status, count: sql<number>`count(*)::int` })
    .from(pharmacyOrders)
    .where(and(eq(pharmacyOrders.facilityId, facilityId), gte(pharmacyOrders.createdAt, from), lte(pharmacyOrders.createdAt, to)))
    .groupBy(pharmacyOrders.status);

  const negativeStock = byProduct.filter((x) => x.stockOnHand < 0).map((x) => ({ productId: x.productId, brandName: x.brandName, stockOnHand: x.stockOnHand }));
  const unmatched = {
    linesWithoutMovement,
    mismatchedQuantities,
    dispensedWithoutLines,
    waitingTooLong: waiting,
    negativeStock,
  };
  return {
    period,
    orders: Object.fromEntries(statusCounts.map((s) => [s.status, s.count])),
    products: byProduct,
    unmatched,
    reconciles: Object.values(unmatched).every((list) => list.length === 0),
    staleAfterDays: STALE_DISPENSED_DAYS,
  };
};
