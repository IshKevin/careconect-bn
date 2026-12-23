import { config } from '../config/env';
import { ALLOWED_TYPES } from './storage/file-type';
import { getSettings, publicSettings } from './settings.service';
import { specialties } from '../db/schemas/doctors';

export const getSpecialties = async () => {
    return specialties;
};

export const getTimezones = async () => {
    return [
        'Africa/Kigali',
        'UTC',
        'Africa/Nairobi',
        'Africa/Kampala',
        'Africa/Dar_es_Salaam',
    ];
};

export const getHealth = async () => {
    return {
        status: 'ok',
        timestamp: new Date().toISOString(),
    };
};

export const getConfig = async () => {
    return {
        appName: 'IsanoMed',
        ...publicSettings(await getSettings()),
        // PF18: what the server accepts, so apps can check before uploading.
        uploads: {
            enabled: config.storage.driver === 's3',
            maxSizeMb: Math.round(config.storage.maxBytes / 1024 / 1024),
            allowedTypes: [...ALLOWED_TYPES],
        },
        // Rwanda access: sign-in by SMS code needs an SMS provider; USSD is off unless switched on.
        phoneSignIn: { enabled: config.notifications.sms.provider !== 'none' },
        ussd: { enabled: config.ussd.enabled, serviceCode: config.ussd.serviceCode },
    };
};
