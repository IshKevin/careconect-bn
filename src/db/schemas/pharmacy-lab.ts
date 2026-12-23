import { pgTable, uuid, varchar, timestamp, integer, numeric, date, jsonb } from 'drizzle-orm/pg-core';

// Section 10: pharmacy and laboratory. See migration 0016_pharmacy_laboratory.sql.
// Permissions and data are defined here, separately from the facility and clinical modules.

export const pharmacyProducts = pgTable('pharmacy_products', {
  productId: uuid('product_id').primaryKey().defaultRandom(),
  facilityId: uuid('facility_id').notNull(),
  medicineCode: varchar('medicine_code', { length: 50 }).notNull(),
  brandName: varchar('brand_name', { length: 150 }).notNull(),
  packSize: varchar('pack_size', { length: 50 }),
  unitPrice: numeric('unit_price', { precision: 10, scale: 2 }).notNull().default('0'),
  status: varchar('status', { length: 20 }).$type<'active' | 'inactive'>().notNull().default('active'),
  createdBy: uuid('created_by'),
  updatedBy: uuid('updated_by'),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
});
export type PharmacyProduct = typeof pharmacyProducts.$inferSelect;

export const PHARMACY_ORDER_STATUSES = [
  'sent', 'accepted', 'dispensed', 'out_for_delivery', 'delivery_failed',
  'collected', 'delivered', 'returned', 'rejected', 'cancelled',
] as const;
export type PharmacyOrderStatus = (typeof PHARMACY_ORDER_STATUSES)[number];
export const OPEN_PHARMACY_ORDER: PharmacyOrderStatus[] = ['sent', 'accepted', 'dispensed', 'out_for_delivery', 'delivery_failed'];
export const FINAL_PHARMACY_ORDER: PharmacyOrderStatus[] = ['collected', 'delivered', 'returned', 'rejected', 'cancelled'];

export interface PrescriptionCheck {
  verdict: 'valid' | 'tampered' | 'cancelled' | 'expired' | 'already_dispensed' | 'prescriber_not_verified' | 'wrong_patient';
  checkedAt: string;
  integrity: 'intact' | 'tampered' | 'unsigned';
  prescriberVerified: boolean;
  reason: string | null;
}

export interface ItemAvailability {
  itemIndex: number;
  medicineCode: string;
  status: 'available' | 'partial' | 'unavailable';
  quantityAvailable: number | null;
  /** Stock the system held at the moment of confirming, for comparison. */
  stockOnHand: number;
}

export const pharmacyOrders = pgTable('pharmacy_orders', {
  orderId: uuid('order_id').primaryKey().defaultRandom(),
  facilityId: uuid('facility_id').notNull(),
  prescriptionId: uuid('prescription_id').notNull(),
  patientUserId: uuid('patient_user_id').notNull(),
  status: varchar('status', { length: 20 }).$type<PharmacyOrderStatus>().notNull().default('sent'),
  fulfilment: varchar('fulfilment', { length: 20 }).$type<'collection' | 'delivery'>().notNull(),
  deliveryAddress: varchar('delivery_address', { length: 500 }),
  deliveryDistrict: varchar('delivery_district', { length: 100 }),
  verification: jsonb('verification').$type<PrescriptionCheck>(),
  verifiedBy: uuid('verified_by'),
  verifiedAt: timestamp('verified_at', { withTimezone: true }),
  availability: jsonb('availability').$type<ItemAvailability[]>(),
  availabilityCheckedBy: uuid('availability_checked_by'),
  availabilityCheckedAt: timestamp('availability_checked_at', { withTimezone: true }),
  decisionReason: varchar('decision_reason', { length: 500 }),
  collectionCode: varchar('collection_code', { length: 10 }),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
});
export type PharmacyOrder = typeof pharmacyOrders.$inferSelect;

