import { publishEvent } from './events.service';
import { randomBytes } from 'crypto';
import { and, asc, desc, eq, gte, inArray, ne, sql } from 'drizzle-orm';
import { db } from '../config/database';
import {
  clinicalCases,
  facilities,
  labOrderItems,
  labOrders,
  labResults,
  labSampleEvents,
  labSamples,
  labTests,
  organizations,
  userProfiles,
  type LabOrder,
  type LabOrderStatus,
  type LabResult,
  type LabTest,
  type ResultFlag,
  type SampleStatus,
} from '../db/schemas';
import type { MembershipRole } from '../db/schemas/organizations';
import { AuthorizationError, ConflictError, NotFoundError, ValidationError, isUniqueViolation } from '../utils/errors';
import { canReadMedicalRecord } from './access.service';
import { assertFacilityRole, FacilityActor, getEffectiveMembership, getFacilityOrThrow, isPlatformAdmin } from './facility-access.service';
import { assertLicensedOperational, kigaliToday } from './facility-registry.service';
import { notifyFacilityRoles, notifyUsers } from './facility-notification.service';
import { assertVerified, hasVerifiedLicence, nameOf } from './professional.service';
import { filesById } from './file.service';

// Section 10, laboratory (LAB01-LAB08).
//
// A verified doctor who cares for the patient orders approved tests from a licensed laboratory.
// The laboratory tracks each sample, enters results as versions that are never edited, and a second,
// licensed person releases them. Only released results reach the patient and their clinicians; a
// correction is a new version that must be released again. Notices carry no result values.

const LAB_STAFF: MembershipRole[] = ['lab_technician', 'staff', 'facility_admin'];
const RESULT_ROLES: MembershipRole[] = ['lab_technician', 'facility_admin'];
const CATALOGUE_ROLES: MembershipRole[] = ['lab_technician', 'facility_admin'];

export const labMember = async (actor: FacilityActor, facilityId: string, roles: MembershipRole[] = LAB_STAFF) => {
  const context = await assertFacilityRole(actor, facilityId, roles);
  if (context.facility.facilityType !== 'laboratory') throw new ValidationError(`${context.facility.name} is not a laboratory`);
  return context;
};

/** LAB05/LAB06: entering and releasing results need a laboratory role here and a verified laboratory licence. */
export const assertResultAuthor = async (actor: FacilityActor, facilityId: string) => {
  const context = await getFacilityOrThrow(facilityId);
  if (context.facility.facilityType !== 'laboratory') throw new ValidationError(`${context.facility.name} is not a laboratory`);
  const membership = await getEffectiveMembership(actor.userId, facilityId);
  if (!membership || !RESULT_ROLES.includes(membership.role)) throw new AuthorizationError('Only this laboratory’s technicians can enter or release results');
  if (!(await hasVerifiedLicence(actor.userId, 'laboratory_licence'))) {
    throw new AuthorizationError('Your laboratory licence is not verified or has expired');
  }
  return context;
};

const orderOf = async (facilityId: string, orderId: string) => {
  const [order] = await db.select().from(labOrders).where(eq(labOrders.orderId, orderId)).limit(1);
  if (!order || order.facilityId !== facilityId) throw new NotFoundError('Lab order');
  return order;
};

const setOrderStatus = async (order: LabOrder, from: LabOrderStatus[], to: LabOrderStatus, extra: Partial<typeof labOrders.$inferInsert> = {}) => {
  if (!from.includes(order.status)) throw new ConflictError(`This order is ${order.status.replace(/_/g, ' ')}`);
  const [row] = await db
    .update(labOrders)
    .set({ ...extra, status: to, updatedAt: new Date() })
    .where(and(eq(labOrders.orderId, order.orderId), inArray(labOrders.status, from)))
    .returning();
  if (!row) throw new ConflictError('Someone else changed this order. Refresh and try again');
  return row;
};

// ---------------------------------------------------------------------------
// LAB02: test catalogue (approved by a platform admin before it can be ordered)
// ---------------------------------------------------------------------------

export interface LabTestInput {
  code: string;
  name: string;
  specimenType: string;
  unit?: string | null;
  referenceRange?: string | null;
  turnaroundHours?: number | null;
  price?: number;
}

export const listLabTests = async (actor: FacilityActor, facilityId: string) => {
  await labMember(actor, facilityId);
  return db.select().from(labTests).where(eq(labTests.facilityId, facilityId)).orderBy(asc(labTests.name));
};

