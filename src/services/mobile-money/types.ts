import type { MobileMoneyOperator } from './phone';

/** Why a mobile money payment did not go through, as the apps show it. */
export type FailureReason = 'declined' | 'expired' | 'insufficient_funds' | 'not_allowed' | 'provider_error' | 'amount_mismatch' | 'other';

/** A status the server got by asking the provider itself (never from a callback body). */
export interface VerifiedStatus {
  status: 'pending' | 'completed' | 'failed';
  /** What the provider says was charged, when it says (Airtel's status call does not). */
  amount: number | null;
  currency: string | null;
  /** The operator's own transaction id (MoMo financialTransactionId, Airtel Money id). */
  providerReference: string | null;
  failureReason: FailureReason | null;
  raw: Record<string, unknown>;
}

export interface CollectionRequest {
  /** Our reference: MoMo X-Reference-Id and externalId, Airtel transaction id. One per attempt. */
  reference: string;
  /** Whole francs. */
  amount: number;
  /** +2507XXXXXXXX */
  phone: string;
  description: string;
}

export interface MobileMoneyProvider {
  readonly operator: MobileMoneyOperator;
  /** false when its settings are missing: then it must not be offered or used. */
  isConfigured(): boolean;
  requestToPay(request: CollectionRequest): Promise<void>;
  getStatus(reference: string): Promise<VerifiedStatus>;
}

/** A provider call that failed. `message` is for the operator log, never for the payer. */
export class ProviderError extends Error {
  constructor(message: string, readonly status?: number, readonly code?: string) {
    super(message);
    this.name = 'ProviderError';
  }
}
