import { eq, and, like, or, sql } from 'drizzle-orm';
import { db } from '../config/database';
import { users, userProfiles, doctors, consultations, appointments, invoices } from '../db/schemas';
import {
  InvoiceFilters,
  UpdateInvoice,
  CreateInvoiceRequest,
  InvoiceWithDetails,
  UpdateInvoiceStatusRequest,
  InvoiceSummary,
  MarkInvoiceAsPaid,
  GenerateInvoice,
  OverDueInvoices,
} from '../db/schemas/invoices';
import { NotFoundError, ConflictError, ValidationError, AuthorizationError } from '../utils/errors';
import { v4 as uuidv4 } from 'uuid';
import { hasCareRelationship } from './access.service';
import { emailService } from './email.service';
import { webLink } from './site-url';

type CreatedInvoice = InvoiceWithDetails & { notificationSent: boolean };

export class InvoiceService {
  // Generate invoice number
  private generateInvoiceNumber(): string {
    const timestamp = Date.now().toString(36);
    const random = Math.random().toString(36).substring(2, 5);
    return `INV-${timestamp.toUpperCase()}-${random.toUpperCase()}`;
  }

  // Create an invoice for a completed consultation or directly for a patient in the doctor's care.
  async createInvoice(data: GenerateInvoice, requester?: { userId: string; userType: string }): Promise<CreatedInvoice> {
    const { consultationId, patientId, customAmount, additionalCharges, notes } = data;
    let invoicePatientId: string;
    let doctorId: string;

    if (consultationId) {
      const [consultation] = await db
        .select({
          consultationId: consultations.consultationId,
          patientId: consultations.patientId,
          doctorId: consultations.doctorId,
          appointmentStatus: appointments.appointmentStatus,
        })
        .from(consultations)
        .leftJoin(appointments, eq(consultations.appointmentId, appointments.appointmentId))
        .where(eq(consultations.consultationId, consultationId))
        .limit(1);

      if (!consultation) throw new NotFoundError('Consultation');
      if (consultation.appointmentStatus !== 'completed') {
        throw new ValidationError('Consultation invoices can only be created after the appointment is completed');
      }

      if (requester?.userType === 'doctor') {
        const [self] = await db.select({ doctorId: doctors.doctorId }).from(doctors).where(eq(doctors.userId, requester.userId)).limit(1);
        if (!self || self.doctorId !== consultation.doctorId) {
          throw new AuthorizationError('You can only invoice your own consultations');
        }
      }

      const [existingInvoice] = await db
        .select({ invoiceId: invoices.invoiceId })
        .from(invoices)
        .where(eq(invoices.consultationId, consultationId))
        .limit(1);
      if (existingInvoice) throw new ConflictError('Invoice already exists for this consultation');

      invoicePatientId = consultation.patientId;
      doctorId = consultation.doctorId;
    } else {
      if (!patientId) throw new ValidationError('A patient is required for a standalone invoice');
      if (requester?.userType !== 'doctor') {
        throw new AuthorizationError('Only doctors can issue standalone invoices');
      }

      const [patient] = await db
        .select({ userId: users.userId, userType: users.userType })
        .from(users)
        .where(eq(users.userId, patientId))
        .limit(1);
      if (!patient || patient.userType !== 'patient') throw new NotFoundError('Patient');

      const [self] = await db.select({ doctorId: doctors.doctorId }).from(doctors).where(eq(doctors.userId, requester.userId)).limit(1);
      if (!self) throw new NotFoundError('Doctor');
      if (!(await hasCareRelationship(self.doctorId, patientId))) {
        throw new AuthorizationError('You can only invoice patients in your care');
      }

      invoicePatientId = patientId;
      doctorId = self.doctorId;
    }

    const [doctor] = await db
      .select({ consultationFee: doctors.consultationFee })
      .from(doctors)
      .where(eq(doctors.doctorId, doctorId))
      .limit(1);
    if (!doctor) throw new NotFoundError('Doctor');

    const additionalTotal = (additionalCharges ?? []).reduce((sum, charge) => sum + charge.amount, 0);
    const totalAmount = (customAmount ?? Number(doctor.consultationFee)) + additionalTotal;
    if (!Number.isFinite(totalAmount) || totalAmount <= 0 || totalAmount > 99_999_999.99) {
      throw new ValidationError('Invoice total must be between 0 and 99,999,999.99 RWF');
    }

    const invoiceId = uuidv4();
    const invoiceNumber = this.generateInvoiceNumber();
    const now = new Date();

    await db.insert(invoices).values({
      invoiceId,
      consultationId: consultationId ?? null,
      patientId: invoicePatientId,
      doctorId,
      invoiceNumber,
      notes: notes || null,
      totalAmount: totalAmount.toFixed(2),
      invoiceStatus: 'pending',
      invoiceDate: now.toISOString().split('T')[0],
      createdAt: now,
      updatedAt: now,
    });

    const invoice = await this.getInvoice(invoiceId);
    const notificationSent = await emailService.sendTemplate({
      to: invoice.patient.email,
      template: 'invoice-issued',
      data: {
        invoiceNumber: invoice.invoiceNumber,
        link: webLink('/patient/invoices'),
      },
      idempotencyKey: `invoice-issued-${invoice.invoiceId}`,
    });

    return { ...invoice, notificationSent };
  }

