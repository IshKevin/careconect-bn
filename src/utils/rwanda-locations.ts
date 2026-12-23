import { z } from 'zod';

// Rwanda's provinces and districts: the one list the backend uses for every address, facility,
// directory filter and delivery area. It must equal RwandaDistrictsByProvince in isanomed-contracts
// (common.v1); src/tests/rwanda-locations.test.ts fails when it does not.
//
// Sector, cell and village are free text for now. Importing the official NISR list of sectors,
// cells and villages is still to do (see README).

export const RWANDA_PROVINCES = ['kigali', 'northern', 'southern', 'eastern', 'western'] as const;
export type RwandaProvince = (typeof RWANDA_PROVINCES)[number];

export const DISTRICTS_BY_PROVINCE = {
  kigali: ['Gasabo', 'Kicukiro', 'Nyarugenge'],
  northern: ['Burera', 'Gakenke', 'Gicumbi', 'Musanze', 'Rulindo'],
  southern: ['Gisagara', 'Huye', 'Kamonyi', 'Muhanga', 'Nyamagabe', 'Nyanza', 'Nyaruguru', 'Ruhango'],
  eastern: ['Bugesera', 'Gatsibo', 'Kayonza', 'Kirehe', 'Ngoma', 'Nyagatare', 'Rwamagana'],
  western: ['Karongi', 'Ngororero', 'Nyabihu', 'Nyamasheke', 'Rubavu', 'Rusizi', 'Rutsiro'],
} as const satisfies Record<RwandaProvince, readonly string[]>;

export type RwandaDistrict = (typeof DISTRICTS_BY_PROVINCE)[RwandaProvince][number];

export const RWANDA_DISTRICTS: readonly RwandaDistrict[] = RWANDA_PROVINCES.flatMap((p) => DISTRICTS_BY_PROVINCE[p]);

const byKey = new Map<string, RwandaDistrict>(RWANDA_DISTRICTS.map((d) => [d.toLowerCase(), d]));
const provinceByDistrict = new Map<RwandaDistrict, RwandaProvince>(
  RWANDA_PROVINCES.flatMap((p) => DISTRICTS_BY_PROVINCE[p].map((d) => [d, p] as const)),
);

/**
 * The official name for a district written loosely: any case, extra spaces, "Gasabo District",
 * "District of Gasabo" or "Akarere ka Gasabo". null when it is not one of the 30 districts.
 */
export const canonicalDistrict = (value: unknown): RwandaDistrict | null => {
  if (typeof value !== 'string') return null;
  const key = value
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^akarere ka /, '')
    .replace(/^district of /, '')
    .replace(/ district$/, '')
    .trim();
  return byKey.get(key) ?? null;
};

export const provinceOf = (district: unknown): RwandaProvince | null => {
  const d = canonicalDistrict(district);
  return d ? provinceByDistrict.get(d) ?? null : null;
};

export const DISTRICT_MESSAGE = 'Choose one of Rwanda’s 30 districts from the list';

/** A district from the list. Accepts loose spelling and returns the official name. */
export const districtSchema = z
  .string()
  .trim()
  .max(100)
  .transform((v, ctx) => {
    const d = canonicalDistrict(v);
    if (!d) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: DISTRICT_MESSAGE });
      return z.NEVER;
    }
    return d;
  });

const placeText = z
  .string()
  .trim()
  .max(100, 'Keep it under 100 characters')
  .transform((v) => v || null);

/** Sector, cell and village: free text until the NISR list is imported. Leave out to keep, null to clear. */
export const locationInputSchema = z
  .object({
    district: districtSchema.nullable().optional(),
    sector: placeText.nullable().optional(),
    cell: placeText.nullable().optional(),
    village: placeText.nullable().optional(),
  })
  .strict();
export type LocationInput = z.infer<typeof locationInputSchema>;

export interface RwandaLocation {
  province: RwandaProvince | null;
  district: RwandaDistrict | null;
  sector: string | null;
  cell: string | null;
  village: string | null;
}

/** What is stored, as the contract's RwandaLocation. A district not on the list shows as null. */
export const presentLocation = (row: { district?: string | null; sector?: string | null; cell?: string | null; village?: string | null }): RwandaLocation => {
  const district = canonicalDistrict(row.district);
  return {
    province: district ? provinceByDistrict.get(district) ?? null : null,
    district,
    sector: row.sector ?? null,
    cell: row.cell ?? null,
    village: row.village ?? null,
  };
};
