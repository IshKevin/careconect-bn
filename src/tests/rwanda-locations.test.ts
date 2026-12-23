import { readFileSync } from 'fs';
import { join } from 'path';
import {
  canonicalDistrict,
  DISTRICTS_BY_PROVINCE,
  districtSchema,
  locationInputSchema,
  presentLocation,
  provinceOf,
  RWANDA_DISTRICTS,
  RWANDA_PROVINCES,
} from '../utils/rwanda-locations';

// The backend's list must be the contract's list (common.v1 RwandaDistrictsByProvince); the
// vendored copy is itself checked against isanomed-contracts in events.test.ts.
const common = JSON.parse(readFileSync(join(__dirname, '..', 'contracts', 'common', 'common.v1.schema.json'), 'utf8')).$defs;

describe('Rwanda locations', () => {
  it('match the shared contract exactly', () => {
    expect([...RWANDA_PROVINCES]).toEqual(common.RwandaProvince.enum);
    expect([...RWANDA_DISTRICTS].sort()).toEqual([...common.RwandaDistrict.enum].sort());
    for (const p of RWANDA_PROVINCES) {
      expect([...DISTRICTS_BY_PROVINCE[p]]).toEqual(common.RwandaDistrictsByProvince.properties[p].items.enum);
    }
    expect(RWANDA_DISTRICTS).toHaveLength(30);
  });

  it('reads loosely written districts as the official name', () => {
    expect(canonicalDistrict('gasabo')).toBe('Gasabo');
    expect(canonicalDistrict('  Gasabo District ')).toBe('Gasabo');
    expect(canonicalDistrict('Akarere ka Huye')).toBe('Huye');
    expect(canonicalDistrict('District of Rubavu')).toBe('Rubavu');
    expect(canonicalDistrict('Kigali')).toBeNull(); // a city of three districts, not a district
    expect(canonicalDistrict('Nairobi')).toBeNull();
    expect(canonicalDistrict(null)).toBeNull();
  });

  it('knows the province of every district', () => {
    expect(provinceOf('Nyarugenge')).toBe('kigali');
    expect(provinceOf('Musanze')).toBe('northern');
    expect(provinceOf('Huye')).toBe('southern');
    expect(provinceOf('Nyagatare')).toBe('eastern');
    expect(provinceOf('Rusizi')).toBe('western');
    expect(provinceOf('Unknown')).toBeNull();
  });

  it('validates input and clears empty text', () => {
    expect(districtSchema.safeParse('kicukiro')).toEqual({ success: true, data: 'Kicukiro' });
    expect(districtSchema.safeParse('Kigali').success).toBe(false);
    expect(locationInputSchema.parse({ district: 'musanze', sector: ' Muhoza ', cell: '', village: null })).toEqual({
      district: 'Musanze',
      sector: 'Muhoza',
      cell: null,
      village: null,
    });
    expect(locationInputSchema.safeParse({ district: 'Gasabo', province: 'kigali' }).success).toBe(false); // the province is worked out, not sent
    expect(locationInputSchema.safeParse({ sector: 'x'.repeat(101) }).success).toBe(false);
  });

  it('shows an older value that is not on the list as no district', () => {
    expect(presentLocation({ district: 'Gasabo', sector: 'Remera', cell: null, village: null })).toEqual({
      province: 'kigali', district: 'Gasabo', sector: 'Remera', cell: null, village: null,
    });
    expect(presentLocation({ district: 'Kigali city' })).toEqual({ province: null, district: null, sector: null, cell: null, village: null });
  });
});
