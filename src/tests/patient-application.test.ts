import { assessMeasurement } from '../services/measurement.service';
import { CONSENT_PURPOSES, CONSENT_PURPOSE_KEYS } from '../services/consent.service';
import { templates } from '../services/email.service';
import { appointmentStart } from '../services/appointment-notify.service';

describe('measurements (PB04)', () => {
  const at = new Date().toISOString();

  it('accepts a normal blood pressure', () => {
    expect(assessMeasurement({ type: 'blood_pressure', value: 120, value2: 80, unit: 'mmHg', measuredAt: at }).flag).toBe('normal');
  });

  it('flags high and urgent values', () => {
    expect(assessMeasurement({ type: 'blood_pressure', value: 150, value2: 85, unit: 'mmHg', measuredAt: at }).flag).toBe('high');
    expect(assessMeasurement({ type: 'blood_pressure', value: 150, value2: 125, unit: 'mmHg', measuredAt: at }).flag).toBe('urgent');
    expect(assessMeasurement({ type: 'oxygen_saturation', value: 90, unit: '%', measuredAt: at }).flag).toBe('urgent');
    expect(assessMeasurement({ type: 'temperature', value: 38.4, unit: '°C', measuredAt: at }).flag).toBe('high');
  });

  it('rejects impossible values, wrong units and malformed pairs', () => {
    expect(() => assessMeasurement({ type: 'heart_rate', value: 400, unit: 'bpm', measuredAt: at })).toThrow(/between/);
    expect(() => assessMeasurement({ type: 'temperature', value: 98.6, unit: '°F', measuredAt: at })).toThrow(/°C/);
    expect(() => assessMeasurement({ type: 'blood_pressure', value: 120, unit: 'mmHg', measuredAt: at })).toThrow(/both numbers/);
    expect(() => assessMeasurement({ type: 'blood_pressure', value: 80, value2: 120, unit: 'mmHg', measuredAt: at })).toThrow(/higher/);
    expect(() => assessMeasurement({ type: 'weight', value: 70, value2: 3, unit: 'kg', measuredAt: at })).toThrow(/single value/);
    expect(() => assessMeasurement({ type: 'mood', value: 3, unit: 'x', measuredAt: at })).toThrow(/Unknown/);
  });

  it('converts glucose in mg/dL before flagging', () => {
    expect(assessMeasurement({ type: 'blood_glucose', value: 90, unit: 'mg/dL', measuredAt: at }).flag).toBe('normal');
    expect(assessMeasurement({ type: 'blood_glucose', value: 45, unit: 'mg/dL', measuredAt: at }).flag).toBe('urgent');
  });
});

describe('consent purposes (PA06)', () => {
  it('has a version and wording for every purpose; only the privacy notice cannot be withdrawn', () => {
    for (const key of CONSENT_PURPOSE_KEYS) {
      expect(CONSENT_PURPOSES[key].version).toMatch(/\d/);
      expect(CONSENT_PURPOSES[key].description.length).toBeGreaterThan(20);
    }
    expect(CONSENT_PURPOSE_KEYS.filter((k) => !CONSENT_PURPOSES[k].withdrawable)).toEqual(['privacy_notice']);
  });
});

describe('appointment emails (PC03/PC04)', () => {
  it('do not carry clinical details and escape names', () => {
    const reminder = templates['appointment-reminder']({ date: 'Monday 1 March 2027', time: '10:00' });
    expect(reminder.text).not.toMatch(/doctor|Dr\./i);
    const moved = templates['appointment-rescheduled']({ doctorName: '<b>Dr. X</b>', date: 'd', time: 't' });
    expect(moved.html).toContain('&lt;b&gt;');
  });

  it('read appointment times in Kigali time', () => {
    expect(appointmentStart('2027-03-01', '10:00:00').toISOString()).toBe('2027-03-01T08:00:00.000Z');
  });
});
