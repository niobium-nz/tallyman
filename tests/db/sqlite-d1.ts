import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { readFileSync, readdirSync } from 'node:fs';
import { resolve } from 'node:path';
import type { D1Database, D1PreparedStatement, D1Result } from '@cloudflare/workers-types';

/** Executes the repository's real SQL locally. It does not emulate Cloudflare quotas or consistency. */
export class SqliteD1 {
  readonly sqlite: DatabaseSync;
  constructor(path = ':memory:', migrate = true) {
    this.sqlite = new DatabaseSync(path);
    this.sqlite.exec('PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000;');
    if (migrate) this.migrate();
  }
  migrate(): void {
    for (const file of readdirSync(resolve('migrations')).filter((name) => name.endsWith('.sql')).sort()) {
      this.sqlite.exec(readFileSync(resolve('migrations', file), 'utf8'));
    }
  }
  asD1(): D1Database { return this as unknown as D1Database; }
  prepare(sql: string): D1PreparedStatement {
    const database = this.sqlite;
    let bindings: SQLInputValue[] = [];
    const execute = (): D1Result => {
      const rows = database.prepare(sql).all(...bindings);
      const metadata = database.prepare('SELECT changes() AS changes,last_insert_rowid() AS id').get()!;
      return {
        success: true, results: rows,
        meta: { changes: Number(metadata.changes), last_row_id: Number(metadata.id), duration: 0,
          changed_db: Number(metadata.changes) > 0, rows_read: rows.length, rows_written: Number(metadata.changes),
          size_after: 0 },
      } as D1Result;
    };
    const statement = {
      _execute: execute,
      bind(...values: SQLInputValue[]) { bindings = values; return statement; },
      async first<T>(column?: string): Promise<T | null> {
        const row = execute().results[0] as Record<string, unknown> | undefined;
        return (row ? column ? row[column] : row : null) as T | null;
      },
      async all<T>(): Promise<D1Result<T>> { return execute() as D1Result<T>; },
      async run<T>(): Promise<D1Result<T>> { return execute() as D1Result<T>; },
    };
    return statement as unknown as D1PreparedStatement;
  }
  async batch<T>(statements: D1PreparedStatement[]): Promise<D1Result<T>[]> {
    this.sqlite.exec('BEGIN IMMEDIATE');
    try {
      const result: D1Result<T>[] = [];
      for (const statement of statements) {
        result.push((statement as unknown as { _execute(): D1Result<T> })._execute());
      }
      this.sqlite.exec('COMMIT');
      return result;
    } catch (error) {
      this.sqlite.exec('ROLLBACK');
      throw error;
    }
  }
}