export const createLabTest = async (actor: FacilityActor, facilityId: string, input: LabTestInput) => {
  await labMember(actor, facilityId, CATALOGUE_ROLES);
  try {
    const [row] = await db
      .insert(labTests)
      .values({
        facilityId,
        code: input.code.trim().toUpperCase(),
        name: input.name.trim(),
        specimenType: input.specimenType.trim().toLowerCase(),
        unit: input.unit ?? null,
        referenceRange: input.referenceRange ?? null,
        turnaroundHours: input.turnaroundHours ?? null,
        price: (input.price ?? 0).toFixed(2),
        status: 'draft',
        submittedBy: actor.userId,
      })
      .returning();
    return row;
  } catch (error) {
    if (isUniqueViolation(error)) throw new ConflictError('A test with this code already exists');
    throw error;
  }
};

/** Any change to what a test measures or costs sends an approved test back for approval. */
export const updateLabTest = async (actor: FacilityActor, facilityId: string, testId: string, input: Partial<LabTestInput>) => {
  await labMember(actor, facilityId, CATALOGUE_ROLES);
  const [current] = await db.select().from(labTests).where(eq(labTests.testId, testId)).limit(1);
  if (!current || current.facilityId !== facilityId) throw new NotFoundError('Test');
  if (current.status === 'retired') throw new ConflictError('This test is retired');
  const next = {
    code: input.code?.trim().toUpperCase() ?? current.code,
    name: input.name?.trim() ?? current.name,
    specimenType: input.specimenType?.trim().toLowerCase() ?? current.specimenType,
    unit: input.unit === undefined ? current.unit : input.unit,
    referenceRange: input.referenceRange === undefined ? current.referenceRange : input.referenceRange,
    turnaroundHours: input.turnaroundHours === undefined ? current.turnaroundHours : input.turnaroundHours,
    price: input.price === undefined ? current.price : input.price.toFixed(2),
  };
  const changes: Record<string, { from: unknown; to: unknown }> = {};
  for (const key of Object.keys(next) as (keyof typeof next)[]) {
    if (current[key] !== next[key]) changes[key] = { from: current[key], to: next[key] };
  }
  if (!Object.keys(changes).length) return { test: current, changes };
  const status = current.status === 'approved' ? 'pending_approval' : current.status === 'rejected' ? 'draft' : current.status;
  if (status !== current.status) changes.status = { from: current.status, to: status };
  try {
    const [row] = await db
      .update(labTests)
      .set({ ...next, status, submittedBy: actor.userId, updatedAt: new Date() })
      .where(eq(labTests.testId, testId))
      .returning();
    return { test: row, changes };
  } catch (error) {
    if (isUniqueViolation(error)) throw new ConflictError('A test with this code already exists');
    throw error;
  }
};

export const submitLabTest = async (actor: FacilityActor, facilityId: string, testId: string) => {
  await labMember(actor, facilityId, CATALOGUE_ROLES);
  const [row] = await db
    .update(labTests)
    .set({ status: 'pending_approval', submittedBy: actor.userId, updatedAt: new Date() })
    .where(and(eq(labTests.testId, testId), eq(labTests.facilityId, facilityId), eq(labTests.status, 'draft')))
    .returning();
  if (!row) throw new ConflictError('Only a draft test can be submitted');
  return row;
};

export const retireLabTest = async (actor: FacilityActor, facilityId: string, testId: string) => {
  await labMember(actor, facilityId, CATALOGUE_ROLES);
  const [row] = await db
    .update(labTests)
    .set({ status: 'retired', updatedAt: new Date() })
    .where(and(eq(labTests.testId, testId), eq(labTests.facilityId, facilityId), ne(labTests.status, 'retired')))
    .returning();
  if (!row) throw new ConflictError('This test is already retired');
  return row;
};

export const listPendingLabTests = async () =>
  db
    .select({ test: labTests, facilityName: facilities.name })
    .from(labTests)
    .innerJoin(facilities, eq(facilities.facilityId, labTests.facilityId))
    .where(eq(labTests.status, 'pending_approval'))
    .orderBy(asc(labTests.updatedAt));

