import { config } from '../../config/env';
import type { CollectionRequest, FailureReason, MobileMoneyProvider, VerifiedStatus } from './types';
import { ProviderError } from './types';

// MTN MoMo Collections API (https://momodeveloper.mtn.com/api-documentation):
//   POST /collection/token/                       Basic auth with API user and key -> access_token
//   POST /collection/v1_0/requesttopay            X-Reference-Id = our reference; 202 Accepted
//   GET  /collection/v1_0/requesttopay/{ref}      PENDING | SUCCESSFUL | FAILED (+ reason)
// Every call carries Ocp-Apim-Subscription-Key (the Collections product key) and, after the token,
// X-Target-Environment ("sandbox" in the sandbox; the value MTN Rwanda gives in production).
// Field names follow MTN's documentation; confirm against a sandbox response before go-live.

const REASONS: Record<string, FailureReason> = {
  APPROVAL_REJECTED: 'declined',
  TRANSACTION_CANCELED: 'declined',
  EXPIRED: 'expired',
  NOT_ENOUGH_FUNDS: 'insufficient_funds',
  NOT_ALLOWED: 'not_allowed',
  NOT_ALLOWED_TARGET_ENVIRONMENT: 'not_allowed',
  PAYER_LIMIT_REACHED: 'not_allowed',
  PAYER_NOT_FOUND: 'not_allowed',
  PAYEE_NOT_ALLOWED_TO_RECEIVE: 'not_allowed',
  INTERNAL_PROCESSING_ERROR: 'provider_error',
  SERVICE_UNAVAILABLE: 'provider_error',
  COULD_NOT_PERFORM_TRANSACTION: 'provider_error',
};

const reasonCode = (reason: unknown): string | null => {
  if (typeof reason === 'string') return reason;
  if (reason && typeof reason === 'object' && typeof (reason as { code?: unknown }).code === 'string') return (reason as { code: string }).code;
  return null;
};

export class MtnMomoClient implements MobileMoneyProvider {
  readonly operator = 'mtn_momo' as const;
  private token: string | null = null;
  private tokenExpiresAt = 0;

  isConfigured(): boolean {
    const c = config.mtnMomo;
    return Boolean(c.subscriptionKey && c.apiUser && c.apiKey && c.baseUrl && c.targetEnvironment);
  }

  private assertConfigured() {
    if (!this.isConfigured()) throw new ProviderError('MTN MoMo is not configured (MTN_MOMO_SUBSCRIPTION_KEY, MTN_MOMO_API_USER, MTN_MOMO_API_KEY)');
  }

  private async getToken(): Promise<string> {
    this.assertConfigured();
    if (this.token && Date.now() < this.tokenExpiresAt - 60_000) return this.token;
    const c = config.mtnMomo;
    const response = await fetch(`${c.baseUrl}/collection/token/`, {
      method: 'POST',
      headers: {
        Authorization: `Basic ${Buffer.from(`${c.apiUser}:${c.apiKey}`).toString('base64')}`,
        'Ocp-Apim-Subscription-Key': c.subscriptionKey!,
      },
    });
    const text = await response.text();
    if (!response.ok) throw new ProviderError(`MTN MoMo token request failed: ${response.status} ${text.slice(0, 300)}`, response.status);
    const data = (text ? JSON.parse(text) : {}) as { access_token?: string; expires_in?: number | string };
    if (!data.access_token) throw new ProviderError('MTN MoMo token request returned no access_token');
    this.token = data.access_token;
    this.tokenExpiresAt = Date.now() + (Number(data.expires_in) || 3600) * 1000;
    return this.token;
  }

  private async headers(extra: Record<string, string> = {}) {
    return {
      Authorization: `Bearer ${await this.getToken()}`,
      'Ocp-Apim-Subscription-Key': config.mtnMomo.subscriptionKey!,
      'X-Target-Environment': config.mtnMomo.targetEnvironment,
      ...extra,
    };
  }

  async requestToPay(request: CollectionRequest): Promise<void> {
    const c = config.mtnMomo;
    const headers = await this.headers({
      'X-Reference-Id': request.reference,
      'Content-Type': 'application/json',
      ...(c.callbackUrl ? { 'X-Callback-Url': c.callbackUrl } : {}),
    });
    const response = await fetch(`${c.baseUrl}/collection/v1_0/requesttopay`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        amount: String(request.amount),
        currency: c.currency,
        externalId: request.reference,
        // MSISDN without the plus sign.
        payer: { partyIdType: 'MSISDN', partyId: request.phone.replace(/^\+/, '') },
        payerMessage: request.description.slice(0, 160),
        payeeNote: request.description.slice(0, 160),
      }),
    });
    // 409: a request with this reference already exists, so the earlier call reached MTN.
    if (response.status === 202 || response.status === 409) return;
    const text = await response.text();
    throw new ProviderError(`MTN MoMo requesttopay failed: ${response.status} ${text.slice(0, 300)}`, response.status);
  }

  async getStatus(reference: string): Promise<VerifiedStatus> {
    const response = await fetch(`${config.mtnMomo.baseUrl}/collection/v1_0/requesttopay/${encodeURIComponent(reference)}`, {
      method: 'GET',
      headers: await this.headers(),
    });
    const text = await response.text();
    if (response.status === 404) throw new ProviderError('MTN MoMo has no request with this reference', 404, 'not_found');
    if (!response.ok) throw new ProviderError(`MTN MoMo status failed: ${response.status} ${text.slice(0, 300)}`, response.status);
    const data = (text ? JSON.parse(text) : {}) as Record<string, unknown>;
    const status = String(data.status ?? '').toUpperCase();
    const code = reasonCode(data.reason);
    return {
      status: status === 'SUCCESSFUL' ? 'completed' : status === 'FAILED' || status === 'REJECTED' || status === 'TIMEOUT' ? 'failed' : 'pending',
      amount: data.amount !== undefined && data.amount !== null && data.amount !== '' ? Number(data.amount) : null,
      currency: typeof data.currency === 'string' ? data.currency : null,
      providerReference: typeof data.financialTransactionId === 'string' ? data.financialTransactionId : null,
      failureReason: status === 'FAILED' || status === 'REJECTED' || status === 'TIMEOUT' ? (code ? REASONS[code] ?? 'other' : status === 'TIMEOUT' ? 'expired' : 'other') : null,
      raw: data,
    };
  }
}
