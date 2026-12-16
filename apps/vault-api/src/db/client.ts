import { drizzle, type PostgresJsDatabase } from 'drizzle-orm/postgres-js';
import postgres from 'postgres';
import * as schema from './schema.js';

export type Database = PostgresJsDatabase<typeof schema>;

export interface PostgresConnection {
  db: Database;
  close: () => Promise<void>;
}

const CONNECT_TIMEOUT_SECONDS = 10;
const STATEMENT_TIMEOUT_MS = 15_000;
// As text: the client sends no parameter whose value is the number 0, and the server would
// then apply the deadline that the role or the database sets by default. A lock is another
// matter: behind a backup or a long transaction a migration would wait without end and hold
// up every statement queued behind it, so it gives up after ten seconds.
const MIGRATION_DEADLINES: Record<string, string> = {
  statement_timeout: '0',
  lock_timeout: '10000',
};
// The client would print each notice of the server as an object on standard output, between
// the lines of the JSON log: a migration that is already applied sends several at every start.
const PRINT_NO_NOTICES = false;

export function createPostgres(url: string): PostgresConnection {
  // Neither a connection attempt nor a statement may wait without end: a request and the
  // readiness check fail instead. The server enforces the second one.
  const sql = postgres(url, {
    max: 10,
    connect_timeout: CONNECT_TIMEOUT_SECONDS,
    connection: { statement_timeout: STATEMENT_TIMEOUT_MS },
    onnotice: PRINT_NO_NOTICES,
  });
  const db = drizzle(sql, { schema });
  return { db, close: () => sql.end() };
}

/**
 * Runs `work` in a dedicated pool and closes it afterwards, also when the work fails.
 * A migration may take longer than a request: an index build or a backfill on a large table
 * is not cut off by the statement deadline here. Only its wait for a lock has a limit.
 */
export async function withMigrationConnection<T>(
  url: string,
  work: (db: Database) => Promise<T>,
  maxConnections = 1,
): Promise<T> {
  const sql = postgres(url, {
    max: maxConnections,
    connect_timeout: CONNECT_TIMEOUT_SECONDS,
    connection: MIGRATION_DEADLINES,
    onnotice: PRINT_NO_NOTICES,
  });
  try {
    return await work(drizzle(sql, { schema }));
  } finally {
    await sql.end();
  }
}
