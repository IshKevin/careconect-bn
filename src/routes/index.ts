import { Router } from 'express';
import { config } from '../config/env';

import { authRouter } from './auth.router';
import userRouter from './user.router';
import patientRouter from './patient.router'
import publicRouter from './public.router';
import doctorRouter from './doctor.router';
import appointmentRouter from './appointment.router';
import adminRouter from './admin.router';
import availabilityRouter from './availability.router';
import consultationRouter from './consultation.router';
import invoiceRouter from './invoice.router';
import reportRouter from './report.router';
import searchRouter from './search.router';
import miscRouter from './misc.router';
import paymentRouter from './payment.router';
import webhooksRouter from './webhooks.router';
import providerRouter from './provider.router';
import refundRouter from './refund.router';
import facilityRouter from './facility.router';
import patientHealthRouter, { emergencyContactPublicRouter } from './patient-health.router';
import intakeRouter, { aiAdminRouter } from './intake.router';
import emergencyRouter, { patientEmergencyRouter } from './emergency.router';
import clinicalRouter, { patientClinicalRouter } from './clinical.router';
import { clinicalMedicinesRouter, patientMedicinesRouter } from './medicines.router';
import { clinicalPharmacyLabRouter, laboratoryRouter, pharmacyRouter } from './pharmacy-lab.router';
import { aiConfigRouter, incidentRouter, platformAdminRouter, supportRouter } from './platform-admin.router';
import analyticsExportRouter from './analytics-export.router';
import eventsRouter from './events.router';
import { careCoordinationRouter } from './care-coordination.router';
import { fhirRouter } from './fhir.router';
import { notificationsRouter } from './notifications.router';
import { accessRouter, patientAccessRouter } from './access.router';
import { authRateLimit } from '../middleware/rateLimit';
import { filesRouter } from './files.router';
import { createUssdRouter } from './ussd.router';
import { ussdDeps } from '../services/ussd/data';
import { clinicalSupportRouter, contentAdminRouter, patientSupportRouter } from './patient-support.router';
import { clinicalSignalsRouter, documentSignalsRouter, patientSignalsRouter } from './health-signals.router';
import { dataCollectionAdminRouter, myDataRouter } from './data-insights.router';
import { clinicalIsanoRouter, patientIsanoRouter } from './isano.router';
import { clinicalScreeningRouter, patientScreeningRouter, screeningLinkRouter } from './screening.router';
import { emrRouter } from './emr.router';
import { billingAdminRouter, billingRouter, featuresRouter, payLinkRouter } from './billing.router';
import { featureGate } from '../services/feature-catalogue.service';
import { oversightRouter } from './oversight.router';

const router = Router();

