import { drizzle, type PostgresJsDatabase } from "drizzle-orm/postgres-js";
import { migrate } from "drizzle-orm/postgres-js/migrator";
import postgres from "postgres";
import * as schema from "./schema";

export type Database = PostgresJsDatabase<typeof schema> & {
  $client: ReturnType<typeof postgres>;
  close(): Promise<void>;
};

export function createDatabase(url: string): Database {
  const client = postgres(url, { max: 1, prepare: false });
  const db = drizzle(client, { schema });
  return Object.assign(db, { close: () => client.end() });
}

export async function applyDatabaseMigrations(
  db: Database,
  migrationsFolder: string,
): Promise<void> {
  await migrate(db, { migrationsFolder });
}
