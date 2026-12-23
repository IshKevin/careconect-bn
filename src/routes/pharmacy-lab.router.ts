import { Router, Request, Response, NextFunction } from 'express';
import { districtSchema } from '../utils/rwanda-locations';
import { z } from 'zod';
import { requireAuth, requireRole } from '../middleware/authMiddleware';
import { auditActivity, auditRead } from '../middleware/auditMiddleware';
import { ValidationError } from '../utils/errors';
import { requireFeature } from '../services/feature-flag.service';
import { PHARMACY_ORDER_STATUSES, RESULT_FLAGS } from '../db/schemas';
import {
  cancelMyPharmacyOrder,
  confirmAvailability,
  createProduct,
  decideOrder,
  decideSubstitution,
  dispenseOrder,
  orderSafetyCheck,
  DispenseLineInput,
  FULFILMENT_ACTIONS,
  FulfilmentAction,
  fulfilOrder,
  listMovements,
  listProducts,
  MovementInput,
  myPharmacyOrder,
  myPharmacyOrders,
  mySubstitutionRequests,
  pharmacyDirectory,
  pharmacyInbox,
  pharmacyOrderDetail,
  ProductInput,
  reconciliation,
  recordMovement,
  requestSubstitution,
  sendPrescription,
  SendPrescriptionInput,
  updateProduct,
  verifyOrder,
  withdrawSubstitution,
} from '../services/pharmacy.service';
import {
  cancelLabOrder,
  collectSample,
  createLabTest,
  decideLabOrder,
  discardResult,
  enterResult,
  labInbox,
  labOrderDetail,
  laboratoryDirectory,
  LabOrderInput,
  LabTestInput,
  listLabTests,
  moveSample,
  myLabOrders,
  orderLabTests,
  patientLabOrders,
  releaseResult,
  resultHistory,
  ResultInput,
  retireLabTest,
  SAMPLE_ACTIONS,
  SampleAction,
  submitLabTest,
  updateLabTest,
} from '../services/laboratory.service';

// Section 10: pharmacy and laboratory API.
//   /pharmacy/...           patients choose a pharmacy and track orders; pharmacy staff work their inbox
//   /laboratory/...         laboratory staff work their inbox; patients read released results
//   /clinical/...           (mounted from here) doctors decide substitutions and order lab tests
// Every permission is checked in the services against the database on each request.

const uuid = z.string().uuid();
const date = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Use YYYY-MM-DD');
const text = (max: number) => z.string().trim().min(1).max(max);
const optional = (max: number) => z.string().trim().max(max).optional();

const parse = <S extends z.ZodTypeAny>(schema: S, value: unknown): z.infer<S> => {
  const result = schema.safeParse(value ?? {});
  if (!result.success) {
    throw new ValidationError('Invalid request', result.error.errors.map((e) => ({ field: e.path.join('.'), message: e.message })));
  }
  return result.data;
};
const id = (req: Request, name: string) => parse(uuid, req.params[name]);
const actor = (req: Request) => ({ userId: req.user!.userId, userType: req.user!.userType });
// The collection code proves the patient is the one collecting: only the patient may see it. Staff
// type in what the patient shows them, so every answer to pharmacy staff leaves it out.
const withoutCollectionCode = (value: unknown): unknown => {
  if (Array.isArray(value)) return value.map(withoutCollectionCode);
  if (value && typeof value === 'object' && !(value instanceof Date)) {
    return Object.fromEntries(Object.entries(value).filter(([k]) => k !== 'collectionCode').map(([k, v]) => [k, withoutCollectionCode(v)]));
  }
  return value;
};
// Only patient routes (patientOnly) answer patients, so a patient only ever sees their own orders' codes.
const forPatient = (req: Request) => req.user?.userType === 'patient';

const handle = (fn: (req: Request, res: Response) => Promise<unknown>, status = 200) => async (req: Request, res: Response, next: NextFunction) => {
  try {
    const data = await fn(req, res);
    res.status(status).json({ success: true, data: forPatient(req) ? data : withoutCollectionCode(data), requestId: req.requestId });
  } catch (error) {
    next(error);
  }
};