export const reviewLabTest = async (actor: FacilityActor, testId: string, decision: 'approve' | 'reject', note?: string) => {
  if (!isPlatformAdmin(actor)) throw new AuthorizationError('Only platform administrators approve laboratory tests');
  if (decision === 'reject' && !note?.trim()) throw new ValidationError('Give a reason for rejecting the test');
  const [test] = await db.select().from(labTests).where(eq(labTests.testId, testId)).limit(1);
  if (!test) throw new NotFoundError('Test');
  if (test.submittedBy === actor.userId) throw new AuthorizationError('You cannot approve a test you submitted');
  const [row] = await db
    .update(labTests)
    .set({ status: decision === 'approve' ? 'approved' : 'rejected', reviewNote: note?.trim() || null, reviewedBy: actor.userId, reviewedAt: new Date(), updatedAt: new Date() })
    .where(and(eq(labTests.testId, testId), eq(labTests.status, 'pending_approval')))
    .returning();
  if (!row) throw new ConflictError('This test is not waiting for approval');
  void notifyFacilityRoles(test.facilityId, {
    kind: decision === 'approve' ? 'lab_test_approved' : 'lab_test_rejected',
    title: decision === 'approve' ? `Test ${test.code} approved` : `Test ${test.code} not approved`,
    body: decision === 'approve' ? `${test.name} can now be ordered.` : `${test.name} was not approved: ${note?.trim()}`,
    path: `/facility/${test.facilityId}/lab-tests`,
  }, CATALOGUE_ROLES);
  return row;
};

/** Licensed laboratories and their approved tests, for clinicians choosing where to send an order. */
export const laboratoryDirectory = async (filters: { district?: string; q?: string }) => {
  const labs = await db
    .select({ facilityId: facilities.facilityId, name: facilities.name, district: facilities.district, address: facilities.address, contactPhone: facilities.contactPhone, openingHours: facilities.openingHours })
    .from(facilities)
    .innerJoin(organizations, eq(organizations.organizationId, facilities.organizationId))
    .where(and(
      eq(facilities.facilityType, 'laboratory'),
      eq(facilities.verificationStatus, 'verified'),
      eq(organizations.status, 'active'),
      gte(facilities.licenceExpiresOn, kigaliToday()),
      ...(filters.district ? [sql`lower(${facilities.district}) = lower(${filters.district})`] : []),
    ))
    .orderBy(asc(facilities.name));
  if (!labs.length) return [];
  const tests = await db
    .select()
    .from(labTests)
    .where(and(inArray(labTests.facilityId, labs.map((l) => l.facilityId)), eq(labTests.status, 'approved')))
    .orderBy(asc(labTests.name));
  const q = filters.q?.toLowerCase();
  return labs
    .map((l) => ({
      ...l,
      tests: tests
        .filter((t) => t.facilityId === l.facilityId)
        .map((t) => ({ testId: t.testId, code: t.code, name: t.name, specimenType: t.specimenType, turnaroundHours: t.turnaroundHours, price: t.price })),
    }))
    .filter((l) => l.tests.length && (!q || l.name.toLowerCase().includes(q) || l.tests.some((t) => t.name.toLowerCase().includes(q) || t.code.toLowerCase() === q)));
};

// ---------------------------------------------------------------------------
// LAB03: ordering (clinicians) and the laboratory inbox
// ---------------------------------------------------------------------------

export interface LabOrderInput {
  patientUserId: string;
  facilityId: string;
  testIds: string[];
  priority?: 'routine' | 'urgent';
  clinicalNote?: string;
  caseId?: string;
}

export const orderLabTests = async (actor: FacilityActor, input: LabOrderInput) => {
  await assertVerified(actor, ['doctor']);
  if (!(await canReadMedicalRecord(actor, input.patientUserId))) throw new AuthorizationError('You do not care for this patient');
  const context = await getFacilityOrThrow(input.facilityId);
  assertLicensedOperational(context, 'laboratory');
  const ids = [...new Set(input.testIds)];
  if (!ids.length) throw new ValidationError('Choose at least one test');
  const tests = await db.select().from(labTests).where(inArray(labTests.testId, ids));
  if (tests.length !== ids.length || tests.some((t) => t.facilityId !== input.facilityId || t.status !== 'approved')) {
    throw new ValidationError(`Only tests approved at ${context.facility.name} can be ordered there`);
  }
  if (input.caseId) {
    const [c] = await db.select().from(clinicalCases).where(eq(clinicalCases.caseId, input.caseId)).limit(1);
    if (!c || c.patientUserId !== input.patientUserId) throw new ValidationError('That case is not about this patient');
  }

  const order = await db.transaction(async (tx) => {
    const [row] = await tx
      .insert(labOrders)
      .values({
        facilityId: input.facilityId,
        patientUserId: input.patientUserId,
        orderedBy: actor.userId,
        caseId: input.caseId ?? null,
        priority: input.priority ?? 'routine',
        clinicalNote: input.clinicalNote?.trim() || null,
      })
      .returning();
    await tx.insert(labOrderItems).values(tests.map((t) => ({ orderId: row.orderId, testId: t.testId, testCode: t.code, testName: t.name, specimenType: t.specimenType })));
    return row;
  });

  void notifyFacilityRoles(input.facilityId, {
    kind: 'lab_order_received',
    title: order.priority === 'urgent' ? 'New urgent lab order' : 'New lab order',
    body: `${tests.length} test(s) ordered.`,
    path: `/facility/${input.facilityId}/lab-orders/${order.orderId}`,
  }, LAB_STAFF);
  void notifyUsers(input.facilityId, [input.patientUserId], {
    kind: 'lab_order_created',
    title: 'Your doctor ordered laboratory tests',
    body: `Go to ${context.facility.name} for your sample. Open the app to see which tests.`,
    path: '/patient/lab-results',
  });
  return presentOrder(order, { releasedOnly: true });
};

