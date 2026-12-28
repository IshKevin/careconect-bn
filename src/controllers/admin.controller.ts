import { ZodError } from 'zod';
import { getSettings, updateSettings } from '../services/settings.service';
import { Request, Response, NextFunction } from 'express';
import * as AdminService from '../services/admin.service';

// The signed-in admin; the router's requireAuth guarantees it is set.
const actorOf = (req: Request) => ({ userId: req.user!.userId, userType: req.user!.userType });

export const listUsers = async (req: Request, res: Response, next: NextFunction) => {
    try {
        const users = await AdminService.listUsers(req.query);
        res.json(users);
    } catch (err) {
        next(err);
    }
};

export const getUser = async (req: Request, res: Response, next: NextFunction) => {
    try {
        const user = await AdminService.getUser(req.params.user_id);
        res.json(user);
    } catch (err) {
        next(err);
    }
};

export const updateUser = async (req: Request, res: Response, next: NextFunction) => {
    try {
        const updated = await AdminService.updateUser(actorOf(req), req.params.user_id, req.body);
        // Owner oversight: a role change is named in the audit row (the role only, never other fields).
        if (typeof req.body?.userType === 'string') res.locals.auditChanges = { userType: { to: req.body.userType } };
        res.json(updated);
    } catch (err) {
        next(err);
    }
};

export const updateUserStatus = async (req: Request, res: Response, next: NextFunction) => {
    try {
        const updated = await AdminService.updateUserStatus(actorOf(req), req.params.user_id, req.body?.status);
        if (typeof req.body?.status === 'string') res.locals.auditChanges = { accountStatus: { to: req.body.status } };
        res.json(updated);
    } catch (err) {
        next(err);
    }
};

export const deleteUser = async (req: Request, res: Response, next: NextFunction) => {
    try {
        await AdminService.deleteUser(actorOf(req), req.params.user_id);
        res.json({ message: 'User deleted' });
    } catch (err) {
        next(err);
    }
};

export const getSystemMetrics = async (req: Request, res: Response, next: NextFunction) => {
    try {
        const metrics = await AdminService.getSystemMetrics();
        res.json(metrics);
    } catch (err) {
        next(err);
    }
};

export const getSystemSettings = async (_req: Request, res: Response, next: NextFunction) => {
    try {
        res.json({ success: true, data: await getSettings() });
    } catch (err) {
        next(err);
    }
};

export const updateSystemSettings = async (req: Request, res: Response, next: NextFunction) => {
    try {
        // AD06: password and reason travel with the request but are not settings.
        const { password, reason, ...changes } = (req.body ?? {}) as Record<string, unknown>;
        const before = await getSettings();
        const data = await updateSettings(changes, { userId: req.user!.userId, userType: req.user!.userType }, {
            password: typeof password === 'string' ? password : undefined,
            reason: typeof reason === 'string' ? reason : undefined,
        });
        res.locals.auditChanges = Object.fromEntries(
            Object.keys(changes)
                .filter((k) => (before as unknown as Record<string, unknown>)[k] !== (data as unknown as Record<string, unknown>)[k])
                .map((k) => [k, { from: (before as unknown as Record<string, unknown>)[k], to: (data as unknown as Record<string, unknown>)[k] }]),
        );
        res.json({ success: true, data });
    } catch (err) {
        if (err instanceof ZodError) {
            return res.status(400).json({ success: false, message: err.errors[0]?.message ?? 'Invalid settings', errors: err.errors });
        }
        next(err);
    }
};

export const getAuditLogs = async (req: Request, res: Response, next: NextFunction) => {
    try {
        const logs = await AdminService.getAuditLogs(req.query);
        res.json(logs);
    } catch (err) {
        next(err);
    }
};

export const triggerReportGeneration = async (req: Request, res: Response, next: NextFunction) => {
    try {
        const job = await AdminService.triggerReportGeneration(req.body);
        res.json(job);
    } catch (err) {
        next(err);
    }
};