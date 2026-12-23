import { config } from '../../config/env';
import type { CollectionRequest, FailureReason, MobileMoneyProvider, VerifiedStatus } from './types';
import { ProviderError } from './types';

// Airtel Money collections API (https://developers.airtel.africa, Collection-APIs):
//   POST /auth/oauth2/token                  client_credentials -> access_token
//   POST /merchant/v1/payments/              USSD push to the payer; transaction.id = our reference
//   GET  /standard/v1/payments/{id}          TS (success) | TF (failed) | TIP (in progress) | TA (ambiguous)
// Calls carry X-Country and X-Currency. The msisdn is sent without the country code. The status call
// does not return the amount: the amount is the one we sent with our own reference.
// Field names and response codes follow Airtel's documentation; confirm against UAT before go-live.

const RESPONSE_CODES: Record<string, FailureReason> = {
  DP00800001002: 'declined', // incorrect PIN
  DP00800001003: 'not_allowed', // limit exceeded
  DP00800001004: 'other', // invalid amount
  DP00800001007: 'insufficient_funds',
  DP00800001008: 'declined', // refused by the payer
  DP00800001010: 'not_allowed',
  DP00800001024: 'expired',
  DP00800001029: 'expired',
};

export class AirtelMoneyClient implements MobileMoneyProvider {
  readonly operator = 'airtel_money' as const;
  private token: string | null = null;
  private tokenExpiresAt = 0;

  isConfigured(): boolean {
    const c = config.airtelMoney;
    return Boolean(c.clientId && c.clientSecret && c.baseUrl);
  }

  private async getToken(): Promise<string> {
    if (!this.isConfigured()) throw new ProviderError('Airtel Money is not configured (AIRTEL_MONEY_CLIENT_ID, AIRTEL_MONEY_CLIENT_SECRET)');
    if (this.token && Date.now() < this.tokenExpiresAt - 60_000) return this.token;
    const c = config.airtelMoney;
    const response = await fetch(`${c.baseUrl}/auth/oauth2/token`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: '*/*' },
      body: JSON.stringify({ client_id: c.clientId, client_secret: c.clientSecret, grant_type: 'client_credentials' }),
    });
    const text = await response.text();
    if (!response.ok) throw new ProviderError(`Airtel token request failed: ${response.status} ${text.slice(0, 300)}`, response.status);
    const data = (text ? JSON.parse(text) : {}) as { access_token?: string; expires_in?: number | string };
    if (!data.access_token) throw new ProviderError('Airtel token request returned no access_token');
    this.token = data.access_token;
    this.tokenExpiresAt = Date.now() + (Number(data.expires_in) || 180) * 1000;
    return this.token;
  }

  private async headers() {
    return {
      Authorization: `Bearer ${await this.getToken()}`,
      'Content-Type': 'application/json',
      Accept: '*/*',
      'X-Country': config.airtelMoney.country,
      'X-Currency': config.airtelMoney.currency,
    };
  }

  async requestToPay(request: CollectionRequest): Promise<void> {
    const c = config.airtelMoney;
    const response = await fetch(`${c.baseUrl}/merchant/v1/payments/`, {
      method: 'POST',
      headers: await this.headers(),
      body: JSON.stringify({
        reference: request.description.slice(0, 64),
        subscriber: { country: c.country, currency: c.currency, msisdn: request.phone.replace(/^\+250/, '') },
        transaction: { amount: request.amount, country: c.country, currency: c.currency, id: request.reference },
      }),
    });
    const text = await response.text();
    if (!response.ok) throw new ProviderError(`Airtel payment request failed: ${response.status} ${text.slice(0, 300)}`, response.status);
    const data = (text ? JSON.parse(text) : {}) as { status?: { success?: boolean; response_code?: string; message?: string } };
    if (data.status && data.status.success === false) {
      throw new ProviderError(`Airtel refused the payment request: ${data.status.response_code ?? ''} ${data.status.message ?? ''}`.trim(), response.status, data.status.response_code);
    }
  }

  async getStatus(reference: string): Promise<VerifiedStatus> {
    const response = await fetch(`${config.airtelMoney.baseUrl}/standard/v1/payments/${encodeURIComponent(reference)}`, {
      method: 'GET',
      headers: await this.headers(),
    });
    const text = await response.text();
    if (response.status === 404) throw new ProviderError('Airtel has no payment with this reference', 404, 'not_found');
    if (!response.ok) throw new ProviderError(`Airtel status failed: ${response.status} ${text.slice(0, 300)}`, response.status);
    const data = (text ? JSON.parse(text) : {}) as {
      data?: { transaction?: { id?: string; status?: string; airtel_money_id?: string; message?: string } };
      status?: { response_code?: string; success?: boolean };
    };
    const tx = data.data?.transaction ?? {};
    const state = String(tx.status ?? '').toUpperCase();
    if (tx.id && tx.id !== reference) throw new ProviderError('Airtel answered about a different transaction', response.status, 'mismatch');
    const failed = state === 'TF';
    return {
      status: state === 'TS' ? 'completed' : failed ? 'failed' : 'pending',
      amount: null,
      currency: null,
      providerReference: tx.airtel_money_id ?? null,
      failureReason: failed ? RESPONSE_CODES[data.status?.response_code ?? ''] ?? 'other' : null,
      raw: data as Record<string, unknown>,
    };
  }
}
