// Shared in-memory expected schema only; never invokes a restore or cloud write.
import { DatabaseSync } from 'node:sqlite';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
export const schemaSQL = `SELECT type,name,tbl_name,sql FROM sqlite_master
  WHERE name NOT LIKE 'sqlite_%' AND name NOT IN ('d1_migrations','_cf_KV') AND sql IS NOT NULL ORDER BY type,name`;
export async function expectedSchema(artifactDir, release) {
  const database = new DatabaseSync(':memory:');
  try {
    database.exec('PRAGMA foreign_keys=ON');
    for (const migration of release.migrations) database.exec(await readFile(join(artifactDir, 'migrations', migration.path), 'utf8'));
    return database.prepare(schemaSQL).all();
  } finally { database.close(); }
}