export const pharmacyOrderEvents = pgTable('pharmacy_order_events', {
  eventId: uuid('event_id').primaryKey().defaultRandom(),
  orderId: uuid('order_id').notNull(),
  kind: varchar('kind', { length: 40 }).notNull(),
  fromStatus: varchar('from_status', { length: 20 }),
  toStatus: varchar('to_status', { length: 20 }),
  actorUserId: uuid('actor_user_id'),
  note: varchar('note', { length: 1000 }),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
});

export const substitutionRequests = pgTable('substitution_requests', {
  requestId: uuid('request_id').primaryKey().defaultRandom(),
  orderId: uuid('order_id').notNull(),
  itemIndex: integer('item_index').notNull(),
  originalCode: varchar('original_code', { length: 50 }).notNull(),
  proposedCode: varchar('proposed_code', { length: 50 }).notNull(),
  reason: varchar('reason', { length: 500 }).notNull(),
  status: varchar('status', { length: 20 }).$type<'pending' | 'approved' | 'declined' | 'withdrawn'>().notNull().default('pending'),
  requestedBy: uuid('requested_by'),
  decidedBy: uuid('decided_by'),
  decidedAt: timestamp('decided_at', { withTimezone: true }),
  decisionNote: varchar('decision_note', { length: 500 }),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
});

export const dispenseLines = pgTable('dispense_lines', {
  lineId: uuid('line_id').primaryKey().defaultRandom(),
  orderId: uuid('order_id').notNull(),
  itemIndex: integer('item_index').notNull(),
  prescribedCode: varchar('prescribed_code', { length: 50 }).notNull(),
  productId: uuid('product_id').notNull(),
  dispensedCode: varchar('dispensed_code', { length: 50 }).notNull(),
  quantity: integer('quantity').notNull(),
  batchNumber: varchar('batch_number', { length: 50 }),
  substitutionId: uuid('substitution_id'),
  dispensedBy: uuid('dispensed_by'),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
});

export const STOCK_KINDS = ['receive', 'dispense', 'return', 'adjust', 'expire'] as const;
export type StockKind = (typeof STOCK_KINDS)[number];
export const stockMovements = pgTable('stock_movements', {
  movementId: uuid('movement_id').primaryKey().defaultRandom(),
  facilityId: uuid('facility_id').notNull(),
  productId: uuid('product_id').notNull(),
  kind: varchar('kind', { length: 20 }).$type<StockKind>().notNull(),
  quantity: integer('quantity').notNull(),
  batchNumber: varchar('batch_number', { length: 50 }),
  expiryDate: date('expiry_date', { mode: 'string' }),
  reason: varchar('reason', { length: 500 }),
  orderId: uuid('order_id'),
  dispenseLineId: uuid('dispense_line_id'),
  createdBy: uuid('created_by'),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
});

// ------------------------------------------------------------------ laboratory

export type LabTestStatus = 'draft' | 'pending_approval' | 'approved' | 'rejected' | 'retired';
export const labTests = pgTable('lab_tests', {
  testId: uuid('test_id').primaryKey().defaultRandom(),
  facilityId: uuid('facility_id').notNull(),
  code: varchar('code', { length: 30 }).notNull(),
  name: varchar('name', { length: 150 }).notNull(),
  specimenType: varchar('specimen_type', { length: 50 }).notNull(),
  unit: varchar('unit', { length: 30 }),
  referenceRange: varchar('reference_range', { length: 200 }),
  turnaroundHours: integer('turnaround_hours'),
  price: numeric('price', { precision: 10, scale: 2 }).notNull().default('0'),
  status: varchar('status', { length: 20 }).$type<LabTestStatus>().notNull().default('draft'),
  reviewNote: varchar('review_note', { length: 1000 }),
  submittedBy: uuid('submitted_by'),
  reviewedBy: uuid('reviewed_by'),
  reviewedAt: timestamp('reviewed_at', { withTimezone: true }),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
});
export type LabTest = typeof labTests.$inferSelect;

