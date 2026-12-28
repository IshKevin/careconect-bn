// Export all tables
export {
  patients,
  patientMedicalHistory,
  patientAllergies,
  patientMedications,
  patientPreferences,
  patientFamilyLinks,
  patientsRelations,
  patientMedicalHistoryRelations,
  patientAllergiesRelations,
  patientMedicationsRelations,
  patientPreferencesRelations,
  patientFamilyLinksRelations,
  bloodTypeEnum,
  conditionTypeEnum,
  severityEnum,
  allergenTypeEnum,
  medicationRouteEnum,
  communicationMethodEnum,
  relationshipEnum,
  accessLevelEnum,
} from './patients';

export {
  users,
  userTypeEnum,
  accountStatusEnum,
  insertUserSchema,
  selectUserSchema,
  updateUserSchema,
} from './users';

export {
  userProfiles,
  userProfilesRelations,
  insertUserProfileSchema,
  selectUserProfileSchema,
  updateUserProfileSchema,
} from './user-profiles';

export {
  doctors,
  doctorsRelations,
  insertDoctorSchema,
  selectDoctorSchema,
  updateDoctorSchema,
  doctorWithUserSchema,
} from './doctors';

export {
  doctorAvailability,
  doctorAvailabilityRelations,
  daysOfWeek,
  insertDoctorAvailabilitySchema,
  selectDoctorAvailabilitySchema,
  updateDoctorAvailabilitySchema,
  availabilityWithDoctorSchema,
  timeSlotSchema,
} from './doctor-availability';

export {
  appointments,
  appointmentTypeEnum,
  appointmentStatusEnum,
  appointmentsRelations,
  insertAppointmentSchema,
  selectAppointmentSchema,
  updateAppointmentSchema,
  appointmentWithDetailsSchema,
  bookAppointmentSchema,
  doctorBookAppointmentSchema,
  appointmentFiltersSchema,
} from './appointments';

export {
  consultations,
  consultationsRelations,
  insertConsultationSchema,
  selectConsultationSchema,
  updateConsultationSchema,
  consultationWithDetailsSchema,
  createConsultationSchema,
  consultationFiltersSchema,
  consultationSummarySchema,
} from './consultations';

export {
  invoices,
  invoiceStatusEnum,
  invoicesRelations,
  insertInvoiceSchema,
  selectInvoiceSchema,
  updateInvoiceSchema,
  invoiceWithDetailsSchema,
  createInvoiceSchema,
  updateInvoiceStatusSchema,
  invoiceFiltersSchema,
  invoiceSummarySchema,
  paymentRecordSchema,
} from './invoices';

export {
  paymentTransactions,
  paymentTransactionsRelations,
  paymentProviderEnum,
  paymentTransactionStatusEnum,
} from './payment-transactions';

// Export all types
export type {
  PaymentTransaction,
  NewPaymentTransaction,
  PaymentTransactionStatus,
} from './payment-transactions';

export type {
  User,
  NewUser,
  UpdateUser,
  UserType,
  AccountStatus,
} from './users';

export type {
  UserProfile,
  NewUserProfile,
  UpdateUserProfile,
} from './user-profiles';

export type {
  Doctor,
  NewDoctor,
  UpdateDoctor,
  DoctorWithUser,
  Specialty,
} from './doctors';

export type {
  DoctorAvailability,
  NewDoctorAvailability,
  UpdateDoctorAvailability,
  AvailabilityWithDoctor,
  TimeSlot,
  DayOfWeek,
} from './doctor-availability';

export type {
  Appointment,
  NewAppointment,
  UpdateAppointment,
  AppointmentWithDetails,
  BookAppointmentRequest,
  DoctorBookAppointmentRequest,
  AppointmentFilters,
  AppointmentType,
  AppointmentStatus,
} from './appointments';

export type {
  Consultation,
  NewConsultation,
  UpdateConsultation,
  ConsultationWithDetails,
  CreateConsultationRequest,
  ConsultationFilters,
  ConsultationSummary,
} from './consultations';

