import { Router } from 'express';
import * as MiscController from '../controllers/misc.controller';
import { requireAuth, requireAdmin } from '../middleware/authMiddleware';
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
router.post('/upload-file', requireAuth, MiscController.uploadFile);
router.post('/send-notification', requireAuth, requireAdmin, MiscController.sendNotification);

export default router;