import { safeUrl } from '../utils/safe-url';

// IN15: secrets in request addresses never reach the logs.
describe('safeUrl', () => {
  it('hides the SMS webhook token', () => {
    expect(safeUrl('/api/v1/webhooks/sms/africastalking/s3cr3t-token')).toBe('/api/v1/webhooks/sms/africastalking/[redacted]');
    expect(safeUrl('/api/v1/webhooks/sms/africastalking/s3cr3t?x=1')).toBe('/api/v1/webhooks/sms/africastalking/[redacted]');
  });
  it('drops query strings and leaves other paths alone', () => {
    expect(safeUrl('/api/v1/auth/verify?token=abc')).toBe('/api/v1/auth/verify');
    expect(safeUrl('/api/v1/patients/123')).toBe('/api/v1/patients/123');
    expect(safeUrl(undefined)).toBe('');
  });
});
