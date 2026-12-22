import { Router, Request, Response, NextFunction } from 'express';
import { AppointmentController } from '../controllers/appointment.controller';
import { requireAuth, requireAdmin } from '../middleware/authMiddleware';
import { requireRole } from '../middleware/roleMiddleware';
import { auditActivity } from '../middleware/auditMiddleware';
import { requireFeature } from '../services/feature-flag.service';

const router = Router();
const appointmentController = new AppointmentController();

// Patient endpoints
// AD14: booking a facility's service can be switched off; booking a doctor directly cannot.
const facilityBookingFlag = (req: Request, res: Response, next: NextFunction) =>
  req.body?.serviceId ? requireFeature('facility_booking')(req, res, next) : next();
router.post('/book', requireAuth, requireRole(['patient', 'sponsor']), facilityBookingFlag, appointmentController.bookAppointment.bind(appointmentController));
router.get('/my-appointments', requireAuth, requireRole(['patient']), appointmentController.getMyAppointments.bind(appointmentController));
router.put('/:appointmentId/reschedule', requireAuth, requireRole(['patient', 'sponsor']), auditActivity, appointmentController.rescheduleAppointment.bind(appointmentController));
router.put('/:appointmentId/cancel', requireAuth, requireRole(['patient', 'sponsor']), auditActivity, appointmentController.cancelAppointment.bind(appointmentController));

// Doctor endpoints  
router.post('/doctor-book', requireAuth, requireRole(['doctor']), appointmentController.bookAppointmentForDoctor.bind(appointmentController));
router.get('/doctor-appointments', requireAuth, requireRole(['doctor']), appointmentController.getMyDoctorAppointments.bind(appointmentController));
router.put('/:appointmentId/doctor-reschedule', requireAuth, requireRole(['doctor']), appointmentController.rescheduleDoctorAppointment.bind(appointmentController));
router.put('/:appointmentId/status', requireAuth, requireRole(['doctor']), appointmentController.updateAppointmentStatus.bind(appointmentController));

// Public endpoints
router.get('/availability/:doctorId/:date', appointmentController.getAvailableTimeSlots.bind(appointmentController));

// Admin endpoints
router.get('/', requireAuth, requireAdmin, appointmentController.listAppointments.bind(appointmentController));
router.get('/:appointmentId', requireAuth, requireAdmin, appointmentController.getAppointment.bind(appointmentController));
router.put('/:appointmentId', requireAuth, requireAdmin, appointmentController.updateAppointment.bind(appointmentController));
router.delete('/:appointmentId', requireAuth, requireAdmin, appointmentController.deleteAppointment.bind(appointmentController));

export default router;
