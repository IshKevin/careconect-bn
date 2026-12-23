import { Router } from 'express';
import { UserController } from '../controllers/user.controller';
import { requireAuth, requireAdmin, requireSuperAdmin } from '../middleware/authMiddleware';
import { requireOwnershipOrAdmin } from '../middleware/roleMiddleware';
import { auditActivity } from '../middleware/auditMiddleware';

const router = Router();
const userController = new UserController();

// Current user profile endpoints
router.get('/profile', requireAuth, userController.getMe.bind(userController));
router.put('/profile', requireAuth, auditActivity, userController.updateMe.bind(userController));
router.delete('/profile', requireAuth, auditActivity, userController.deleteMe.bind(userController));

// Profile completeness check
router.get('/profile/completeness', requireAuth, userController.getProfileCompleteness.bind(userController));

// User existence check (public endpoint for registration validation)
// Admin only: in public it would tell anyone whether an email or phone number has an account.
router.get('/exists', requireAuth, requireAdmin, userController.checkUserExists.bind(userController));

// Admin endpoints - User management
router.get('/search', requireAuth, requireAdmin, userController.searchUsers.bind(userController));
router.get('/list', requireAuth, requireAdmin, userController.listUsers.bind(userController));
router.post('/', requireAuth, requireAdmin, auditActivity, userController.createUser.bind(userController));

// Get users by type (useful for getting all doctors or patients)
router.get('/type/:userType', requireAuth, requireAdmin, userController.getUsersByType.bind(userController));
router.get('/doctors', requireAuth, requireAdmin, userController.getDoctors.bind(userController));
router.get('/patients', requireAuth, requireAdmin, userController.getPatients.bind(userController));

// User statistics (admin dashboard)
router.get('/stats', requireAuth, requireAdmin, userController.getUserStats.bind(userController));

// Specific user management (admin)
router.get('/:userId/profile', requireAuth, requireAdmin, userController.getUserProfile.bind(userController));
router.put('/:userId/profile', requireAuth, requireAdmin, auditActivity, userController.updateUserProfile.bind(userController));
router.patch('/:userId/role', requireAuth, requireAdmin, auditActivity, userController.updateUserRole.bind(userController));
router.put('/:userId/status', requireAuth, requireAdmin, auditActivity, userController.updateUserStatus.bind(userController));
router.post('/:userId/unlock', requireAuth, requireAdmin, auditActivity, userController.unlockUser.bind(userController));
router.post('/:userId/reset-password', requireAuth, requireSuperAdmin, auditActivity, userController.resetUserPassword.bind(userController));
router.delete('/:userId', requireAuth, requireSuperAdmin, auditActivity, userController.deleteUser.bind(userController));

// Legacy endpoints for backward compatibility
router.get('/me', requireAuth, userController.getMe.bind(userController));
router.patch('/me', requireAuth, auditActivity, userController.updateMe.bind(userController));
router.delete('/me', requireAuth, auditActivity, userController.deleteMe.bind(userController));

export default router;