/** The ordering doctor can cancel until the laboratory has taken a sample. */
export const cancelLabOrder = async (actor: FacilityActor, orderId: string, reason: string) => {
  const [order] = await db.select().from(labOrders).where(eq(labOrders.orderId, orderId)).limit(1);
  if (!order || order.orderedBy !== actor.userId) throw new NotFoundError('Lab order');
  if (!reason?.trim()) throw new ValidationError('Say why the order is cancelled');
  const row = await setOrderStatus(order, ['sent', 'accepted'], 'cancelled', { decisionReason: reason.trim(), decidedBy: actor.userId });
  void notifyFacilityRoles(order.facilityId, { kind: 'lab_order_cancelled', title: 'A lab order was cancelled', body: 'The ordering doctor cancelled an order.', path: `/facility/${order.facilityId}/lab-orders/${orderId}` }, LAB_STAFF);
  return row;
};

export const labInbox = async (actor: FacilityActor, facilityId: string, filter: { status?: LabOrderStatus | 'open' }) => {
  await labMember(actor, facilityId);
  const status = filter.status ?? 'open';
  const rows = await db
    .select({ order: labOrders, firstName: userProfiles.firstName, lastName: userProfiles.lastName })
    .from(labOrders)
    .leftJoin(userProfiles, eq(userProfiles.userId, labOrders.patientUserId))
    .where(and(
      eq(labOrders.facilityId, facilityId),
      status === 'open' ? inArray(labOrders.status, ['sent', 'accepted', 'in_progress']) : eq(labOrders.status, status),
    ))
    // Urgent first, then oldest first.
    .orderBy(sql`case when ${labOrders.priority} = 'urgent' then 0 else 1 end`, asc(labOrders.createdAt))
    .limit(200);
  const items = rows.length
    ? await db.select().from(labOrderItems).where(inArray(labOrderItems.orderId, rows.map((r) => r.order.orderId)))
    : [];
  return rows.map((r) => ({
    ...r.order,
    patientName: [r.firstName, r.lastName].filter(Boolean).join(' '),
    tests: items.filter((i) => i.orderId === r.order.orderId).map((i) => ({ code: i.testCode, name: i.testName })),
  }));
};

