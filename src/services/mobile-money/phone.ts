// Rwandan mobile numbers for mobile money. Prefixes as published by the operators:
// MTN Rwanda 078 and 079, Airtel Rwanda 072 and 073. A number ported between operators would be
// refused by the operator itself; the prefix check only catches the common mistake early.

export type MobileMoneyOperator = 'mtn_momo' | 'airtel_money';

export const OPERATOR_PREFIXES: Record<MobileMoneyOperator, readonly string[]> = {
  mtn_momo: ['78', '79'],
  airtel_money: ['72', '73'],
};

export const OPERATOR_NAMES: Record<MobileMoneyOperator, string> = {
  mtn_momo: 'MTN MoMo',
  airtel_money: 'Airtel Money',
};

/**
 * '+2507XXXXXXXX' for a Rwandan mobile number written 07XXXXXXXX, 7XXXXXXXX, 2507XXXXXXXX or
 * +2507XXXXXXXX, with any spaces, dashes or brackets. null for anything else.
 */
export const normalizeRwandaMobile = (input: string): string | null => {
  const digits = input.replace(/[\s()-]/g, '');
  const match = /^(?:\+?250|0)?(7\d{8})$/.exec(digits);
  return match ? `+250${match[1]}` : null;
};

/** The operator a normalized number belongs to, by prefix. */
export const operatorOf = (e164: string): MobileMoneyOperator | null => {
  const prefix = e164.slice(4, 6);
  return (Object.keys(OPERATOR_PREFIXES) as MobileMoneyOperator[]).find((op) => OPERATOR_PREFIXES[op].includes(prefix)) ?? null;
};

/** '+25078•••••56': enough to recognise one's own number, not enough to read it out. */
export const maskPhone = (e164: string | null | undefined): string | null =>
  e164 ? `${e164.slice(0, 6)}${'•'.repeat(Math.max(e164.length - 8, 1))}${e164.slice(-2)}` : null;

export type PhoneCheck =
  | { ok: true; e164: string }
  | { ok: false; message: string };

/** Checks a number for the chosen operator, with a message the payer can act on. */
export const checkPayerPhone = (input: string, operator: MobileMoneyOperator): PhoneCheck => {
  const e164 = normalizeRwandaMobile(input);
  if (!e164) {
    return { ok: false, message: 'Enter a Rwandan mobile number, for example 078 123 4567.' };
  }
  const owner = operatorOf(e164);
  if (owner === operator) return { ok: true, e164 };
  if (owner) {
    return {
      ok: false,
      message: `This is an ${OPERATOR_NAMES[owner]} number. Choose ${OPERATOR_NAMES[owner]}, or enter an ${OPERATOR_NAMES[operator]} number (${OPERATOR_PREFIXES[operator].map((p) => `0${p}`).join(' or ')}).`,
    };
  }
  return {
    ok: false,
    message: `${OPERATOR_NAMES[operator]} numbers start with ${OPERATOR_PREFIXES[operator].map((p) => `0${p}`).join(' or ')}.`,
  };
};
