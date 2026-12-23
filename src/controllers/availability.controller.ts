import { Request, Response, NextFunction } from 'express';
import { eq } from 'drizzle-orm';
import { z } from 'zod';
import { db } from '../config/database';
import { doctorAvailability, doctors } from '../db/schemas';
import { bulkUpdateAvailabilitySchema, insertDoctorAvailabilitySchema, updateDoctorAvailabilitySchema } from '../db/schemas/doctor-availability';
import { AuthorizationError, NotFoundError, ValidationError } from '../utils/errors';
import { AvailabilityService } from '../services/availability.service';

const availabilityService = new AvailabilityService();

// A doctor changes only their own hours; admins may change anyone's. Bodies are validated here.
const isAdmin = (req: Request) => ['admin', 'super_admin'].includes(req.user!.userType);

const assertOwnDoctor = async (req: Request, doctorId: string) => {
  if (isAdmin(req)) return;
  const [own] = await db.select({ doctorId: doctors.doctorId }).from(doctors).where(eq(doctors.userId, req.user!.userId)).limit(1);
  if (!own || own.doctorId !== doctorId) throw new AuthorizationError('You can only change your own working hours');
};

const assertOwnAvailability = async (req: Request, availabilityId: string) => {
  if (!z.string().uuid().safeParse(availabilityId).success) throw new NotFoundError('Availability');
  const [row] = await db.select({ doctorId: doctorAvailability.doctorId }).from(doctorAvailability).where(eq(doctorAvailability.availabilityId, availabilityId)).limit(1);
  if (!row) throw new NotFoundError('Availability');
  await assertOwnDoctor(req, row.doctorId);
};

const parse = <T>(schema: z.ZodType<T>, body: unknown): T => {
  const r = schema.safeParse(body);
  if (!r.success) throw new ValidationError(r.error.issues[0]?.message ?? 'Invalid input', r.error.issues.map((i) => ({ field: i.path.join('.'), message: i.message })));
  return r.data;
};

export const getDoctorAvailability = async (req: Request, res: Response, next: NextFunction) => {
    try {
        const slots = await availabilityService.getDoctorAvailability(req.params.doctor_id);
        res.json(slots);
    } catch (err) {
        next(err);
    }
};

export const addAvailability = async (req: Request, res: Response, next: NextFunction) => {
    try {
        await assertOwnDoctor(req, req.params.doctor_id);
        const slot = await availabilityService.addAvailability(parse(insertDoctorAvailabilitySchema, { ...req.body, doctorId: req.params.doctor_id }) as never);
        res.status(201).json(slot);
    } catch (err) {
        next(err);
    }
};

export const updateAvailability = async (req: Request, res: Response, next: NextFunction) => {
    try {
        await assertOwnAvailability(req, req.params.availability_id);
        const updated = await availabilityService.updateAvailability(req.params.availability_id, parse(updateDoctorAvailabilitySchema, req.body) as never);
        res.json(updated);
    } catch (err) {
        next(err);
    }
};

export const updateAvailabilityStatus = async (req: Request, res: Response, next: NextFunction) => {
    try {
        await assertOwnAvailability(req, req.params.availability_id);
        // The web app sends { status: boolean }; { isActive } is accepted too.
        const { status, isActive } = parse(z.object({ status: z.boolean().optional(), isActive: z.boolean().optional() }).refine((b) => b.status !== undefined || b.isActive !== undefined, 'Send status: true or false'), req.body);
        const updated = await availabilityService.updateAvailabilityStatus(req.params.availability_id, (status ?? isActive)!);
        res.json(updated);
    } catch (err) {
        next(err);
    }
};

export const deleteAvailability = async (req: Request, res: Response, next: NextFunction) => {
    try {
        await assertOwnAvailability(req, req.params.availability_id);
        await availabilityService.deleteAvailability(req.params.availability_id);
        res.json({ message: 'Availability slot removed' });
    } catch (err) {
        next(err);
    }
};

export const getAvailableSlots = async (req: Request, res: Response, next: NextFunction) => {
    try {
        const slots = await availabilityService.getAvailableSlots({
            doctorId: (req.params.doctorId || req.query.doctorId) as string,
            date: (req.params.date || req.query.date) as string,
            includeBooked: req.query.includeBooked === 'true'
        });
        res.json(slots);
    } catch (err) {
        next(err);
    }
};

export const bulkUpdateAvailability = async (req: Request, res: Response, next: NextFunction) => {
    try {
        const body = parse(bulkUpdateAvailabilitySchema, req.body);
        await assertOwnDoctor(req, (body as { doctorId: string }).doctorId);
        const updated = await availabilityService.bulkUpdateAvailability(body as never);
        res.json(updated);
    } catch (err) {
        next(err);
    }
};