const presentOrder = async (order: LabOrder, opts: { releasedOnly: boolean }) => {
  const [items, samples, facility] = await Promise.all([
    db.select().from(labOrderItems).where(eq(labOrderItems.orderId, order.orderId)).orderBy(asc(labOrderItems.testName)),
    db.select().from(labSamples).where(eq(labSamples.orderId, order.orderId)).orderBy(asc(labSamples.collectedAt)),
    db.select({ name: facilities.name, address: facilities.address, contactPhone: facilities.contactPhone }).from(facilities).where(eq(facilities.facilityId, order.facilityId)).limit(1),
  ]);
  const results = items.length
    ? await db
        .select()
        .from(labResults)
        .where(and(
          inArray(labResults.itemId, items.map((i) => i.itemId)),
          ...(opts.releasedOnly ? [inArray(labResults.status, ['released', 'superseded'])] : []),
        ))
        .orderBy(desc(labResults.version))
    : [];
  const attachments = await filesById(results.map((r) => r.attachmentFileId));
  const people = new Map<string, string>();
  for (const userId of new Set([order.orderedBy, ...results.flatMap((r) => [r.enteredBy, r.releasedBy]).filter(Boolean)])) {
    people.set(userId, await nameOf(userId));
  }
  const shape = (r: LabResult) => ({
    resultId: r.resultId,
    version: r.version,
    status: r.status,
    value: r.value,
    unit: r.unit,
    referenceRange: r.referenceRange,
    flag: r.flag,
    method: r.method,
    comment: r.comment,
    correctionReason: r.correctionReason,
    enteredBy: { userId: r.enteredBy, name: people.get(r.enteredBy) },
    enteredAt: r.enteredAt,
    releasedBy: r.releasedBy ? { userId: r.releasedBy, name: people.get(r.releasedBy) } : null,
    releasedAt: r.releasedAt,
    // PF18: the laboratory's report file, if one was attached (download through /results/:id/file).
    attachment: r.attachmentFileId ? attachments.get(r.attachmentFileId) ?? null : null,
  });
  return {
    orderId: order.orderId,
    patientUserId: order.patientUserId,
    laboratory: { facilityId: order.facilityId, ...facility[0] },
    orderedBy: { userId: order.orderedBy, name: people.get(order.orderedBy) },
    caseId: order.caseId,
    priority: order.priority,
    clinicalNote: order.clinicalNote,
    status: order.status,
    decisionReason: order.decisionReason,
    createdAt: order.createdAt,
    updatedAt: order.updatedAt,
    samples: samples.map((s) => ({ sampleId: s.sampleId, sampleCode: s.sampleCode, specimenType: s.specimenType, status: s.status, rejectedReason: s.rejectedReason, collectedAt: s.collectedAt })),
    tests: items.map((i) => {
      const versions = results.filter((r) => r.itemId === i.itemId);
      const current = versions.find((r) => r.status === 'released') ?? null;
      return {
        itemId: i.itemId,
        testId: i.testId,
        code: i.testCode,
        name: i.testName,
        specimenType: i.specimenType,
        /** The released (final) result, if any. A preliminary result is never shown as final. */
        result: current ? shape(current) : null,
        corrected: Boolean(current && current.version > 1 && versions.some((r) => r.status === 'superseded')),
        versions: versions.map(shape),
      };
    }),
  };
};

/** The laboratory sees the order with every version, including preliminary and discarded ones. */
export const labOrderDetail = async (actor: FacilityActor, facilityId: string, orderId: string) => {
  await labMember(actor, facilityId);
  const order = await orderOf(facilityId, orderId);
  const [patient] = await db.select({ firstName: userProfiles.firstName, lastName: userProfiles.lastName, dateOfBirth: userProfiles.dateOfBirth, gender: userProfiles.gender }).from(userProfiles).where(eq(userProfiles.userId, order.patientUserId)).limit(1);
  const events = await db
    .select({ event: labSampleEvents })
    .from(labSampleEvents)
    .innerJoin(labSamples, eq(labSamples.sampleId, labSampleEvents.sampleId))
    .where(eq(labSamples.orderId, orderId))
    .orderBy(asc(labSampleEvents.createdAt));
  return {
    ...(await presentOrder(order, { releasedOnly: false })),
    patient: { name: [patient?.firstName, patient?.lastName].filter(Boolean).join(' '), dateOfBirth: patient?.dateOfBirth ?? null, gender: patient?.gender ?? null },
    sampleEvents: events.map((e) => e.event),
  };
};

export const decideLabOrder = async (actor: FacilityActor, facilityId: string, orderId: string, decision: 'accept' | 'reject', reason?: string) => {
  const context = await labMember(actor, facilityId);
  const order = await orderOf(facilityId, orderId);
  if (decision === 'reject') {
    if (!reason?.trim()) throw new ValidationError('Give a reason');
    const row = await setOrderStatus(order, ['sent', 'accepted'], 'rejected', { decisionReason: reason.trim(), decidedBy: actor.userId });
    void notifyUsers(facilityId, [order.orderedBy], { kind: 'lab_order_rejected', title: 'A laboratory could not take your order', body: `${context.facility.name} rejected a lab order. Open it to see why.`, path: `/doctor/patients/${order.patientUserId}` });
    void notifyUsers(facilityId, [order.patientUserId], { kind: 'lab_order_rejected', title: 'The laboratory could not take your test order', body: 'Your doctor has been told and will advise you.', path: '/patient/lab-results' });
    return row;
  }
  assertLicensedOperational(context, 'laboratory');
  return setOrderStatus(order, ['sent'], 'accepted', { decidedBy: actor.userId });
};