const patientOnly = requireRole(['patient']);
const doctorOnly = requireRole(['doctor']);

// =============================================================== pharmacy
export const pharmacyRouter = Router();

// ---- patients
pharmacyRouter.get('/directory', requireAuth, handle((req) =>
  pharmacyDirectory(parse(z.object({ district: districtSchema.optional(), deliversTo: districtSchema.optional(), q: optional(100) }), req.query))));

pharmacyRouter.post('/orders', requireAuth, patientOnly, requireFeature('pharmacy_orders'), auditActivity, handle((req) =>
  sendPrescription(req.user!.userId, parse(z.object({
    prescriptionId: uuid,
    facilityId: uuid,
    fulfilment: z.enum(['collection', 'delivery']),
    deliveryAddress: optional(500),
    deliveryDistrict: districtSchema.optional(),
  }).strict(), req.body) as SendPrescriptionInput), 201));
pharmacyRouter.get('/orders/mine', requireAuth, patientOnly, handle((req) => myPharmacyOrders(req.user!.userId)));
pharmacyRouter.get('/orders/mine/:orderId', requireAuth, patientOnly, handle((req) => myPharmacyOrder(req.user!.userId, id(req, 'orderId'))));
pharmacyRouter.post('/orders/mine/:orderId/cancel', requireAuth, patientOnly, auditActivity, handle((req) =>
  cancelMyPharmacyOrder(req.user!.userId, id(req, 'orderId'), (parse(z.object({ reason: optional(500) }).strict(), req.body) as { reason?: string }).reason)));

// ---- pharmacy staff
const productSchema = z.object({
  medicineCode: text(50),
  brandName: text(150),
  packSize: z.string().trim().max(50).nullable().optional(),
  unitPrice: z.number().min(0).max(10_000_000).optional(),
  status: z.enum(['active', 'inactive']).optional(),
}).strict();

pharmacyRouter.get('/:facilityId/products', requireAuth, handle((req) => listProducts(actor(req), id(req, 'facilityId'))));
pharmacyRouter.post('/:facilityId/products', requireAuth, auditActivity, handle((req) =>
  createProduct(actor(req), id(req, 'facilityId'), parse(productSchema, req.body) as ProductInput), 201));
pharmacyRouter.patch('/:facilityId/products/:productId', requireAuth, auditActivity, handle(async (req, res) => {
  const result = await updateProduct(actor(req), id(req, 'facilityId'), id(req, 'productId'), parse(productSchema.omit({ medicineCode: true }).partial(), req.body));
  res.locals.auditChanges = result.changes;
  return result.product;
}));

pharmacyRouter.get('/:facilityId/stock/movements', requireAuth, handle((req) =>
  listMovements(actor(req), id(req, 'facilityId'), parse(z.object({ productId: uuid.optional(), from: date.optional(), to: date.optional() }), req.query))));
pharmacyRouter.post('/:facilityId/stock/movements', requireAuth, auditActivity, handle((req) =>
  recordMovement(actor(req), id(req, 'facilityId'), parse(z.object({
    productId: uuid,
    kind: z.enum(['receive', 'adjust', 'expire']),
    quantity: z.number().int().min(-1_000_000).max(1_000_000),
    batchNumber: optional(50),
    expiryDate: date.optional(),
    reason: optional(500),
  }).strict(), req.body) as MovementInput), 201));
pharmacyRouter.get('/:facilityId/reconciliation', requireAuth, auditRead, handle((req) =>
  reconciliation(actor(req), id(req, 'facilityId'), parse(z.object({ from: date, to: date }), req.query) as { from: string; to: string })));

pharmacyRouter.get('/:facilityId/orders', requireAuth, handle((req) =>
  pharmacyInbox(actor(req), id(req, 'facilityId'), parse(z.object({ status: z.enum([...PHARMACY_ORDER_STATUSES, 'open']).optional() }), req.query))));