  // List invoices with filters
  async listInvoices(filters: InvoiceFilters) {
    const {
      patientId,
      doctorId,
      invoiceStatus,
      startDate,
      endDate,
      minAmount,
      maxAmount,
      page = 1,
      limit = 10,
    } = filters;

    const baseQuery = db
      .select({
        invoiceId: invoices.invoiceId,
        consultationId: invoices.consultationId,
        patientId: invoices.patientId,
        doctorId: invoices.doctorId,
        invoiceNumber: invoices.invoiceNumber,
        notes: invoices.notes,
        totalAmount: invoices.totalAmount,
        insurerShare: invoices.insurerShare,
        patientShare: invoices.patientShare,
        invoiceStatus: invoices.invoiceStatus,
        invoiceDate: invoices.invoiceDate,
        paidAt: invoices.paidAt,
        createdAt: invoices.createdAt,
        updatedAt: invoices.updatedAt,
        // Patient info
        patientEmail: users.email,
        patientPhone: users.phoneNumber,
        patientFirstName: userProfiles.firstName,
        patientLastName: userProfiles.lastName,
        // Doctor info
        doctorSpecialty: doctors.specialty,
        doctorConsultationFee: doctors.consultationFee,
        // Consultation info
        consultationNotes: consultations.finalNotes,
        appointmentId: consultations.appointmentId,
      })
      .from(invoices)
      .leftJoin(consultations, eq(invoices.consultationId, consultations.consultationId))
      .leftJoin(appointments, eq(consultations.appointmentId, appointments.appointmentId))
      .leftJoin(users, eq(invoices.patientId, users.userId))
      .leftJoin(userProfiles, eq(users.userId, userProfiles.userId))
      .leftJoin(doctors, eq(invoices.doctorId, doctors.doctorId));

    // Build conditions
    const conditions: any[] = [];

    if (patientId) {
      conditions.push(eq(invoices.patientId, patientId));
    }

    if (doctorId) {
      conditions.push(eq(invoices.doctorId, doctorId));
    }

    if (invoiceStatus) {
      conditions.push(eq(invoices.invoiceStatus, invoiceStatus));
    }

    if (startDate) {
      conditions.push(sql`${invoices.invoiceDate} >= ${startDate}`);
    }

    if (endDate) {
      conditions.push(sql`${invoices.invoiceDate} <= ${endDate}`);
    }

    if (minAmount) {
      conditions.push(sql`CAST(${invoices.totalAmount} AS DECIMAL) >= ${minAmount}`);
    }

    if (maxAmount) {
      conditions.push(sql`CAST(${invoices.totalAmount} AS DECIMAL) <= ${maxAmount}`);
    }

    // Apply filters and execute query
    const offset = (page - 1) * limit;
    const results = conditions.length > 0
      ? await baseQuery.where(and(...conditions)).limit(limit).offset(offset).orderBy(invoices.createdAt)
      : await baseQuery.limit(limit).offset(offset).orderBy(invoices.createdAt);

    // Get total count
    const countQueryBase = db.select({ count: sql<number>`count(*)` }).from(invoices);
    const totalResult = conditions.length > 0
      ? await countQueryBase.where(and(...conditions))
      : await countQueryBase;
    const total = totalResult[0].count;

    return {
      invoices: results.map((invoice) => ({
        invoiceId: invoice.invoiceId,
        consultationId: invoice.consultationId,
        patientId: invoice.patientId,
        doctorId: invoice.doctorId,
        invoiceNumber: invoice.invoiceNumber,
        notes: invoice.notes,
        totalAmount: invoice.totalAmount,
        // 0030: with an insurer split (for example Mutuelle de Santé) the patient pays only their share.
        insurerShare: invoice.insurerShare,
        patientShare: invoice.patientShare,
        amountDue: invoice.patientShare ?? invoice.totalAmount,
        invoiceStatus: invoice.invoiceStatus,
        invoiceDate: invoice.invoiceDate,
        paidAt: invoice.paidAt,
        createdAt: invoice.createdAt,
        updatedAt: invoice.updatedAt,
        consultation: invoice.consultationId && invoice.appointmentId ? {
          appointmentId: invoice.appointmentId,
          notes: invoice.consultationNotes ?? '',
          appointment: {
            appointmentType: 'consultation' as const,
            scheduledDate: '',
            scheduledTime: '',
          },
        } : null,
        patient: {
          email: invoice.patientEmail,
          phoneNumber: invoice.patientPhone,
          profile: invoice.patientFirstName
            ? {
                firstName: invoice.patientFirstName,
                lastName: invoice.patientLastName,
              }
            : undefined,
        },
        doctor: {
          specialty: invoice.doctorSpecialty,
          consultationFee: invoice.doctorConsultationFee,
          user: {
            email: '',
            profile: undefined,
          },
        },
      })),
      pagination: {
        page,
        limit,
        total,
        pages: Math.ceil(total / limit),
        hasNext: page < Math.ceil(total / limit),
        hasPrev: page > 1,
      },
    };
  }

