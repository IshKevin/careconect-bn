import { eq } from 'drizzle-orm';
import { db } from '../config/database';
import { appointments } from '../db/schemas';
import { publishEvent } from './events.service';

// Section 16.2: appointment.booked and appointment.completed. Each appointment produces each at
// most once (the dedupe key is the appointment), wherever the change was made.

type Exec = Pick<typeof db, 'select' | 'execute'>;

const load = async (exec: Exec, appointmentId: string) => {
  const [a] = await exec
    .select({
      patientId: appointments.patientId,
      doctorId: appointments.doctorId,
      facilityId: appointments.facilityId,
      scheduledDate: appointments.scheduledDate,
      scheduledTime: appointments.scheduledTime,
      appointmentType: appointments.appointmentType,
    })
    .from(appointments)
    .where(eq(appointments.appointmentId, appointmentId))
    .limit(1);
  return a ?? null;
};

export const appointmentBooked = async (appointmentId: string, exec: Exec = db) => {
  const a = await load(exec, appointmentId);
  if (!a) return;
  await publishEvent(
    {
      type: 'appointment.booked',
      subjectId: appointmentId,
      data: {
        patientId: a.patientId,
        doctorId: a.doctorId,
        facilityId: a.facilityId ?? null,
        scheduledDate: a.scheduledDate,
        scheduledTime: a.scheduledTime,
        appointmentType: a.appointmentType,
      },
    },
    exec,
  );
};

export const appointmentCompleted = async (appointmentId: string, exec: Exec = db) => {
  const a = await load(exec, appointmentId);
  if (!a) return;
  await publishEvent(
    { type: 'appointment.completed', subjectId: appointmentId, data: { patientId: a.patientId, doctorId: a.doctorId, facilityId: a.facilityId ?? null } },
    exec,
  );
};