export type LabOrderStatus = 'sent' | 'accepted' | 'in_progress' | 'completed' | 'rejected' | 'cancelled';
export const labOrders = pgTable('lab_orders', {
  orderId: uuid('order_id').primaryKey().defaultRandom(),
  facilityId: uuid('facility_id').notNull(),
  patientUserId: uuid('patient_user_id').notNull(),
  orderedBy: uuid('ordered_by').notNull(),
  caseId: uuid('case_id'),
  priority: varchar('priority', { length: 10 }).$type<'routine' | 'urgent'>().notNull().default('routine'),
  clinicalNote: varchar('clinical_note', { length: 1000 }),
  status: varchar('status', { length: 20 }).$type<LabOrderStatus>().notNull().default('sent'),
  decisionReason: varchar('decision_reason', { length: 500 }),
  decidedBy: uuid('decided_by'),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
});
export type LabOrder = typeof labOrders.$inferSelect;

export const labOrderItems = pgTable('lab_order_items', {
  itemId: uuid('item_id').primaryKey().defaultRandom(),
  orderId: uuid('order_id').notNull(),
  testId: uuid('test_id').notNull(),
  testCode: varchar('test_code', { length: 30 }).notNull(),
  testName: varchar('test_name', { length: 150 }).notNull(),
  specimenType: varchar('specimen_type', { length: 50 }).notNull(),
});

export type SampleStatus = 'collected' | 'received' | 'processing' | 'done' | 'rejected';
export const labSamples = pgTable('lab_samples', {
  sampleId: uuid('sample_id').primaryKey().defaultRandom(),
  orderId: uuid('order_id').notNull(),
  sampleCode: varchar('sample_code', { length: 20 }).notNull(),
  specimenType: varchar('specimen_type', { length: 50 }).notNull(),
  status: varchar('status', { length: 20 }).$type<SampleStatus>().notNull().default('collected'),
  rejectedReason: varchar('rejected_reason', { length: 500 }),
  collectedBy: uuid('collected_by'),
  collectedAt: timestamp('collected_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
});

export const labSampleEvents = pgTable('lab_sample_events', {
  eventId: uuid('event_id').primaryKey().defaultRandom(),
  sampleId: uuid('sample_id').notNull(),
  fromStatus: varchar('from_status', { length: 20 }),
  toStatus: varchar('to_status', { length: 20 }).notNull(),
  actorUserId: uuid('actor_user_id'),
  note: varchar('note', { length: 500 }),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
});

export const RESULT_FLAGS = ['normal', 'low', 'high', 'abnormal', 'critical'] as const;
export type ResultFlag = (typeof RESULT_FLAGS)[number];
export type ResultStatus = 'preliminary' | 'released' | 'superseded' | 'discarded';
export const labResults = pgTable('lab_results', {
  resultId: uuid('result_id').primaryKey().defaultRandom(),
  itemId: uuid('item_id').notNull(),
  version: integer('version').notNull(),
  value: varchar('value', { length: 200 }).notNull(),
  unit: varchar('unit', { length: 30 }),
  referenceRange: varchar('reference_range', { length: 200 }),
  flag: varchar('flag', { length: 10 }).$type<ResultFlag>(),
  method: varchar('method', { length: 150 }).notNull(),
  comment: varchar('comment', { length: 1000 }),
  correctionReason: varchar('correction_reason', { length: 500 }),
  status: varchar('status', { length: 20 }).$type<ResultStatus>().notNull().default('preliminary'),
  enteredBy: uuid('entered_by').notNull(),
  enteredAt: timestamp('entered_at', { withTimezone: true }).notNull().defaultNow(),
  releasedBy: uuid('released_by'),
  releasedAt: timestamp('released_at', { withTimezone: true }),
  // PF18: the laboratory's report file for this version, if any.
  attachmentFileId: uuid('attachment_file_id'),
});
export type LabResult = typeof labResults.$inferSelect;
