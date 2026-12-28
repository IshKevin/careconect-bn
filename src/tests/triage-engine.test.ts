import { existsSync, readFileSync } from 'fs';
import { join } from 'path';
import { TRIAGE_LEVELS } from '../db/schemas/emergency';
import { TRIAGE_LEVELS as ENGINE_LEVELS } from '../triage/engine';

// Section 7.3: the server and the app run the same triage engine. src/triage/engine.ts is a copy of
// isanomed-triage/generated/typescript/engine.ts (see src/triage/README.md); this fails when the copy
// no longer matches. Skipped when isanomed-triage is not next to this repo (TRIAGE_REPO_DIR overrides).

const VENDORED = join(__dirname, '..', 'triage', 'engine.ts');
const UPSTREAM = process.env.TRIAGE_REPO_DIR ?? join(__dirname, '..', '..', '..', 'isanomed-triage');
const upstreamFile = join(UPSTREAM, 'generated', 'typescript', 'engine.ts');
const upstreamThere = existsSync(upstreamFile);
if (!upstreamThere) {
  // eslint-disable-next-line no-console
  console.warn(`Skipping the triage engine drift check: ${upstreamFile} not found. Check out isanomed-triage next to careconect-bn or set TRIAGE_REPO_DIR.`);
}

describe('vendored triage engine', () => {
  (upstreamThere ? it : it.skip)('matches isanomed-triage exactly (re-copy it: see src/triage/README.md)', () => {
    expect(readFileSync(VENDORED, 'utf8') === readFileSync(upstreamFile, 'utf8')).toBe(true);
  });

  // The treatment-protocol matcher and screening-programme scorer (the engine shown as AI).
  (upstreamThere ? it : it.skip)('protocols.ts matches isanomed-triage exactly (re-copy it: see src/triage/README.md)', () => {
    expect(readFileSync(join(__dirname, '..', 'triage', 'protocols.ts'), 'utf8') === readFileSync(join(UPSTREAM, 'generated', 'typescript', 'protocols.ts'), 'utf8')).toBe(true);
  });

  it('uses the same triage levels, in the same order, as the database', () => {
    expect([...ENGINE_LEVELS]).toEqual([...TRIAGE_LEVELS]);
  });
});
