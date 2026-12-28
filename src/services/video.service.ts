import { ConsentRequiredError, hasConsent } from './consent.service';
import { createHmac } from 'crypto';
import { eq, inArray } from 'drizzle-orm';
import * as jwt from 'jsonwebtoken';
import { db } from '../config/database';
import { config } from '../config/env';
import { appointments, doctors, userProfiles, users } from '../db/schemas';
import { isDemoEmail } from '../db/demo-accounts';
import { AuthorizationError, ExternalServiceError, NotFoundError, ValidationError } from '../utils/errors';

// Internal video consultations. Media is WebRTC between the two browsers (encrypted with
// DTLS-SRTP). This service only authorises the call and issues credentials; signalling runs
// on this server (see src/realtime/video-signaling.ts). No third-party video API is used.

// Africa/Kigali is UTC+2 all year (no daylight saving). Appointment times are stored
// as local date and time, so the window is computed with this fixed offset.
const KIGALI_OFFSET = '+02:00';

export const VIDEO_TOKEN_AUDIENCE = 'careconnect-video';

export interface JoinRequester {
  userId: string;
  userType: string;
}

export interface VideoJoinPayload {
  typ: 'video';
  /** The appointment of the call, or null for a screening visit. */
  appointmentId: string | null;
  /** The screening visit of the call (live video screening queue), when it is not an appointment. */
  screeningVisitId?: string | null;
  userId: string;
  role: 'doctor' | 'patient';
  displayName: string;
}

export interface IceServer {
  urls: string[];
  username?: string;
  credential?: string;
}

export interface JoinConsultationResult {
  appointmentId: string;
  joinToken: string;
  iceServers: IceServer[];
  expiresAt: string;
  isOwner: boolean;
}

/**
 * Short-lived TURN credentials (coturn "use-auth-secret" scheme): the username carries the
 * expiry, and the password is an HMAC of it. No long-lived TURN password is shared with clients.
 */
export const turnCredentials = (userId: string, expUnix: number, secret: string): { username: string; credential: string } => {
  const username = `${expUnix}:${userId}`;
  const credential = createHmac('sha1', secret).update(username).digest('base64');
  return { username, credential };
};

/** Signalling room of a call: appointments and screening visits never share one. */
export const videoRoomOf = (claims: Pick<VideoJoinPayload, 'appointmentId' | 'screeningVisitId'>): string | null =>
  claims.appointmentId ? `video:${claims.appointmentId}` : claims.screeningVisitId ? `video:screening:${claims.screeningVisitId}` : null;

export interface JoinScreeningResult {
  screeningVisitId: string;
  appointmentId: null;
  joinToken: string;
  iceServers: IceServer[];
  expiresAt: string;
  isOwner: boolean;
}

/** How long a screening call's join token lasts. */
export const SCREENING_CALL_MINUTES = 60;

const iceServersFor = (userId: string, expUnix: number, secret: string): IceServer[] => {
  const turn = turnCredentials(userId, expUnix, secret);
  return [
    ...(config.video.stunUrls.length > 0 ? [{ urls: config.video.stunUrls }] : []),
    ...(config.video.turnUrls.length > 0 ? [{ urls: config.video.turnUrls, username: turn.username, credential: turn.credential }] : []),
  ];
};

export class VideoService {
  /**
   * A screening visit's call (the caller has already checked that the visit is in a call and that the
   * requester is its patient or the doctor who took it). Same tokens and signalling as appointments.
   */
  issueScreeningJoin(visitId: string, requester: JoinRequester, role: 'doctor' | 'patient', displayName: string, startedAt: Date): JoinScreeningResult {
    const secret = config.video.turnSecret;
    if (!secret) throw new ExternalServiceError('Video', 'not configured: VIDEO_TURN_SECRET is missing');
    const closesMs = startedAt.getTime() + SCREENING_CALL_MINUTES * 60_000;
    if (Date.now() > closesMs) throw new AuthorizationError('This screening call has ended');
    const expUnix = Math.floor(closesMs / 1000);
    const payload: VideoJoinPayload = { typ: 'video', appointmentId: null, screeningVisitId: visitId, userId: requester.userId, role, displayName };
    const joinToken = jwt.sign({ ...payload, exp: expUnix }, config.jwt.secret, { algorithm: 'HS256', issuer: config.jwt.issuer, audience: VIDEO_TOKEN_AUDIENCE });
    return { screeningVisitId: visitId, appointmentId: null, joinToken, iceServers: iceServersFor(requester.userId, expUnix, secret), expiresAt: new Date(closesMs).toISOString(), isOwner: role === 'doctor' };
  }

