jest.mock('../config/database', () => ({ db: {} }));

import { existsSync, readFileSync, readdirSync } from 'fs';
import { join } from 'path';
import { assertEventContractsLoad, buildEvent, EventContractError, PRODUCER, type EventType } from '../services/events.service';
import { SIGNAL_SOURCES } from '../db/schemas/emergency';

// Section 16.2: every event the backend records is checked against isanomed-contracts.

const VENDORED = join(__dirname, '..', 'contracts');
const UPSTREAM = process.env.CONTRACTS_REPO_DIR ?? join(__dirname, '..', '..', '..', 'isanomed-contracts');
const catalogue = JSON.parse(readFileSync(join(VENDORED, 'events/catalogue.json'), 'utf8')).events as { type: string; producer: string }[];
const ours = catalogue.filter((e) => e.producer === PRODUCER).map((e) => e.type as EventType);
const id = '00000000-0000-4000-8000-000000000001';
const upstreamThere = existsSync(join(UPSTREAM, 'events/catalogue.json'));

describe('event contracts', () => {
  it('load and cover the 18 backend event types', () => {
    expect(assertEventContractsLoad()).toBe(18);
    expect(ours).toHaveLength(18);
  });

  (upstreamThere ? it.each(ours) : it.skip.each(ours))('%s: the contract example data passes', (type) => {
    // The contracts repo's own example is the reference payload for each type.
    const example = JSON.parse(readFileSync(join(UPSTREAM, 'events/examples', `${type}.json`), 'utf8'));
    const event = buildEvent({ type, subjectId: example.subject.id, data: example.data });
    expect(event).toMatchObject({ type, version: 1, producer: PRODUCER, subject: { id: example.subject.id } });
    expect(event.actor).toEqual({ kind: 'system' }); // no request: the system acted
  });

  it('refuses personal details in event data', () => {
    expect(() =>
      buildEvent({ type: 'alert.raised', subjectId: id, data: { patientId: id, level: 'emergency', source: 'sos', name: 'Jane Doe' } }),
    ).toThrow(EventContractError);
  });

  it('refuses a missing field, a wrong value and a float amount', () => {
    expect(() => buildEvent({ type: 'alert.raised', subjectId: id, data: { patientId: id, level: 'emergency' } })).toThrow(/source/);
    expect(() => buildEvent({ type: 'alert.raised', subjectId: id, data: { patientId: id, level: 'critical', source: 'sos' } })).toThrow(EventContractError);
    expect(() =>
      buildEvent({ type: 'payment.succeeded', subjectId: id, data: { invoiceId: id, payerUserId: id, amount: { amount: 150.5, currency: 'RWF' }, provider: 'demo' } }),
    ).toThrow(EventContractError);
  });

  it.each(SIGNAL_SOURCES)('alert.raised accepts every emergency signal source the backend records (%s)', (source) => {
    // A crisis (EM04) or sensor (EM18) case must not fail on its own event.
    expect(() => buildEvent({ type: 'alert.raised', subjectId: id, data: { patientId: id, level: 'emergency', source } })).not.toThrow();
  });

  it('refuses event types this producer does not own', () => {
    expect(() => buildEvent({ type: 'dataset.access.requested' as EventType, subjectId: id, data: {} })).toThrow(/not in the catalogue/);
  });

  it('gives every event its own id', () => {
    const data = { patientId: id, emailProvided: true, phoneProvided: false };
    expect(buildEvent({ type: 'patient.registered', subjectId: id, data }).eventId).not.toBe(buildEvent({ type: 'patient.registered', subjectId: id, data }).eventId);
  });
});

describe('vendored contracts', () => {
  (upstreamThere ? it : it.skip)('match isanomed-contracts exactly', () => {
    const files = readdirSync(join(UPSTREAM, 'events')).filter((f) => f.endsWith('.json'));
    const differs = files.filter((f) => !existsSync(join(VENDORED, 'events', f)) || readFileSync(join(VENDORED, 'events', f), 'utf8') !== readFileSync(join(UPSTREAM, 'events', f), 'utf8'));
    const common = readFileSync(join(VENDORED, 'common/common.v1.schema.json'), 'utf8') === readFileSync(join(UPSTREAM, 'schemas/common/common.v1.schema.json'), 'utf8');
    expect({ differs, common }).toEqual({ differs: [], common: true });
  });
});
