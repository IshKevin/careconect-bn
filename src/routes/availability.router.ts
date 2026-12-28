import { Router } from 'express';
import { auditActivity } from '../middleware/auditMiddleware';
import * as AvailabilityController from '../controllers/availability.controller';
import { requireAuth, requireDoctor } from '../middleware/authMiddleware';

const router = Router();

router.get('/doctors/:doctor_id/availability', AvailabilityController.getDoctorAvailability);
router.post('/doctors/:doctor_id/availability', requireAuth, requireDoctor, auditActivity, AvailabilityController.addAvailability);
router.patch('/availability/:availability_id', requireAuth, requireDoctor, auditActivity, AvailabilityController.updateAvailability);
router.patch('/availability/:availability_id/status', requireAuth, requireDoctor, auditActivity, AvailabilityController.updateAvailabilityStatus);
router.delete('/availability/:availability_id', requireAuth, requireDoctor, auditActivity, AvailabilityController.deleteAvailability);

router.get('/slots/:doctorId/:date', AvailabilityController.getAvailableSlots);
router.post('/bulk-update', requireAuth, requireDoctor, auditActivity, AvailabilityController.bulkUpdateAvailability);

export default router;