// ---------------------------------------------------------------------------
// LAB04: samples
// ---------------------------------------------------------------------------

const SAMPLE_FLOW: Record<'receive' | 'process' | 'done' | 'reject', { from: SampleStatus[]; to: SampleStatus }> = {
  receive: { from: ['collected'], to: 'received' },
  process: { from: ['received'], to: 'processing' },
  done: { from: ['processing'], to: 'done' },
  reject: { from: ['collected', 'received', 'processing'], to: 'rejected' },
};
export type SampleAction = keyof typeof SAMPLE_FLOW;
export const SAMPLE_ACTIONS = Object.keys(SAMPLE_FLOW) as SampleAction[];

const newSampleCode = () => `S${kigaliToday().slice(2).replace(/-/g, '')}-${randomBytes(3).toString('hex').toUpperCase()}`;

export const collectSample = async (actor: FacilityActor, facilityId: string, orderId: string, input: { specimenType: string; note?: string }) => {
  const context = await labMember(actor, facilityId);
  assertLicensedOperational(context, 'laboratory');
  const order = await orderOf(facilityId, orderId);
  if (!['accepted', 'in_progress'].includes(order.status)) throw new ConflictError(order.status === 'sent' ? 'Accept the order first' : `This order is ${order.status.replace(/_/g, ' ')}`);
  const specimenType = input.specimenType.trim().toLowerCase();
  const items = await db.select().from(labOrderItems).where(eq(labOrderItems.orderId, orderId));
  if (!items.some((i) => i.specimenType === specimenType)) throw new ValidationError(`No test on this order needs a ${specimenType} sample`);

  return db.transaction(async (tx) => {
    let sample: typeof labSamples.$inferSelect;
    for (let attempt = 0; ; attempt += 1) {
      try {
        [sample] = await tx.insert(labSamples).values({ orderId, sampleCode: newSampleCode(), specimenType, collectedBy: actor.userId }).returning();
        break;
      } catch (error) {
        if (!isUniqueViolation(error) || attempt >= 4) throw error;
      }
    }
    await tx.insert(labSampleEvents).values({ sampleId: sample.sampleId, fromStatus: null, toStatus: 'collected', actorUserId: actor.userId, note: input.note?.trim() || null });
    await tx
      .update(labOrders)
      .set({ status: 'in_progress', updatedAt: new Date() })
      .where(and(eq(labOrders.orderId, orderId), eq(labOrders.status, 'accepted')));
    return sample;
  });
};

export const moveSample = async (actor: FacilityActor, facilityId: string, sampleId: string, action: SampleAction, note?: string) => {
  await labMember(actor, facilityId);
  const [row] = await db
    .select({ sample: labSamples, order: labOrders })
    .from(labSamples)
    .innerJoin(labOrders, eq(labOrders.orderId, labSamples.orderId))
    .where(eq(labSamples.sampleId, sampleId))
    .limit(1);
  if (!row || row.order.facilityId !== facilityId) throw new NotFoundError('Sample');
  if (['cancelled', 'rejected', 'completed'].includes(row.order.status)) throw new ConflictError(`This order is ${row.order.status}`);
  const step = SAMPLE_FLOW[action];
  if (action === 'reject' && !note?.trim()) throw new ValidationError('Say why the sample is rejected');
  if (!step.from.includes(row.sample.status)) throw new ConflictError(`This sample is ${row.sample.status}`);
  return db.transaction(async (tx) => {
    const [updated] = await tx
      .update(labSamples)
      .set({ status: step.to, rejectedReason: action === 'reject' ? note.trim() : row.sample.rejectedReason, updatedAt: new Date() })
      .where(and(eq(labSamples.sampleId, sampleId), eq(labSamples.status, row.sample.status)))
      .returning();
    if (!updated) throw new ConflictError('Someone else changed this sample. Refresh and try again');
    await tx.insert(labSampleEvents).values({ sampleId, fromStatus: row.sample.status, toStatus: step.to, actorUserId: actor.userId, note: note?.trim() || null });
    return updated;
  });
};

// ---------------------------------------------------------------------------
// LAB05, LAB06: results
// ---------------------------------------------------------------------------

export interface ResultInput {
  value: string;
  unit?: string | null;
  referenceRange?: string | null;
  flag?: ResultFlag | null;
  method: string;
  comment?: string | null;
  correctionReason?: string | null;
}

/**
 * Enters a preliminary result for one test. It is a new version; nothing is edited. A sample of the
 * right type must have reached the laboratory. Correcting a released result needs a reason.
 */
