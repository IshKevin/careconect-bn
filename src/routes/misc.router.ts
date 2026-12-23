import { Router } from 'express';
import * as MiscController from '../controllers/misc.controller';
import { requireAuth } from '../middleware/authMiddleware';
import { featuresFor } from '../services/feature-flag.service';

const router = Router();

router.get('/specialties', MiscController.getSpecialties);
router.get('/timezones', MiscController.getTimezones);

router.get('/health-check', MiscController.getHealthCheck);
router.get('/configuration', MiscController.getConfiguration);
// AD14: which switchable features are on for the signed-in user, so the apps can hide what is off.
router.get('/features', requireAuth, (req, res, next) => {
  featuresFor(req.user!.userType).then((data) => res.json({ success: true, data }), next);
});
// PF18: the old placeholder upload returned a made-up link and stored nothing. Files are uploaded
// to the feature that owns them (patient documents, licences, lab results); see files.router.ts.
router.post('/upload-file', requireAuth, (_req, res) => {
  res.status(410).json({ success: false, error: { code: 'GONE', message: 'Upload files to the record they belong to (for example /patient/:userId/documents)' } });
});

export default router;