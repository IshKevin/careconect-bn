import { Request, Response, NextFunction } from 'express';
import { ConsultationService } from '../services/consultation.service';
import { videoService } from '../services/video.service';
import {
  assertCanActForPatient,
  assertCanReadMedicalRecord,
  assertCanViewConsultation,
  canWriteMedicalRecord,
  getDoctorIdForUser,
} from '../services/access.service';
import { AuthorizationError } from '../utils/errors';
import { can, scopeFacilities } from '../services/permission.service';
import { createConsultationSchema, updateConsultationSchema } from '../db/schemas/consultations';
import { z } from 'zod';

const consultationService = new ConsultationService();

// PC07: patients (and their guardians) see the doctor's final notes, not the working (interim) notes
// a doctor keeps during a consultation.
const forViewer = <T>(userType: string, value: T): T => {
    if (userType !== 'patient') return value;
    const strip = (item: any) => (item && typeof item === 'object' ? { ...item, interimNotes: undefined } : item);
    const v: any = value;
    if (Array.isArray(v)) return v.map(strip) as T;
    if (v && Array.isArray(v.consultations)) return { ...v, consultations: v.consultations.map(strip) };
    return strip(v);
};

export const createConsultation = async (req: Request, res: Response, next: NextFunction) => {
    try {
        const data = createConsultationSchema.parse(req.body);
        const created = await consultationService.createConsultation(req.user!.userId, data);
        res.status(201).json(created);
    } catch (err) {
        if (err instanceof z.ZodError) {
            res.status(400).json({ success: false, errors: err.errors, requestId: req.requestId });
            return;
        }
        next(err);
    }
};

export const listConsultations = async (req: Request, res: Response, next: NextFunction) => {
    try {
        const filters: any = { ...(req.query as any) };
        delete filters.facilityIds; // set by the server only
        const user = req.user!;
        if (user.userType === 'patient') {
            // Patients (and guardians) list consultations only for a patient they may read.
            const patientId = filters.patientId ?? user.userId;
            await assertCanReadMedicalRecord(user, patientId);
            filters.patientId = patientId;
        } else if (user.userType === 'doctor') {
            const doctorId = await getDoctorIdForUser(user.userId);
            if (!doctorId) throw new AuthorizationError('No doctor profile for this account');
            filters.doctorId = doctorId;
        } else {
            // Everyone else (nurses; never platform admins) only for one patient whose file they may read.
            if (!filters.patientId) throw new AuthorizationError('Consultations are part of the clinical file');
            await assertCanReadMedicalRecord(user, filters.patientId);
            // PF13: a nurse who reaches the patient only through a facility sees that facility's consultations.
            filters.facilityIds = scopeFacilities(await can(user, 'clinical.view', filters.patientId));
        }
        const consultations = await consultationService.listConsultations(filters);
        res.json(forViewer(user.userType, consultations));
    } catch (err) {
        next(err);
    }
};

export const getConsultation = async (req: Request, res: Response, next: NextFunction) => {
    try {
        const consultation = await consultationService.getConsultation(req.params.consultation_id);
        res.locals.auditSubjectUserId = consultation.patientId;
        await assertCanViewConsultation(req.user!, consultation);
        res.json(forViewer(req.user!.userType, consultation));
    } catch (err) {
        next(err);
    }
};

export const updateConsultation = async (req: Request, res: Response, next: NextFunction) => {
    try {
        const data = updateConsultationSchema.parse(req.body);
        const current = await consultationService.getConsultation(req.params.consultation_id);
        const doctorId = await getDoctorIdForUser(req.user!.userId);
        res.locals.auditSubjectUserId = current.patientId;
        if (!doctorId || doctorId !== current.doctorId || !(await canWriteMedicalRecord(req.user!, current.patientId))) {
            throw new AuthorizationError('Only the treating doctor can update this consultation');
        }
        const updated = await consultationService.updateConsultation(req.params.consultation_id, req.user!.userId, data);
        res.json(updated);
    } catch (err) {
        if (err instanceof z.ZodError) {
            res.status(400).json({ success: false, errors: err.errors, requestId: req.requestId });
            return;
        }
        next(err);
    }
};

// completeConsultation removed as createConsultation handles "completing" the medical interaction by creating the record

export const getPatientConsultationHistory = async (req: Request, res: Response, next: NextFunction) => {
    try {
        await assertCanReadMedicalRecord(req.user!, req.params.patientId);
        const history = await consultationService.getPatientConsultationHistory(req.params.patientId, {
            page: req.query.page ? Number(req.query.page) : 1,
            limit: req.query.limit ? Number(req.query.limit) : 10,
            includeNotes: req.query.includeNotes === 'true',
            // PF13: facility-only staff see their own facilities' consultations.
            facilityIds: scopeFacilities(await can(req.user!, 'clinical.view', req.params.patientId)),
        });
        res.json(forViewer(req.user!.userType, history));
    } catch (err) {
        next(err);
    }
};

export const getDoctorConsultations = async (req: Request, res: Response, next: NextFunction) => {
    try {
        // Platform admins no longer read consultations (they hold no clinical access).
        const ownDoctorId = req.user!.userType === 'doctor' ? await getDoctorIdForUser(req.user!.userId) : null;
        if (!ownDoctorId || ownDoctorId !== req.params.doctorId) {
            throw new AuthorizationError('You can only view your own consultations');
        }
        const history = await consultationService.getDoctorConsultations(req.params.doctorId, {
            startDate: req.query.startDate as string,
            endDate: req.query.endDate as string,
            page: req.query.page ? Number(req.query.page) : 1,
            limit: req.query.limit ? Number(req.query.limit) : 10
        });
        res.json(history);
    } catch (err) {
        next(err);
    }
};

export const getConsultationSummary = async (req: Request, res: Response, next: NextFunction) => {
    try {
        const consultation = await consultationService.getConsultation(req.params.consultation_id);
        res.locals.auditSubjectUserId = consultation.patientId;
        await assertCanViewConsultation(req.user!, consultation);
        const summary = await consultationService.getConsultationSummary(req.params.consultation_id);
        res.json(summary);
    } catch (err) {
        next(err);
    }
};

export const joinVideoCall = async (req: Request, res: Response, next: NextFunction) => {
    try {
        const joined = await videoService.joinConsultation(req.params.appointmentId, req.user);
        res.json({ success: true, data: joined, requestId: req.requestId });
    } catch (err) {
        next(err);
    }
};