export const enterResult = async (actor: FacilityActor, facilityId: string, orderId: string, itemId: string, input: ResultInput) => {
  await assertResultAuthor(actor, facilityId);
  const order = await orderOf(facilityId, orderId);
  if (!['in_progress', 'completed'].includes(order.status)) throw new ConflictError(`This order is ${order.status.replace(/_/g, ' ')}`);
  const [item] = await db.select().from(labOrderItems).where(and(eq(labOrderItems.itemId, itemId), eq(labOrderItems.orderId, orderId))).limit(1);
  if (!item) throw new NotFoundError('Test on this order');
  const [sample] = await db
    .select({ id: labSamples.sampleId })
    .from(labSamples)
    .where(and(eq(labSamples.orderId, orderId), eq(labSamples.specimenType, item.specimenType), inArray(labSamples.status, ['received', 'processing', 'done'])))
    .limit(1);
  if (!sample) throw new ValidationError(`No ${item.specimenType} sample has reached the laboratory for this test`);

  const versions = await db.select().from(labResults).where(eq(labResults.itemId, itemId));
  if (versions.some((v) => v.status === 'preliminary')) throw new ConflictError('A result is already waiting for release. Release or discard it first');
  const hasReleased = versions.some((v) => v.status === 'released');
  if (hasReleased && !input.correctionReason?.trim()) throw new ValidationError('This test already has a released result. Give the reason for the correction');
  if (!hasReleased && input.correctionReason) throw new ValidationError('Only a released result can be corrected');
  const version = versions.reduce((max, v) => Math.max(max, v.version), 0) + 1;
  try {
    const [row] = await db
      .insert(labResults)
      .values({
        itemId,
        version,
        value: input.value.trim(),
        unit: input.unit ?? null,
        referenceRange: input.referenceRange ?? null,
        flag: input.flag ?? null,
        method: input.method.trim(),
        comment: input.comment?.trim() || null,
        correctionReason: input.correctionReason?.trim() || null,
        status: 'preliminary',
        enteredBy: actor.userId,
      })
      .returning();
    return row;
  } catch (error) {
    if (isUniqueViolation(error)) throw new ConflictError('Someone else entered a result for this test. Refresh and try again');
    throw error;
  }
};

const resultContext = async (facilityId: string, resultId: string) => {
  const [row] = await db
    .select({ result: labResults, item: labOrderItems, order: labOrders })
    .from(labResults)
    .innerJoin(labOrderItems, eq(labOrderItems.itemId, labResults.itemId))
    .innerJoin(labOrders, eq(labOrders.orderId, labOrderItems.orderId))
    .where(eq(labResults.resultId, resultId))
    .limit(1);
  if (!row || row.order.facilityId !== facilityId) throw new NotFoundError('Result');
  return row;
};

export const discardResult = async (actor: FacilityActor, facilityId: string, resultId: string) => {
  await assertResultAuthor(actor, facilityId);
  await resultContext(facilityId, resultId);
  const [row] = await db
    .update(labResults)
    .set({ status: 'discarded' })
    .where(and(eq(labResults.resultId, resultId), eq(labResults.status, 'preliminary')))
    .returning();
  if (!row) throw new ConflictError('Only a result waiting for release can be discarded');
  return row;
};

/**
 * LAB06/LAB07: a second licensed person releases a preliminary result. A correction replaces the
 * previous released version, which stays in the history. When every test has a released result the
 * order is complete. The patient and the ordering doctor are told results are ready, without values.
 */