export type {
  Invoice,
  NewInvoice,
  UpdateInvoice,
  InvoiceWithDetails,
  CreateInvoiceRequest,
  UpdateInvoiceStatusRequest,
  InvoiceFilters,
  InvoiceSummary,
  PaymentRecord,
  InvoiceStatus,
} from './invoices';

// Common utility schemas
export const paginationSchema = {
  page: { type: 'number', minimum: 1, default: 1 },
  limit: { type: 'number', minimum: 1, maximum: 100, default: 10 },
} as const;

export const timestampSchema = {
  createdAt: { type: 'string', format: 'date-time' },
  updatedAt: { type: 'string', format: 'date-time' },
} as const;
export { emailSuppressions, emailSuppressionReasonEnum } from './email-suppressions';
export type { EmailSuppression } from './email-suppressions';

export {
  sponsorLinks,
  sponsorLinksRelations,
  sponsorLinkStatusEnum,
} from './sponsor-links';

export type { SponsorLink, SponsorLinkStatus } from './sponsor-links';

export { facilities, facilityVerificationEnum, FACILITY_TYPES } from './facilities';
export type { Facility, FacilityVerificationStatus, OpeningHours } from './facilities';
export { refunds, refundsRelations, refundStatusEnum } from './refunds';
export type { Refund, RefundStatus } from './refunds';
export { reconciliationRuns } from './reconciliation';
export type { ReconciliationRun } from './reconciliation';

export { systemSettings } from './system-settings';
export type { SystemSettingsRow } from './system-settings';
export { auditLogs } from './audit-logs';
export type { AuditLog } from './audit-logs';
export { userSessions } from './user-sessions';
export type { UserSession } from './user-sessions';
export {
  organizations,
  organizationStatusEnum,
  departments,
  departmentStatusEnum,
  facilityMemberships,
  membershipStatusEnum,
  membershipRoleEnum,
  ORGANIZATION_TYPES,
} from './organizations';
export type { Organization, OrganizationStatus, Department, FacilityMembership, MembershipRole, MembershipStatus } from './organizations';
export {
  patientEmergencyContacts,
  patientConsents,
  patientMeasurements,
  patientSymptomCheckins,
  carePlans,
  carePlanVersions,
  CARE_PLAN_STATUSES,
} from './patient-health';
export type {
  PatientEmergencyContact,
  PatientConsent,
  PatientMeasurement,
  PatientSymptomCheckin,
  CarePlan,
  CarePlanVersion,
  CarePlanStatus,
  ContactVerificationStatus,
} from './patient-health';
export { intakeSessions, intakeAnswers, aiRuns, aiFeedback, INTAKE_STATUSES, INTAKE_STAGES, AI_CAPABILITIES, AI_FEEDBACK_ACTIONS } from './intake';
export type {
  IntakeSession,
  IntakeAnswer,
  IntakeAnswerValue,
  IntakeProfile,
  IntakeStatus,
  IntakeStage,
  IntakeMode,
  AiRun,
  AiFeedback,
  AiCapability,
  AiFeedbackAction,
} from './intake';
export {
  emergencyCases,
  emergencySignals,
  emergencyCaseEvents,
  emergencyNotifications,
  emergencyResponders,
  TRIAGE_LEVELS,
  CASE_STATUSES,
  OPEN_CASE_STATUSES,
  SIGNAL_SOURCES,
} from './emergency';
export type { EmergencyCase, TriageLevel, CaseLevel, CaseStatus, SignalSource, CaseLocation, NotificationStatus } from './emergency';
export * from './clinical';
export * from './facility-workspace';
export * from './pharmacy-lab';
export * from './platform-admin';
export * from './security';
export * from './files';
export * from './patient-support';
export * from './medicines';
export * from './health-signals';
export * from './phone-access';
export * from './isano';
export * from './screening';
export * from './access';
export * from './emr';
export * from './booking-billing';
export * from './oversight';