pharmacyRouter.get('/:facilityId/orders/:orderId', requireAuth, auditRead, handle(async (req, res) => {
  const detail = await pharmacyOrderDetail(actor(req), id(req, 'facilityId'), id(req, 'orderId'));
  res.locals.auditSubjectUserId = detail.patientUserId;
  return detail;
}));
pharmacyRouter.post('/:facilityId/orders/:orderId/verify', requireAuth, auditActivity, handle((req) =>
  verifyOrder(actor(req), id(req, 'facilityId'), id(req, 'orderId'))));
pharmacyRouter.post('/:facilityId/orders/:orderId/availability', requireAuth, auditActivity, handle((req) =>
  confirmAvailability(actor(req), id(req, 'facilityId'), id(req, 'orderId'), (parse(z.object({
    items: z.array(z.object({
      itemIndex: z.number().int().min(0),
      status: z.enum(['available', 'partial', 'unavailable']),
      quantityAvailable: z.number().int().min(0).nullable().optional(),
    }).strict()).min(1).max(50),
  }).strict(), req.body) as { items: Parameters<typeof confirmAvailability>[3] }).items)));
pharmacyRouter.post('/:facilityId/orders/:orderId/accept', requireAuth, auditActivity, handle((req) =>
  decideOrder(actor(req), id(req, 'facilityId'), id(req, 'orderId'), 'accept')));
pharmacyRouter.post('/:facilityId/orders/:orderId/reject', requireAuth, auditActivity, handle((req) =>
  decideOrder(actor(req), id(req, 'facilityId'), id(req, 'orderId'), 'reject', (parse(z.object({ reason: text(500) }).strict(), req.body) as { reason: string }).reason)));
pharmacyRouter.post('/:facilityId/orders/:orderId/substitutions', requireAuth, auditActivity, handle((req) =>
  requestSubstitution(actor(req), id(req, 'facilityId'), id(req, 'orderId'), parse(z.object({
    itemIndex: z.number().int().min(0),
    proposedCode: text(50),
    reason: text(500),
  }).strict(), req.body) as { itemIndex: number; proposedCode: string; reason: string }), 201));
pharmacyRouter.post('/:facilityId/orders/:orderId/substitutions/:requestId/withdraw', requireAuth, auditActivity, handle((req) =>
  withdrawSubstitution(actor(req), id(req, 'facilityId'), id(req, 'orderId'), id(req, 'requestId'))));
pharmacyRouter.post('/:facilityId/orders/:orderId/dispense', requireAuth, auditActivity, handle((req) =>
  dispenseOrder(actor(req), id(req, 'facilityId'), id(req, 'orderId'), (parse(z.object({
    lines: z.array(z.object({
      itemIndex: z.number().int().min(0),
      productId: uuid,
      quantity: z.number().int().min(1).max(100_000),
      batchNumber: optional(50),
    }).strict()).min(1).max(50),
    safetyOverrideReason: optional(1000),
  }).strict(), req.body) as { lines: DispenseLineInput[]; safetyOverrideReason?: string }).lines, (req.body as { safetyOverrideReason?: string })?.safetyOverrideReason?.trim() || undefined)));
pharmacyRouter.get('/:facilityId/orders/:orderId/safety-check', requireAuth, auditRead, handle(async (req, res) => {
  const { patientUserId, check } = await orderSafetyCheck(actor(req), id(req, 'facilityId'), id(req, 'orderId'));
  res.locals.auditSubjectUserId = patientUserId;
  return check;
}));
pharmacyRouter.post('/:facilityId/orders/:orderId/:action', requireAuth, auditActivity, handle((req) => {
  const action = parse(z.enum(FULFILMENT_ACTIONS as [FulfilmentAction, ...FulfilmentAction[]]), req.params.action);
  return fulfilOrder(actor(req), id(req, 'facilityId'), id(req, 'orderId'), action, parse(z.object({ code: optional(10), reason: optional(500) }).strict(), req.body) as { code?: string; reason?: string });
}));