export const releaseResult = async (actor: FacilityActor, facilityId: string, resultId: string) => {
  await assertResultAuthor(actor, facilityId);
  const { result, item, order } = await resultContext(facilityId, resultId);
  if (result.status !== 'preliminary') throw new ConflictError(`This result is ${result.status}`);
  if (result.enteredBy === actor.userId) throw new AuthorizationError('A result must be released by someone other than the person who entered it');

  const { released, completed } = await db.transaction(async (tx) => {
    const now = new Date();
    await tx
      .update(labResults)
      .set({ status: 'superseded' })
      .where(and(eq(labResults.itemId, item.itemId), eq(labResults.status, 'released')));
    const [row] = await tx
      .update(labResults)
      .set({ status: 'released', releasedBy: actor.userId, releasedAt: now })
      .where(and(eq(labResults.resultId, resultId), eq(labResults.status, 'preliminary')))
      .returning();
    if (!row) throw new ConflictError('Someone else changed this result. Refresh and try again');
    // Section 16.2: one event per released result (a correction is released again). No values.
    await publishEvent(
      {
        type: 'result.released',
        subjectId: order.orderId,
        dedupeKey: `result.released:${row.resultId}`,
        data: { patientId: order.patientUserId, laboratoryFacilityId: facilityId, resultCount: 1 },
      },
      tx,
    );
    const [{ missing }] = await tx
      .select({ missing: sql<number>`count(*)::int` })
      .from(labOrderItems)
      .where(and(
        eq(labOrderItems.orderId, order.orderId),
        sql`not exists (select 1 from lab_results r where r.item_id = ${labOrderItems.itemId} and r.status = 'released')`,
      ));
    let done = false;
    if (missing === 0) {
      const [moved] = await tx
        .update(labOrders)
        .set({ status: 'completed', updatedAt: now })
        .where(and(eq(labOrders.orderId, order.orderId), eq(labOrders.status, 'in_progress')))
        .returning({ id: labOrders.orderId });
      done = Boolean(moved);
    }
    return { released: row, completed: done };
  });

  const corrected = released.version > 1 && Boolean(released.correctionReason);
  const title = corrected ? 'A lab result was corrected' : completed ? 'Your lab results are ready' : 'A lab result is ready';
  void notifyUsers(facilityId, [order.patientUserId], { kind: corrected ? 'lab_result_corrected' : 'lab_result_released', title, body: 'Sign in to see it.', path: '/patient/lab-results' });
  void notifyUsers(facilityId, [order.orderedBy], {
    kind: released.flag === 'critical' ? 'lab_result_critical' : corrected ? 'lab_result_corrected' : 'lab_result_released',
    title: released.flag === 'critical' ? 'Critical lab result for your patient' : corrected ? 'A lab result for your patient was corrected' : 'A lab result for your patient is ready',
    body: 'Sign in to see it.',
    path: `/doctor/patients/${order.patientUserId}`,
  });
  return { result: released, orderCompleted: completed };
};

// ---------------------------------------------------------------------------
// LAB07, LAB08: delivery and history (released results only)
// ---------------------------------------------------------------------------

/** The patient's own lab orders with released results, newest first. */
export const myLabOrders = async (patientUserId: string) => {
  const rows = await db.select().from(labOrders).where(eq(labOrders.patientUserId, patientUserId)).orderBy(desc(labOrders.createdAt)).limit(100);
  return Promise.all(rows.map(async (o) => {
    const shown = await presentOrder(o, { releasedOnly: true });
    // The clinical note is the doctor's working note to the laboratory.
    return { ...shown, clinicalNote: null };
  }));
};

/**
 * Clinicians who care for the patient see their lab orders with released results. Results stay
 * linked to the order (and case) that produced them.
 */
export const patientLabOrders = async (actor: FacilityActor, patientUserId: string) => {
  if (!(await canReadMedicalRecord(actor, patientUserId))) throw new AuthorizationError('You do not care for this patient');
  const rows = await db.select().from(labOrders).where(eq(labOrders.patientUserId, patientUserId)).orderBy(desc(labOrders.createdAt)).limit(200);
  return Promise.all(rows.map((o) => presentOrder(o, { releasedOnly: true })));
};

/** One test's released results over time, for trends ("previous verified results"). */
export const resultHistory = async (actor: FacilityActor, patientUserId: string, testCode: string) => {
  const self = actor.userType === 'patient' && actor.userId === patientUserId;
  if (!self && !(await canReadMedicalRecord(actor, patientUserId))) throw new AuthorizationError('You do not care for this patient');
  return db
    .select({
      orderId: labOrders.orderId,
      laboratory: facilities.name,
      testName: labOrderItems.testName,
      value: labResults.value,
      unit: labResults.unit,
      referenceRange: labResults.referenceRange,
      flag: labResults.flag,
      version: labResults.version,
      releasedAt: labResults.releasedAt,
    })
    .from(labResults)
    .innerJoin(labOrderItems, eq(labOrderItems.itemId, labResults.itemId))
    .innerJoin(labOrders, eq(labOrders.orderId, labOrderItems.orderId))
    .innerJoin(facilities, eq(facilities.facilityId, labOrders.facilityId))
    .where(and(eq(labOrders.patientUserId, patientUserId), sql`upper(${labOrderItems.testCode}) = upper(${testCode})`, eq(labResults.status, 'released')))
    .orderBy(asc(labResults.releasedAt));
};

export type { LabTest };
