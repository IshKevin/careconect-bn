import { Router, Request, Response } from 'express';
import { PatientController } from '../controllers/patient.controller';
import { requireAuth, requirePatient, requireAdmin, requireRole, requireSelfParam, requireMedicalAccess } from '../middleware/authMiddleware';

import { auditRead } from '../middleware/auditMiddleware';

// ACC-6: the answer to any patient write to history, allergies or medicines.
const patientRecordReadOnly = (req: Request, res: Response) => {
  res.status(403).json({
    success: false,
    code: 'PATIENT_RECORD_READ_ONLY',
    message: 'Your medical history, allergies and medicines are recorded by your doctor during a consultation. You can view them, and tell your doctor if something is wrong.',
    requestId: req.requestId,
  });
};

const router = Router();
const patientController = new PatientController();

// All patient routes require authentication and patient role
// Patient profile endpoints
router.get('/profile', requireAuth, requirePatient, patientController.getProfile.bind(patientController));
router.post('/profile', requireAuth, requirePatient, patientController.createOrUpdateProfile.bind(patientController));
router.put('/profile', requireAuth, requirePatient, patientController.createOrUpdateProfile.bind(patientController));

// Complete medical summary
router.get('/medical-summary', requireAuth, requirePatient, patientController.getMedicalSummary.bind(patientController));

// ACC-6 (physician demo): medical history, allergies and medicines are recorded by the doctor during a
// consultation. Patients view them here; every patient write is refused, so an old app cannot change them.
router.get('/medical-history', requireAuth, requirePatient, patientController.getMedicalHistory.bind(patientController));
router.get('/allergies', requireAuth, requirePatient, patientController.getAllergies.bind(patientController));
router.get('/medications', requireAuth, requirePatient, patientController.getMedications.bind(patientController));
router.post('/medical-history', requireAuth, patientRecordReadOnly);
router.delete('/medical-history/:historyId', requireAuth, patientRecordReadOnly);
router.post('/allergies', requireAuth, patientRecordReadOnly);
router.put('/allergies/:allergyId', requireAuth, patientRecordReadOnly);
router.delete('/allergies/:allergyId', requireAuth, patientRecordReadOnly);
router.post('/medications', requireAuth, patientRecordReadOnly);
router.put('/medications/:medicationId', requireAuth, patientRecordReadOnly);
router.put('/medications/:medicationId/status', requireAuth, patientRecordReadOnly);
router.delete('/medications/:medicationId', requireAuth, patientRecordReadOnly);

// Preferences endpoints
router.get('/preferences', requireAuth, requirePatient, patientController.getPreferences.bind(patientController));
router.put('/preferences', requireAuth, requirePatient, patientController.updatePreferences.bind(patientController));

// -------- Onboarding by userId: signed in, and only for the user's own record --------
router.post('/public/:userId/profile', requireAuth, requireSelfParam(), patientController.createOrUpdateProfilePublic.bind(patientController));
router.post('/public/:userId/medical-history', requireAuth, patientRecordReadOnly);
router.post('/public/:userId/allergies', requireAuth, patientRecordReadOnly);
router.post('/public/:userId/medications', requireAuth, patientRecordReadOnly);
router.put('/public/:userId/preferences', requireAuth, requireSelfParam(), patientController.updatePreferencesPublic.bind(patientController));

// -------- Platform admin: identification and preferences only (never the clinical file) --------
router.get('/admin/:userId/profile', requireAuth, requireAdmin, auditRead, patientController.getProfileByUserId.bind(patientController));
router.get('/admin/:userId/preferences', requireAuth, requireAdmin, auditRead, patientController.getPreferencesByUserId.bind(patientController));
// Removed (physician demo, ACC-1): /admin/:userId/medical-summary, /medical-history, /allergies, /medications.
router.get(['/admin/:userId/medical-summary', '/admin/:userId/medical-history', '/admin/:userId/allergies', '/admin/:userId/medications'], requireAuth, requireAdmin, auditRead, (req: Request, res: Response) => {
  res.status(403).json({ success: false, code: 'CLINICAL_ACCESS_DENIED', message: 'Administrators do not have access to patients’ clinical files', requestId: req.requestId });
});

// -------- Clinicians with access (permission engine: licensed treating doctor, nurse at the facility or on the care team) --------
const clinicianRoles = requireRole(['doctor', 'nurse', 'admin', 'super_admin']);
router.get('/doctor/:userId/profile', requireAuth, clinicianRoles, auditRead, requireMedicalAccess(), patientController.getProfileByUserId.bind(patientController));
router.get('/doctor/:userId/medical-summary', requireAuth, clinicianRoles, auditRead, requireMedicalAccess(), patientController.getMedicalSummaryByUserId.bind(patientController));
router.get('/doctor/:userId/medical-history', requireAuth, clinicianRoles, auditRead, requireMedicalAccess(), patientController.getMedicalHistoryByUserId.bind(patientController));
router.get('/doctor/:userId/allergies', requireAuth, clinicianRoles, auditRead, requireMedicalAccess(), patientController.getAllergiesByUserId.bind(patientController));
router.get('/doctor/:userId/medications', requireAuth, clinicianRoles, auditRead, requireMedicalAccess(), patientController.getMedicationsByUserId.bind(patientController));
router.get('/doctor/:userId/preferences', requireAuth, clinicianRoles, auditRead, requireMedicalAccess(), patientController.getPreferencesByUserId.bind(patientController));

export default router;