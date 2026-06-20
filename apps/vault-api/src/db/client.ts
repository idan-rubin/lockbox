import { drizzle, type PostgresJsDatabase } from 'drizzle-orm/postgres-js';
import postgres from 'postgres';
import * as schema from './schema.js';

export type Database = PostgresJsDatabase<typeof schema>;

export interface PostgresConnection {
  db: Database;
  close: () => Promise<void>;
}

export function createPostgres(url: string): PostgresConnection {
  const sql = postgres(url, { max: 10 });
  const db = drizzle(sql, { schema });
  return { db, close: () => sql.end() };
}
