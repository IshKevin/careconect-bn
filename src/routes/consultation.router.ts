import { Router } from 'express';
import * as ConsultationController from '../controllers/consultation.controller';
import { requireAuth, requireDoctor } from '../middleware/authMiddleware';
import { auditActivity, auditRead } from '../middleware/auditMiddleware';

const router = Router();

router.post('/consultations', requireAuth, requireDoctor, auditActivity, ConsultationController.createConsultation);
router.get('/consultations', requireAuth, ConsultationController.listConsultations);
router.get('/consultations/:consultation_id', requireAuth, auditRead, ConsultationController.getConsultation);
router.patch('/consultations/:consultation_id', requireAuth, requireDoctor, auditActivity, ConsultationController.updateConsultation);

// router.post('/consultations/:consultationId/complete', requireAuth, ConsultationController.completeConsultation);
router.get('/consultations/patient/:patientId', requireAuth, auditRead, ConsultationController.getPatientConsultationHistory);
router.get('/consultations/doctor/:doctorId', requireAuth, ConsultationController.getDoctorConsultations);
router.get('/consultations/:consultation_id/summary', requireAuth, auditRead, ConsultationController.getConsultationSummary);

// Video: join window and tokens are checked on the server. Keyed by appointment,
// because a consultation record only exists after the appointment is completed.
router.get('/appointments/:appointmentId/join', requireAuth, ConsultationController.joinVideoCall);

export default router;