// =============================================================== laboratory
export const laboratoryRouter = Router();

// ---- patients and clinicians
laboratoryRouter.get('/directory', requireAuth, handle((req) => laboratoryDirectory(parse(z.object({ district: districtSchema.optional(), q: optional(100) }), req.query))));
laboratoryRouter.get('/orders/mine', requireAuth, patientOnly, handle((req) => myLabOrders(req.user!.userId)));
laboratoryRouter.get('/history/mine/:testCode', requireAuth, patientOnly, handle((req) =>
  resultHistory(actor(req), req.user!.userId, parse(text(30), req.params.testCode))));

// ---- laboratory staff
const testSchema = z.object({
  code: text(30),
  name: text(150),
  specimenType: text(50),
  unit: z.string().trim().max(30).nullable().optional(),
  referenceRange: z.string().trim().max(200).nullable().optional(),
  turnaroundHours: z.number().int().min(1).max(24 * 60).nullable().optional(),
  price: z.number().min(0).max(10_000_000).optional(),
}).strict();

laboratoryRouter.get('/:facilityId/tests', requireAuth, handle((req) => listLabTests(actor(req), id(req, 'facilityId'))));
laboratoryRouter.post('/:facilityId/tests', requireAuth, auditActivity, handle((req) =>
  createLabTest(actor(req), id(req, 'facilityId'), parse(testSchema, req.body) as LabTestInput), 201));
laboratoryRouter.patch('/:facilityId/tests/:testId', requireAuth, auditActivity, handle(async (req, res) => {
  const result = await updateLabTest(actor(req), id(req, 'facilityId'), id(req, 'testId'), parse(testSchema.partial(), req.body) as Partial<LabTestInput>);
  res.locals.auditChanges = result.changes;
  return result.test;
}));
laboratoryRouter.post('/:facilityId/tests/:testId/submit', requireAuth, auditActivity, handle((req) => submitLabTest(actor(req), id(req, 'facilityId'), id(req, 'testId'))));
laboratoryRouter.post('/:facilityId/tests/:testId/retire', requireAuth, auditActivity, handle((req) => retireLabTest(actor(req), id(req, 'facilityId'), id(req, 'testId'))));

laboratoryRouter.get('/:facilityId/orders', requireAuth, handle((req) =>
  labInbox(actor(req), id(req, 'facilityId'), parse(z.object({ status: z.enum(['sent', 'accepted', 'in_progress', 'completed', 'rejected', 'cancelled', 'open']).optional() }), req.query))));
laboratoryRouter.get('/:facilityId/orders/:orderId', requireAuth, auditRead, handle(async (req, res) => {
  const detail = await labOrderDetail(actor(req), id(req, 'facilityId'), id(req, 'orderId'));
  res.locals.auditSubjectUserId = detail.patientUserId;
  return detail;
}));
laboratoryRouter.post('/:facilityId/orders/:orderId/accept', requireAuth, auditActivity, handle((req) =>
  decideLabOrder(actor(req), id(req, 'facilityId'), id(req, 'orderId'), 'accept')));
laboratoryRouter.post('/:facilityId/orders/:orderId/reject', requireAuth, auditActivity, handle((req) =>
  decideLabOrder(actor(req), id(req, 'facilityId'), id(req, 'orderId'), 'reject', (parse(z.object({ reason: text(500) }).strict(), req.body) as { reason: string }).reason)));
laboratoryRouter.post('/:facilityId/orders/:orderId/samples', requireAuth, auditActivity, handle((req) =>
  collectSample(actor(req), id(req, 'facilityId'), id(req, 'orderId'), parse(z.object({ specimenType: text(50), note: optional(500) }).strict(), req.body) as { specimenType: string; note?: string }), 201));