  // Get invoice by ID with full details
  async getInvoice(invoiceId: string): Promise<InvoiceWithDetails> {
    const result = await db
      .select({
        invoiceId: invoices.invoiceId,
        consultationId: invoices.consultationId,
        patientId: invoices.patientId,
        doctorId: invoices.doctorId,
        invoiceNumber: invoices.invoiceNumber,
        notes: invoices.notes,
        totalAmount: invoices.totalAmount,
        invoiceStatus: invoices.invoiceStatus,
        invoiceDate: invoices.invoiceDate,
        paidAt: invoices.paidAt,
        createdAt: invoices.createdAt,
        updatedAt: invoices.updatedAt,
        // Patient info
        patientEmail: users.email,
        patientPhone: users.phoneNumber,
        patientFirstName: userProfiles.firstName,
        patientLastName: userProfiles.lastName,
        // Doctor info
        doctorSpecialty: doctors.specialty,
        doctorConsultationFee: doctors.consultationFee,
        // Consultation info
        consultationNotes: consultations.finalNotes,
        appointmentId: consultations.appointmentId,
      })
      .from(invoices)
      .leftJoin(consultations, eq(invoices.consultationId, consultations.consultationId))
      .leftJoin(users, eq(invoices.patientId, users.userId))
      .leftJoin(userProfiles, eq(users.userId, userProfiles.userId))
      .leftJoin(doctors, eq(invoices.doctorId, doctors.doctorId))
      .where(eq(invoices.invoiceId, invoiceId))
      .limit(1);

    if (!result[0]) {
      throw new NotFoundError('Invoice');
    }

    const invoice = result[0];
    return {
      invoiceId: invoice.invoiceId,
      consultationId: invoice.consultationId,
      patientId: invoice.patientId,
      doctorId: invoice.doctorId,
      invoiceNumber: invoice.invoiceNumber,
      notes: invoice.notes,
      totalAmount: invoice.totalAmount,
      invoiceStatus: invoice.invoiceStatus,
      invoiceDate: invoice.invoiceDate,
      paidAt: invoice.paidAt,
      createdAt: invoice.createdAt,
      updatedAt: invoice.updatedAt,
      consultation: invoice.consultationId && invoice.appointmentId ? {
        appointmentId: invoice.appointmentId,
        notes: invoice.consultationNotes ?? '',
        appointment: {
          appointmentType: 'consultation' as const,
          scheduledDate: '',
          scheduledTime: '',
        },
      } : null,
      patient: {
        email: invoice.patientEmail,
        phoneNumber: invoice.patientPhone,
        profile: invoice.patientFirstName
          ? {
              firstName: invoice.patientFirstName,
              lastName: invoice.patientLastName,
            }
          : undefined,
      },
      doctor: {
        specialty: invoice.doctorSpecialty,
        consultationFee: invoice.doctorConsultationFee,
        user: {
          email: '',
          profile: undefined,
        },
      },
    };
  }

  // Update invoice details
  async updateInvoice(invoiceId: string, data: UpdateInvoice): Promise<InvoiceWithDetails> {
    const invoice = await db
      .select()
      .from(invoices)
      .where(eq(invoices.invoiceId, invoiceId))
      .limit(1);

    if (!invoice[0]) {
      throw new NotFoundError('Invoice');
    }

    if (invoice[0].invoiceStatus === 'paid') {
      throw new ValidationError('Cannot update a paid invoice');
    }

    await db
      .update(invoices)
      .set({
        ...data,
        updatedAt: new Date(),
      })
      .where(eq(invoices.invoiceId, invoiceId));

    return this.getInvoice(invoiceId);
  }

