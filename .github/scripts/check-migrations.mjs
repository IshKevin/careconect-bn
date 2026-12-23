// CI only (IN05): the migration journal must stay forward-only and in order.
// drizzle applies a migration only when its journal "when" is later than the last applied one,
// so a new entry with an earlier timestamp would be skipped silently on every existing database.
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

const dir = process.argv[2] ?? 'src/db/migrations';
const journal = JSON.parse(readFileSync(join(dir, 'meta', '_journal.json'), 'utf8'));
const sqlFiles = new Set(readdirSync(dir).filter((f) => f.endsWith('.sql')).map((f) => f.replace(/\.sql$/, '')));
const problems = [];
let previous = null;
journal.entries.forEach((entry, i) => {
  if (entry.idx !== i) problems.push(`entry ${entry.tag}: idx ${entry.idx}, expected ${i}`);
  if (previous && !(entry.when > previous.when)) {
    problems.push(`entry ${entry.tag}: "when" ${entry.when} is not later than ${previous.tag} (${previous.when}); drizzle would skip it on existing databases`);
  }
  if (!sqlFiles.has(entry.tag)) problems.push(`entry ${entry.tag}: ${entry.tag}.sql is missing`);
  sqlFiles.delete(entry.tag);
  previous = entry;
});
for (const orphan of sqlFiles) problems.push(`${orphan}.sql is not in meta/_journal.json, so it is never applied`);
if (problems.length) {
  console.error(`Migration journal problems:\n  ${problems.join('\n  ')}`);
  process.exit(1);
}
console.log(`Migration journal OK: ${journal.entries.length} entries, timestamps increasing, every file listed.`);