  /** Checks the join rules and returns a signed join token plus ICE servers. */
  async joinConsultation(appointmentId: string, requester: JoinRequester): Promise<JoinConsultationResult> {
    const [row] = await db
      .select({
        appointmentId: appointments.appointmentId,
        patientId: appointments.patientId,
        status: appointments.appointmentStatus,
        scheduledDate: appointments.scheduledDate,
        scheduledTime: appointments.scheduledTime,
        doctorUserId: doctors.userId,
        patientFirstName: userProfiles.firstName,
      })
      .from(appointments)
      .innerJoin(doctors, eq(doctors.doctorId, appointments.doctorId))
      .leftJoin(userProfiles, eq(userProfiles.userId, appointments.patientId))
      .where(eq(appointments.appointmentId, appointmentId))
      .limit(1);

    if (!row) throw new NotFoundError('Appointment');

    const isPatient = requester.userType === 'patient' && row.patientId === requester.userId;
    const isDoctor = requester.userType === 'doctor' && row.doctorUserId === requester.userId;
    if (!isPatient && !isDoctor) {
      throw new AuthorizationError('Only the patient and doctor on this appointment can join');
    }

    if (['cancelled', 'no_show'].includes(row.status)) {
      throw new ValidationError('This appointment is no longer active');
    }

    // PA06: a video consultation needs the patient's agreement (recorded in patient_consents).
    if (!(await hasConsent(row.patientId, 'telemedicine'))) {
      throw new ConsentRequiredError(
        'telemedicine',
        isPatient
          ? 'Please agree to video consultations before joining the call.'
          : 'The patient has not agreed to video consultations yet. They are asked when they open the call.',
      );
    }

    const nowMs = Date.now();
    let startMs = Date.parse(`${row.scheduledDate}T${row.scheduledTime}${KIGALI_OFFSET}`);

    // Demo appointments (demo patient with demo doctor) can be joined at any time, so people trying the app
    // can test a call. Real appointments always keep the join window.
    const participants = await db
      .select({ email: users.email })
      .from(users)
      .where(inArray(users.userId, [row.patientId, row.doctorUserId]));
    if (participants.length === 2 && participants.every((p) => isDemoEmail(p.email))) {
      startMs = nowMs;
    }

    const opensMs = startMs - config.video.joinWindowBeforeMin * 60_000;
    const closesMs = startMs + config.video.joinWindowAfterMin * 60_000;

    if (nowMs < opensMs) {
      throw new AuthorizationError(`The video call opens at ${new Date(opensMs).toISOString()}`);
    }
    if (nowMs > closesMs) {
      throw new AuthorizationError('The video call window for this appointment has closed');
    }

    const secret = config.video.turnSecret;
    if (!secret) {
      throw new ExternalServiceError('Video', 'not configured: VIDEO_TURN_SECRET is missing');
    }

    const role: 'doctor' | 'patient' = isDoctor ? 'doctor' : 'patient';
    const expUnix = Math.floor(closesMs / 1000);
    const payload: VideoJoinPayload = {
      typ: 'video',
      appointmentId,
      userId: requester.userId,
      role,
      displayName: isDoctor ? 'Doctor' : row.patientFirstName ?? 'Patient',
    };

    const joinToken = jwt.sign({ ...payload, exp: expUnix }, config.jwt.secret, {
      algorithm: 'HS256',
      issuer: config.jwt.issuer,
      audience: VIDEO_TOKEN_AUDIENCE,
    });

    const turn = turnCredentials(requester.userId, expUnix, secret);
    // Browsers reject an ICE server with an empty url list, so leave out whichever kind is not configured
    // (for example no plain STUN when only TURN over TLS on 443 can reach the server).
    const iceServers: IceServer[] = [
      ...(config.video.stunUrls.length > 0 ? [{ urls: config.video.stunUrls }] : []),
      ...(config.video.turnUrls.length > 0
        ? [{ urls: config.video.turnUrls, username: turn.username, credential: turn.credential }]
        : []),
    ];

    return {
      appointmentId,
      joinToken,
      iceServers,
      expiresAt: new Date(closesMs).toISOString(),
      isOwner: isDoctor,
    };
  }
}

export const videoService = new VideoService();
