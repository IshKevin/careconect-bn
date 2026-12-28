import { assertCan, can, type Decision, type PermissionActor } from '../permission.service';
import { getDoctorIdForUser } from '../access.service';
import { professionalStatus } from '../professional.service';
import { AuthorizationError } from '../../utils/errors';

// EMR access: every check goes through the permission engine (permission.service.ts), so the
// "like in a real hospital" matrix applies here exactly as in every other module:
//   - clinical.view   the patient (and guardian), the treating doctor, nurses caring for the patient
//   - clinical.write  the treating doctor (licensed, approved); a consultation itself is written only
//                     by the doctor whose appointment it is
//   - clinical.vitals.write  the treating doctor and nurses caring for the patient
// Platform administrators, other doctors, pharmacists, lab, reception and facility admins are refused.
// Refusals are logged by the engine (ACC-3); allowed reads and writes are audited by the routes.

export type Actor = PermissionActor;

export const assertFileView = (actor: Actor, patientUserId: string): Promise<Decision> =>
  assertCan(actor, 'clinical.view', patientUserId, { message: 'You cannot open this patient file' });

export const assertFileWrite = (actor: Actor, patientUserId: string): Promise<Decision> =>
  assertCan(actor, 'clinical.write', patientUserId, { message: 'Only the treating doctor can write in this patient file' });

export const assertVitalsWrite = (actor: Actor, patientUserId: string): Promise<Decision> =>
  assertCan(actor, 'clinical.vitals.write', patientUserId, { message: 'You cannot record vital signs for this patient' });

export const mayWriteFile = async (actor: Actor, patientUserId: string) => (await can(actor, 'clinical.write', patientUserId)).allowed;
export const mayWriteVitals = async (actor: Actor, patientUserId: string) => (await can(actor, 'clinical.vitals.write', patientUserId)).allowed;

export const isPatientSide = (decision: Decision) => decision.relations.some((r) => r === 'self' || r === 'guardian');

/** The doctor whose appointment the consultation belongs to, and nobody else, writes it. */
export const assertConsultationAuthor = async (actor: Actor, consultation: { doctorId: string; patientId: string }) => {
  if (actor.userType !== 'doctor') throw new AuthorizationError('Only the treating doctor can write this consultation');
  await assertFileWrite(actor, consultation.patientId);
  const ownDoctorId = await getDoctorIdForUser(actor.userId);
  if (!ownDoctorId || ownDoctorId !== consultation.doctorId) {
    throw new AuthorizationError('Only the doctor of this visit can write this consultation');
  }
  return ownDoctorId;
};

/** The licence number a signature or addition carries (the verified medical licence). */
export const signerLicence = async (actor: Actor): Promise<string | null> => {
  const status = await professionalStatus(actor);
  return status.verified && status.licence?.number ? status.licence.number : null;
};
