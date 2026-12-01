import "server-only";

import { drizzle, type PostgresJsDatabase } from "drizzle-orm/postgres-js";
import postgres from "postgres";

import { getServerEnv } from "../env";
import * as schema from "./schema";

export type Database = PostgresJsDatabase<typeof schema>;

/**
 * The executor handed to a `db.transaction` callback.
 *
 * Repositories that may run inside a caller's transaction accept `DbExecutor`
 * so multi-step security operations (setup finalisation, session rotation) can
 * be atomic without leaking a second connection.
 */
export type DatabaseTransaction = Parameters<Parameters<Database["transaction"]>[0]>[0];
export type DbExecutor = Database | DatabaseTransaction;

/** Runs atomically when given a database, or reuses a caller's transaction. */
export function withTransaction<T>(
  executor: DbExecutor,
  run: (transaction: DbExecutor) => Promise<T>,
): Promise<T> {
  const database = getDb();
  if (executor === database) {
    return database.transaction((transaction) => run(transaction));
  }
  return run(executor);
}

let database: Database | null = null;
let sqlClient: postgres.Sql | null = null;

/**
 * Route bundles can each evaluate this module. The pool must still be shared
 * per process, otherwise every route opens its own connection and a pooled
 * Postgres proxy sees unrelated prepared statements on one session.
 */
const globalForDatabase = globalThis as unknown as {
  __mailappDatabase?: Database | null;
  __mailappSqlClient?: postgres.Sql | null;
};

function isLocalHost(databaseUrl: string): boolean {
  try {
    const { hostname } = new URL(databaseUrl);
    return hostname === "localhost" || hostname === "127.0.0.1" || hostname === "::1";
  } catch {
    return false;
  }
}

/**
 * Lazily creates the single database client.
 *
 * The app never connects from the browser and only ever uses the service role.
 * `prepare: false` is required by the Supabase transaction-mode pooler, and a
 * single connection keeps serverless invocations cheap.
 */
export function getDb(): Database {
  const shared = globalForDatabase.__mailappDatabase;
  if (shared) {
    database = shared;
    return shared;
  }
  if (database) {
    globalForDatabase.__mailappDatabase = database;
    return database;
  }

  const env = getServerEnv();
  sqlClient = postgres(env.DATABASE_URL, {
    prepare: false,
    max: 1,
    idle_timeout: 20,
    connect_timeout: 10,
    ssl: isLocalHost(env.DATABASE_URL) ? false : "require",
    onnotice: () => undefined,
  });
  globalForDatabase.__mailappSqlClient = sqlClient;

  database = drizzle(sqlClient, { schema });
  globalForDatabase.__mailappDatabase = database;
  return database;
}

/** Closes the pooled connection. Safe to call more than once. */
export async function closeDb(): Promise<void> {
  const client = globalForDatabase.__mailappSqlClient ?? sqlClient;
  if (client) {
    await client.end({ timeout: 5 });
  }
  sqlClient = null;
  database = null;
  globalForDatabase.__mailappSqlClient = null;
  globalForDatabase.__mailappDatabase = null;
}

/**
 * Test-only seam. Production code must always use `getDb()`.
 *
 * The in-process Postgres used by tests exposes the same query interface, but
 * its concrete type differs; callers pass it through this setter.
 */
export function setDatabaseForTesting(testDatabase: Database | null): void {
  database = testDatabase;
  globalForDatabase.__mailappDatabase = testDatabase;
}
