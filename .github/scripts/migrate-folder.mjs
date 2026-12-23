// CI only (IN05): applies the SQL migrations in the given folder with the same drizzle migrator
// src/db/migrate.ts uses. The workflow uses it to build the schema of the target branch before
// upgrading it to this branch's migrations.
//   DATABASE_URL=postgres://... node .github/scripts/migrate-folder.mjs <folder>
import { drizzle } from 'drizzle-orm/postgres-js';
import { migrate } from 'drizzle-orm/postgres-js/migrator';
import postgres from 'postgres';

const [folder] = process.argv.slice(2);
if (!folder || !process.env.DATABASE_URL) {
  console.error('usage: DATABASE_URL=... node .github/scripts/migrate-folder.mjs <migrations folder>');
  process.exit(2);
}
const client = postgres(process.env.DATABASE_URL, { max: 1, onnotice: () => {} });
try {
  await migrate(drizzle(client), { migrationsFolder: folder });
  console.log(`Applied migrations from ${folder}`);
} finally {
  await client.end();
}
