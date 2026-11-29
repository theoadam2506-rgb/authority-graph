import type { Pool } from "pg";
import { COORDINATOR_SCHEMA_VERSION, DEFAULT_COORDINATOR_SCHEMA, assertIdentifier, coordinatorGrantsSql, coordinatorSchemaSql } from "./ddl.js";

/**
 * Creates the coordinator schema (run with the OWNER role, never the worker's). Idempotent: an existing schema of the same version is left alone; a different version is
 * refused (there is no migration framework yet). Roles are created by the operator; `grantCoordinatorRoles` only grants.
 */
export async function installCoordinatorSchema(pool: Pool, options: { schema?: string } = {}): Promise<{ created: boolean }> {
  const schema = assertIdentifier(options.schema ?? DEFAULT_COORDINATOR_SCHEMA, "schema name");
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query("SELECT pg_advisory_xact_lock(hashtext($1))", [`authority_coordinator_install:${schema}`]);
    const exists = await client.query("SELECT 1 FROM pg_namespace WHERE nspname = $1", [schema]);
    if (exists.rowCount === 0) {
      await client.query(coordinatorSchemaSql(schema));
      await client.query("COMMIT");
      return { created: true };
    }
    const info = await client.query<{ version: number }>(`SELECT version FROM ${schema}.schema_info`);
    await client.query("ROLLBACK");
    if (info.rows[0]?.version !== COORDINATOR_SCHEMA_VERSION) throw new Error(`coordinator schema ${schema} exists at version ${String(info.rows[0]?.version)}, this build needs ${COORDINATOR_SCHEMA_VERSION}`);
    return { created: false };
  } catch (err) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw err;
  } finally {
    client.release();
  }
}

export async function grantCoordinatorRoles(pool: Pool, schema: string, roles: { worker: string; reader?: string }): Promise<void> {
  await pool.query(coordinatorGrantsSql(schema, roles));
}
