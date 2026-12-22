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
import sponsorRouter from './sponsor.router';
import providerRouter from './provider.router';
import refundRouter from './refund.router';
import facilityRouter from './facility.router';
import patientHealthRouter, { emergencyContactPublicRouter } from './patient-health.router';
import intakeRouter, { aiAdminRouter } from './intake.router';
import emergencyRouter, { patientEmergencyRouter } from './emergency.router';
import clinicalRouter, { patientClinicalRouter } from './clinical.router';
import { authRateLimit } from '../middleware/rateLimit';

const router = Router();

router.use(`/api/${config.apiVersion}/auth`, authRouter);
router.use(`/api/${config.apiVersion}/users`, userRouter);
router.use(`/api/${config.apiVersion}/patient`, patientRouter);
router.use(`/api/${config.apiVersion}/patient`, patientHealthRouter);
router.use(`/api/${config.apiVersion}/patient`, intakeRouter);
router.use(`/api/${config.apiVersion}/patient`, patientEmergencyRouter);
router.use(`/api/${config.apiVersion}/emergency`, emergencyRouter);
router.use(`/api/${config.apiVersion}/patient`, patientClinicalRouter);
router.use(`/api/${config.apiVersion}/clinical`, clinicalRouter);
router.use(`/api/${config.apiVersion}/admin/ai`, aiAdminRouter);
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
router.use(`/api/${config.apiVersion}/sponsor`, sponsorRouter);
router.use(`/api/${config.apiVersion}/provider`, providerRouter);
router.use(`/api/${config.apiVersion}/refunds`, refundRouter);
router.use(`/api/${config.apiVersion}/facilities`, facilityRouter);

export { router as apiRouter };