// Owner decision 4: features switched off in the catalogue are refused to patients; paid ones are charged where a use starts.
router.use(featureGate);
router.use(`/api/${config.apiVersion}/auth`, authRouter);
// BOOK-1..5, PAY-1..21, feature catalogue (fixed prefixes, no catch-all parameters).
router.use(`/api/${config.apiVersion}/features`, featuresRouter);
router.use(`/api/${config.apiVersion}/billing`, billingRouter);
router.use(`/api/${config.apiVersion}/pay`, payLinkRouter);
// Owner oversight (platform admins, watch-only; read by the data portal). Fixed prefix, mounted before /admin catch-alls.
router.use(`/api/${config.apiVersion}/admin/oversight`, oversightRouter);
router.use(`/api/${config.apiVersion}/admin`, billingAdminRouter);
router.use(`/api/${config.apiVersion}/users`, userRouter);
// PA10, PB06, PD08, AI08, PD09, EM04, EM11 (mounted first: fixed paths, no catch-all parameters).
router.use(`/api/${config.apiVersion}/patient`, patientSupportRouter);
router.use(`/api/${config.apiVersion}/clinical`, clinicalSupportRouter);
router.use(`/api/${config.apiVersion}/admin`, contentAdminRouter);
// PB07, EM17, EM18, AI11 (fixed paths, no catch-all parameters).
router.use(`/api/${config.apiVersion}/patient`, patientSignalsRouter);
router.use(`/api/${config.apiVersion}/clinical`, clinicalSignalsRouter);
router.use(`/api/${config.apiVersion}`, documentSignalsRouter);
// Isano companion (fixed paths, no catch-all parameters).
router.use(`/api/${config.apiVersion}/patient`, patientIsanoRouter);
router.use(`/api/${config.apiVersion}/clinical`, clinicalIsanoRouter);
router.use(`/api/${config.apiVersion}/patient`, patientScreeningRouter);
router.use(`/api/${config.apiVersion}/clinical`, clinicalScreeningRouter);
router.use(`/api/${config.apiVersion}/screening-link`, authRateLimit, screeningLinkRouter);
// EMR-1..7: patient file and consultation form (fixed prefix, no catch-all parameters).
router.use(`/api/${config.apiVersion}/emr`, emrRouter);
router.use(`/api/${config.apiVersion}/patient`, myDataRouter);
router.use(`/api/${config.apiVersion}/admin`, dataCollectionAdminRouter);
router.use(`/api/${config.apiVersion}/patient`, patientRouter);
router.use(`/api/${config.apiVersion}/patient`, patientHealthRouter);
router.use(`/api/${config.apiVersion}/patient`, intakeRouter);
router.use(`/api/${config.apiVersion}/patient`, patientEmergencyRouter);
router.use(`/api/${config.apiVersion}/emergency`, emergencyRouter);
router.use(`/api/${config.apiVersion}/patient`, patientClinicalRouter);
router.use(`/api/${config.apiVersion}/patient`, patientMedicinesRouter);
router.use(`/api/${config.apiVersion}/clinical`, clinicalMedicinesRouter);
router.use(`/api/${config.apiVersion}/clinical`, clinicalPharmacyLabRouter);
router.use(`/api/${config.apiVersion}/clinical`, clinicalRouter);
router.use(`/api/${config.apiVersion}/pharmacy`, pharmacyRouter);
router.use(`/api/${config.apiVersion}/laboratory`, laboratoryRouter);
router.use(`/api/${config.apiVersion}/admin/ai`, aiAdminRouter);
router.use(`/api/${config.apiVersion}/admin/ai`, aiConfigRouter);
router.use(`/api/${config.apiVersion}/admin`, platformAdminRouter);
router.use(`/api/${config.apiVersion}/support`, supportRouter);
router.use(`/api/${config.apiVersion}/analytics`, analyticsExportRouter);
router.use(`/api/${config.apiVersion}/events`, eventsRouter);
router.use(`/api/${config.apiVersion}/incidents`, incidentRouter);
router.use(`/api/${config.apiVersion}`, careCoordinationRouter);
router.use(`/api/${config.apiVersion}/fhir`, fhirRouter);
// Physician demo (agent access): permission engine, identification, guardians and caregivers.
router.use(`/api/${config.apiVersion}/access`, accessRouter);
router.use(`/api/${config.apiVersion}/patient`, patientAccessRouter);
router.use(`/api/${config.apiVersion}`, notificationsRouter);
router.use(`/api/${config.apiVersion}`, filesRouter);
// Rwanda access: USSD for basic phones (provider callback and the patient's PIN).
router.use(`/api/${config.apiVersion}/ussd`, createUssdRouter(ussdDeps));
router.use(`/api/${config.apiVersion}/emergency-contacts`, authRateLimit, emergencyContactPublicRouter);
router.use(`/api/${config.apiVersion}/public`, publicRouter);
router.use(`/api/${config.apiVersion}/doctors`, doctorRouter);
router.use(`/api/${config.apiVersion}/appointments`, appointmentRouter);
router.use(`/api/${config.apiVersion}/admin`, adminRouter);
router.use(`/api/${config.apiVersion}/schedule`, availabilityRouter);
router.use(`/api/${config.apiVersion}/consultation`, consultationRouter);
router.use(`/api/${config.apiVersion}/invoice`, invoiceRouter);
router.use(`/api/${config.apiVersion}/reports`, reportRouter);
router.use(`/api/${config.apiVersion}/search`, searchRouter);
router.use(`/api/${config.apiVersion}/misc`, miscRouter);
router.use(`/api/${config.apiVersion}/payments`, paymentRouter);
router.use(`/api/${config.apiVersion}/webhooks`, webhooksRouter);
router.use(`/api/${config.apiVersion}/provider`, providerRouter);
router.use(`/api/${config.apiVersion}/refunds`, refundRouter);
router.use(`/api/${config.apiVersion}/facilities`, facilityRouter);

export { router as apiRouter };