laboratoryRouter.post('/:facilityId/samples/:sampleId/:action', requireAuth, auditActivity, handle((req) => {
  const action = parse(z.enum(SAMPLE_ACTIONS as [SampleAction, ...SampleAction[]]), req.params.action);
  return moveSample(actor(req), id(req, 'facilityId'), id(req, 'sampleId'), action, (parse(z.object({ note: optional(500) }).strict(), req.body) as { note?: string }).note);
}));
laboratoryRouter.post('/:facilityId/orders/:orderId/items/:itemId/results', requireAuth, auditActivity, handle((req) =>
  enterResult(actor(req), id(req, 'facilityId'), id(req, 'orderId'), id(req, 'itemId'), parse(z.object({
    value: text(200),
    unit: z.string().trim().max(30).nullable().optional(),
    referenceRange: z.string().trim().max(200).nullable().optional(),
    flag: z.enum(RESULT_FLAGS).nullable().optional(),
    method: text(150),
    comment: z.string().trim().max(1000).nullable().optional(),
    correctionReason: z.string().trim().min(3).max(500).nullable().optional(),
  }).strict(), req.body) as ResultInput), 201));
laboratoryRouter.post('/:facilityId/results/:resultId/release', requireAuth, auditActivity, handle((req) =>
  releaseResult(actor(req), id(req, 'facilityId'), id(req, 'resultId'))));
laboratoryRouter.post('/:facilityId/results/:resultId/discard', requireAuth, auditActivity, handle((req) =>
  discardResult(actor(req), id(req, 'facilityId'), id(req, 'resultId'))));

// =============================================================== clinicians (mounted under /clinical)
export const clinicalPharmacyLabRouter = Router();

clinicalPharmacyLabRouter.get('/substitutions', requireAuth, doctorOnly, handle((req) =>
  mySubstitutionRequests(actor(req), parse(z.object({ status: z.enum(['pending', 'all']).optional() }), req.query))));
clinicalPharmacyLabRouter.post('/substitutions/:requestId/decide', requireAuth, doctorOnly, auditActivity, handle((req) =>
  decideSubstitution(actor(req), id(req, 'requestId'), parse(z.object({ decision: z.enum(['approved', 'declined']), note: optional(500) }).strict(), req.body) as { decision: 'approved' | 'declined'; note?: string })));

clinicalPharmacyLabRouter.post('/lab-orders', requireAuth, doctorOnly, requireFeature('lab_ordering'), auditActivity, handle(async (req, res) => {
  const input = parse(z.object({
    patientUserId: uuid,
    facilityId: uuid,
    testIds: z.array(uuid).min(1).max(30),
    priority: z.enum(['routine', 'urgent']).optional(),
    clinicalNote: optional(1000),
    caseId: uuid.optional(),
  }).strict(), req.body) as LabOrderInput;
  res.locals.auditSubjectUserId = input.patientUserId;
  return orderLabTests(actor(req), input);
}, 201));
clinicalPharmacyLabRouter.post('/lab-orders/:orderId/cancel', requireAuth, doctorOnly, auditActivity, handle((req) =>
  cancelLabOrder(actor(req), id(req, 'orderId'), (parse(z.object({ reason: text(500) }).strict(), req.body) as { reason: string }).reason)));
clinicalPharmacyLabRouter.get('/patients/:patientUserId/lab-orders', requireAuth, requireRole(['doctor', 'nurse']), auditRead, handle(async (req, res) => {
  const patientUserId = id(req, 'patientUserId');
  res.locals.auditSubjectUserId = patientUserId;
  return patientLabOrders(actor(req), patientUserId);
}));
clinicalPharmacyLabRouter.get('/patients/:patientUserId/lab-history/:testCode', requireAuth, requireRole(['doctor', 'nurse']), auditRead, handle(async (req, res) => {
  const patientUserId = id(req, 'patientUserId');
  res.locals.auditSubjectUserId = patientUserId;
  return resultHistory(actor(req), patientUserId, parse(text(30), req.params.testCode));
}));