  // Update invoice status
  async updateInvoiceStatus(invoiceId: string, data: UpdateInvoiceStatusRequest): Promise<InvoiceWithDetails> {
    const invoice = await db
      .select()
      .from(invoices)
      .where(eq(invoices.invoiceId, invoiceId))
      .limit(1);

    if (!invoice[0]) {
      throw new NotFoundError('Invoice');
    }

    await db
      .update(invoices)
      .set({
        invoiceStatus: data.invoiceStatus,
        paidAt: data.paidAt || (data.invoiceStatus === 'paid' ? new Date() : null),
        updatedAt: new Date(),
      })
      .where(eq(invoices.invoiceId, invoiceId));

    return this.getInvoice(invoiceId);
  }

  // Mark invoice as paid
  async markInvoiceAsPaid(invoiceId: string, data: MarkInvoiceAsPaid): Promise<InvoiceWithDetails> {
    const invoice = await db
      .select()
      .from(invoices)
      .where(eq(invoices.invoiceId, invoiceId))
      .limit(1);

    if (!invoice[0]) {
      throw new NotFoundError('Invoice');
    }

    if (invoice[0].invoiceStatus === 'paid') {
      throw new ValidationError('Invoice is already paid');
    }

    if (invoice[0].invoiceStatus === 'cancelled') {
      throw new ValidationError('Cannot pay a cancelled invoice');
    }

    await db
      .update(invoices)
      .set({
        invoiceStatus: 'paid',
        paidAt: data.paidAt || new Date(),
        updatedAt: new Date(),
      })
      .where(eq(invoices.invoiceId, invoiceId));

    return this.getInvoice(invoiceId);
  }

  // Cancel invoice
  async cancelInvoice(invoiceId: string): Promise<InvoiceWithDetails> {
    const invoice = await db
      .select()
      .from(invoices)
      .where(eq(invoices.invoiceId, invoiceId))
      .limit(1);

    if (!invoice[0]) {
      throw new NotFoundError('Invoice');
    }

    if (invoice[0].invoiceStatus === 'paid') {
      throw new ValidationError('Cannot cancel a paid invoice');
    }

    await db
      .update(invoices)
      .set({
        invoiceStatus: 'cancelled',
        updatedAt: new Date(),
      })
      .where(eq(invoices.invoiceId, invoiceId));

    return this.getInvoice(invoiceId);
  }

  // Get patient invoices
  async getPatientInvoices(patientId: string, filters: Pick<InvoiceFilters, 'invoiceStatus' | 'startDate' | 'endDate' | 'page' | 'limit'>) {
    return this.listInvoices({
      ...filters,
      patientId,
    });
  }

  // Get doctor invoices
  async getDoctorInvoices(doctorId: string, filters: Pick<InvoiceFilters, 'invoiceStatus' | 'startDate' | 'endDate' | 'page' | 'limit'>) {
    return this.listInvoices({
      ...filters,
      doctorId,
    });
  }

  // Get overdue invoices
  async getOverdueInvoices(filters: OverDueInvoices) {
    const { daysOverdue = 30, page = 1, limit = 10 } = filters;
    const overdueDate = new Date();
    overdueDate.setDate(overdueDate.getDate() - daysOverdue);
    
    return this.listInvoices({
      invoiceStatus: 'pending',
      endDate: overdueDate.toISOString().split('T')[0],
      page,
      limit,
    });
  }

  // Get invoice summary for reports
  async getInvoiceSummary(invoiceId: string): Promise<InvoiceSummary> {
    const invoiceData = await this.getInvoice(invoiceId);
    
    return {
      invoiceId: invoiceData.invoiceId,
      invoiceNumber: invoiceData.invoiceNumber,
      patientName: invoiceData.patient.profile 
        ? `${invoiceData.patient.profile.firstName} ${invoiceData.patient.profile.lastName}`
        : 'Unknown Patient',
      doctorName: invoiceData.doctor.user.profile
        ? `${invoiceData.doctor.user.profile.firstName} ${invoiceData.doctor.user.profile.lastName}`
        : 'Unknown Doctor',
      totalAmount: invoiceData.totalAmount,
      invoiceStatus: invoiceData.invoiceStatus,
      invoiceDate: invoiceData.invoiceDate,
      paidAt: invoiceData.paidAt,
      notes: invoiceData.notes,
    };
  }

  // Delete invoice (admin only)
  async deleteInvoice(invoiceId: string): Promise<void> {
    const invoice = await db
      .select()
      .from(invoices)
      .where(eq(invoices.invoiceId, invoiceId))
      .limit(1);

    if (!invoice[0]) {
      throw new NotFoundError('Invoice');
    }

    if (invoice[0].invoiceStatus === 'paid') {
      throw new ValidationError('Cannot delete a paid invoice');
    }

    await db.delete(invoices).where(eq(invoices.invoiceId, invoiceId));
  }
}
