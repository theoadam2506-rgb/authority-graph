import { createHash } from "node:crypto";
import type { Pool, PoolClient } from "pg";
import {
  COORDINATOR_SCHEMA_VERSION, ROLE_FUNCTIONS, assertIdentifier, coordinatorDdlFingerprint, coordinatorGrantsSql, coordinatorSchemaSql,
  type CoordinatorInstallOptions, type CoordinatorRoles,
} from "./ddl.js";

export class CoordinatorInstallError extends Error {
  constructor(message: string, readonly violations: readonly string[] = []) {
    super(violations.length === 0 ? message : `${message}:\n - ${violations.join("\n - ")}`);
    this.name = "CoordinatorInstallError";
  }
}

const EXPECTED_TABLES = ["schema_info", "config", "runs", "decisions", "claims", "outbox"];
const EXPECTED_TRIGGERS = [
  "runs_guard", "runs_no_delete", "runs_no_truncate", "decisions_guard", "decisions_append_only", "decisions_no_truncate", "claims_guard", "claims_no_delete", "claims_no_truncate",
  "outbox_guard", "outbox_no_delete", "outbox_no_truncate", "config_frozen", "schema_info_frozen", "runs_outbox_pairing", "outbox_run_pairing",
];
const API_FUNCTIONS = Object.values(ROLE_FUNCTIONS).flat().map((f) => f.slice(0, f.indexOf("(")));

async function assertOwnerRole(client: PoolClient, owner: string): Promise<void> {
  const r = await client.query<{ rolsuper: boolean; rolcanlogin: boolean; rolcreaterole: boolean; rolcreatedb: boolean; rolreplication: boolean; rolbypassrls: boolean }>(
    "SELECT rolsuper, rolcanlogin, rolcreaterole, rolcreatedb, rolreplication, rolbypassrls FROM pg_roles WHERE rolname = $1", [owner]);
  const row = r.rows[0];
  if (row === undefined) throw new CoordinatorInstallError(`the owner role "${owner}" does not exist: create it first (NOLOGIN, not superuser)`);
  const bad = Object.entries(row).filter(([, v]) => v === true).map(([k]) => k);
  if (bad.length > 0) throw new CoordinatorInstallError(`the owner role "${owner}" must be a plain NOLOGIN role that the application never uses (it owns SECURITY DEFINER functions)`, bad);
}

/**
 * Creates the coordinator schema, owned by the dedicated OWNER role (run with an administrative connection, never the application's). If the schema already exists it is NOT
 * trusted: it is audited (owner, version, fingerprint, privileges, triggers, function settings) and the install fails with the list of violations. Roles are created by the
 * operator; `grantCoordinatorRoles` only grants.
 */
export async function installCoordinatorSchema(pool: Pool, options: CoordinatorInstallOptions): Promise<{ created: boolean }> {
  const schema = assertIdentifier(options.schema, "schema name");
  const owner = assertIdentifier(options.owner, "owner role");
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query("SELECT pg_advisory_xact_lock(hashtext($1))", [`authority_coordinator_install:${schema}`]);
    await assertOwnerRole(client, owner);
    const exists = await client.query("SELECT 1 FROM pg_namespace WHERE nspname = $1", [schema]);
    if (exists.rowCount === 0) {
      await client.query(coordinatorSchemaSql(options));
      await client.query("SET LOCAL search_path = pg_catalog");
      const catalog = await catalogFingerprint(client, schema);
      await client.query(`SET LOCAL ROLE ${owner}`);
      await client.query(`INSERT INTO ${schema}.schema_info (version, ddl_sha256, catalog_sha256) VALUES ($1, $2, $3)`, [COORDINATOR_SCHEMA_VERSION, coordinatorDdlFingerprint(options), catalog]);
      await client.query("RESET ROLE");
      await client.query("COMMIT");
      return { created: true };
    }
    await client.query("SET LOCAL search_path = pg_catalog");
    const violations = await auditWith(client, schema, owner, undefined, options, false);
    await client.query("ROLLBACK");
    if (violations.length > 0) throw new CoordinatorInstallError(`coordinator schema "${schema}" already exists and is not what this build installs`, violations);
    return { created: false };
  } catch (err) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw err;
  } finally {
    client.release();
  }
}

/** Grants the five application roles (distinct from each other and from the owner). Idempotent. */
export async function grantCoordinatorRoles(pool: Pool, schema: string, owner: string, roles: CoordinatorRoles): Promise<void> {
  coordinatorGrantsSql(schema, owner, roles); // validates every name and the distinctness BEFORE touching the database
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    for (const role of Object.values(roles)) {
      const r = await client.query<{ rolsuper: boolean }>("SELECT rolsuper FROM pg_roles WHERE rolname = $1", [role]);
      if (r.rows[0] === undefined) throw new CoordinatorInstallError(`the role "${role}" does not exist`);
      if (r.rows[0].rolsuper) throw new CoordinatorInstallError(`the role "${role}" is a superuser: a superuser bypasses every privilege and trigger of this schema`);
    }
    await client.query(coordinatorGrantsSql(schema, owner, roles));
    await client.query("COMMIT");
  } catch (err) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw err;
  } finally {
    client.release();
  }
}

/**
 * Read-only audit of an installed schema. Returns the list of violations (empty = what this build installs, with the roles confined to their families). It checks: the schema and every table,
 * sequence and function belong to the owner; the version, the DDL fingerprint of this build and a CATALOG fingerprint recomputed now (function bodies, constraints, triggers, columns, indexes, the
 * config row: a function replaced, a CHECK dropped or an index removed after installation changes it); every trigger exists and is enabled; the API functions are SECURITY DEFINER with a pinned
 * empty search_path; nothing is granted to PUBLIC; and, when `roles` is given, no role has any write privilege on any table or any sequence, none can read the claim token hash, none can CREATE in
 * the schema, none is a member of any role, and each can EXECUTE exactly the functions of its family. With `strictTemp`, no role may hold the TEMP privilege on the database (PUBLIC has it by
 * default: revoke it from PUBLIC where the cluster allows).
 * The audit NEVER executes anything that lives in the audited schema before it has checked that it is what this build created (a plain table owned by the owner): a pre-existing schema may be hostile.
 */
export async function auditCoordinatorSchema(pool: Pool, schema: string, owner: string, roles?: CoordinatorRoles, options?: Omit<CoordinatorInstallOptions, "schema" | "owner"> & { strictTemp?: boolean }): Promise<string[]> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN READ ONLY");
    await client.query("SET LOCAL search_path = pg_catalog");
    const { strictTemp, ...rest } = options ?? {};
    const violations = await auditWith(client, assertIdentifier(schema, "schema name"), assertIdentifier(owner, "owner role"), roles, options === undefined ? undefined : { schema, owner, ...rest }, strictTemp === true);
    await client.query("ROLLBACK");
    return violations;
  } catch (err) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw err;
  } finally {
    client.release();
  }
}

/** sha-256 of the live catalog description of the schema (see auditCoordinatorSchema). The config row is read only when the table is the plain owner-owned table this build created. */
async function catalogFingerprint(client: PoolClient, schema: string): Promise<string> {
  const rows = await client.query<{ k: string; v: string }>(
    `SELECT x.k, x.v FROM (
       SELECT 'fn:' || p.proname || '(' || pg_get_function_identity_arguments(p.oid) || ')' AS k, pg_get_functiondef(p.oid) AS v FROM pg_proc p WHERE p.pronamespace = $1::regnamespace
       UNION ALL SELECT 'con:' || c.conrelid::regclass::text || ':' || c.conname, pg_get_constraintdef(c.oid) FROM pg_constraint c WHERE c.connamespace = $1::regnamespace
       UNION ALL SELECT 'trg:' || t.tgrelid::regclass::text || ':' || t.tgname, pg_get_triggerdef(t.oid) FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid WHERE c.relnamespace = $1::regnamespace AND NOT t.tgisinternal
       UNION ALL SELECT 'col:' || a.attrelid::regclass::text || ':' || a.attname, format_type(a.atttypid, a.atttypmod) || ':' || a.attnotnull::text || ':' || coalesce(pg_get_expr(d.adbin, d.adrelid), '') || ':' || a.attidentity::text
         FROM pg_attribute a JOIN pg_class c ON c.oid = a.attrelid LEFT JOIN pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum
         WHERE c.relnamespace = $1::regnamespace AND c.relkind = 'r' AND a.attnum > 0 AND NOT a.attisdropped
       UNION ALL SELECT 'idx:' || i.indexname, i.indexdef FROM pg_indexes i WHERE i.schemaname = $2
     ) x ORDER BY x.k`, [schema, schema]);
  const config = await client.query<{ ordinary_min: number }>(`SELECT ordinary_min FROM ${schema}.config`);
  const text = [...rows.rows.map((r) => `${r.k}=${r.v}`), `cfg=${config.rows.map((r) => r.ordinary_min).join(",")}`].join("\n");
  return createHash("sha256").update(text, "utf8").digest("hex");
}

async function auditWith(client: PoolClient, schema: string, owner: string, roles: CoordinatorRoles | undefined, options: CoordinatorInstallOptions | undefined, strictTemp: boolean): Promise<string[]> {
  const v: string[] = [];
  const q = async <T extends Record<string, unknown>>(sql: string, params: unknown[] = []): Promise<T[]> => (await client.query<T>(sql, params)).rows;
  const ns = (await q<{ owner: string }>("SELECT pg_get_userbyid(nspowner) AS owner FROM pg_namespace WHERE nspname = $1", [schema]))[0];
  if (ns === undefined) return [`schema ${schema} does not exist`];
  if (ns.owner !== owner) v.push(`schema owner is ${ns.owner}, expected ${owner}`);
  const objects = await q<{ kind: string; name: string; owner: string }>(
    `SELECT CASE c.relkind WHEN 'r' THEN 'table' WHEN 'S' THEN 'sequence' WHEN 'i' THEN 'index' ELSE c.relkind::text END AS kind, c.relname AS name, pg_get_userbyid(c.relowner) AS owner
       FROM pg_class c WHERE c.relnamespace = $1::regnamespace AND c.relkind IN ('r','S','v','m','f','p')
     UNION ALL SELECT 'function', p.proname, pg_get_userbyid(p.proowner) FROM pg_proc p WHERE p.pronamespace = $1::regnamespace`, [schema]);
  for (const o of objects) if (o.owner !== owner) v.push(`${o.kind} ${o.name} is owned by ${o.owner}, expected ${owner}`);
  const tables = objects.filter((o) => o.kind === "table").map((o) => o.name);
  for (const t of EXPECTED_TABLES) if (!tables.includes(t)) v.push(`table ${t} is missing`);
  for (const t of tables) if (!EXPECTED_TABLES.includes(t)) v.push(`unexpected table ${t}`);
  // Nothing of the audited schema is executed until it is shown to be what this build created: a plain TABLE (not a view, not a foreign table) owned by the owner, with the expected columns.
  const plain = async (table: string, columns: string[]): Promise<boolean> => {
    const t = (await q<{ relkind: string; owner: string }>("SELECT c.relkind::text AS relkind, pg_get_userbyid(c.relowner) AS owner FROM pg_class c WHERE c.relnamespace = $1::regnamespace AND c.relname = $2", [schema, table]))[0];
    if (t === undefined) { v.push(`${table} is missing`); return false; }
    if (t.relkind !== "r") { v.push(`${table} is not a plain table (relkind ${t.relkind}): it was NOT read`); return false; }
    if (t.owner !== owner) { v.push(`${table} is owned by ${t.owner}, expected ${owner}: it was NOT read`); return false; }
    const cols = (await q<{ attname: string }>("SELECT a.attname FROM pg_attribute a JOIN pg_class c ON c.oid = a.attrelid WHERE c.relnamespace = $1::regnamespace AND c.relname = $2 AND a.attnum > 0 AND NOT a.attisdropped ORDER BY a.attnum", [schema, table])).map((c) => c.attname);
    if (cols.join(",") !== columns.join(",")) { v.push(`${table} has unexpected columns (${cols.join(",")}): it was NOT read`); return false; }
    return true;
  };
  const infoOk = await plain("schema_info", ["version", "ddl_sha256", "catalog_sha256"]);
  const configOk = await plain("config", ["singleton", "ordinary_min"]);
  const info = infoOk ? (await q<{ version: number; ddl_sha256: string; catalog_sha256: string }>(`SELECT version, ddl_sha256, catalog_sha256 FROM ${schema}.schema_info`))[0] : undefined;
  if (infoOk && info === undefined) v.push("schema_info is empty (not a schema this build installed)");
  if (info !== undefined) {
    if (info.version !== COORDINATOR_SCHEMA_VERSION) v.push(`schema version ${info.version}, this build needs ${COORDINATOR_SCHEMA_VERSION} (there is no migration path)`);
    if (options !== undefined && info.ddl_sha256 !== coordinatorDdlFingerprint(options)) v.push("the DDL fingerprint differs from the one this build installs for these options");
    if (configOk && info.catalog_sha256 !== (await catalogFingerprint(client, schema))) v.push("the live catalog (function bodies, constraints, triggers, columns, indexes or config) differs from what was installed");
  }
  const triggers = await q<{ name: string; enabled: string; table: string }>(
    "SELECT t.tgname AS name, t.tgenabled AS enabled, c.relname AS table FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid WHERE c.relnamespace = $1::regnamespace AND NOT t.tgisinternal", [schema]);
  for (const t of EXPECTED_TRIGGERS) {
    const found = triggers.find((x) => x.name === t);
    if (found === undefined) v.push(`trigger ${t} is missing`);
    else if (found.enabled !== "O") v.push(`trigger ${t} is not enabled (tgenabled=${found.enabled})`);
  }
  const fns = await q<{ name: string; secdef: boolean; config: string[] | null; public_exec: boolean }>(
    `SELECT p.proname AS name, p.prosecdef AS secdef, p.proconfig AS config, has_function_privilege('public', p.oid, 'EXECUTE') AS public_exec FROM pg_proc p WHERE p.pronamespace = $1::regnamespace`, [schema]);
  for (const f of fns) {
    if (f.public_exec) v.push(`function ${f.name} is executable by PUBLIC`);
    if (!(f.config ?? []).some((c) => c === "search_path=" || c === 'search_path=""')) v.push(`function ${f.name} does not pin an empty search_path`);
    if (API_FUNCTIONS.includes(f.name) && !f.secdef) v.push(`API function ${f.name} is not SECURITY DEFINER`);
    if (!API_FUNCTIONS.includes(f.name) && f.secdef) v.push(`internal function ${f.name} must not be SECURITY DEFINER`);
  }
  for (const f of API_FUNCTIONS) if (!fns.some((x) => x.name === f)) v.push(`API function ${f} is missing`);
  const pubTables = await q<{ obj: string }>(`SELECT c.relname AS obj FROM pg_class c WHERE c.relnamespace = $1::regnamespace AND c.relkind = 'r' AND has_table_privilege('public', c.oid, 'SELECT,INSERT,UPDATE,DELETE,TRUNCATE')`, [schema]);
  const pubSeqs = await q<{ obj: string }>(`SELECT c.relname AS obj FROM pg_class c WHERE c.relnamespace = $1::regnamespace AND CASE WHEN c.relkind = 'S' THEN has_sequence_privilege('public', c.oid, 'USAGE,SELECT,UPDATE') ELSE false END`, [schema]);
  for (const p of [...pubTables, ...pubSeqs]) v.push(`PUBLIC has privileges on ${p.obj}`);
  if ((await q<{ ok: boolean }>("SELECT has_schema_privilege('public', $1, 'USAGE,CREATE') AS ok", [schema]))[0]?.ok) v.push("PUBLIC has privileges on the schema");
  if (roles !== undefined) {
    const names = Object.entries(roles) as [string, string][];
    for (const [family, role] of names) {
      const exists = await q("SELECT 1 FROM pg_roles WHERE rolname = $1", [role]);
      if (exists.length === 0) { v.push(`role ${role} (${family}) does not exist`); continue; }
      const flags = (await q<{ rolsuper: boolean; rolcreaterole: boolean; rolcreatedb: boolean; rolbypassrls: boolean; rolreplication: boolean }>("SELECT rolsuper, rolcreaterole, rolcreatedb, rolbypassrls, rolreplication FROM pg_roles WHERE rolname = $1", [role]))[0];
      if (flags?.rolsuper || flags?.rolcreaterole || flags?.rolcreatedb || flags?.rolbypassrls || flags?.rolreplication) v.push(`role ${role} (${family}) has elevated attributes`);
      const memberOf = await q<{ rolname: string }>("SELECT g.rolname FROM pg_auth_members m JOIN pg_roles g ON g.oid = m.roleid JOIN pg_roles u ON u.oid = m.member WHERE u.rolname = $1", [role]);
      for (const g of memberOf) v.push(`role ${role} (${family}) is a member of role ${g.rolname} (membership may let it SET ROLE or inherit privileges)`);
      if ((await q<{ ok: boolean }>("SELECT CASE WHEN to_regclass($2 || '.claims') IS NULL THEN false ELSE has_column_privilege($1, $2 || '.claims', 'claim_token_hash', 'SELECT') END AS ok", [role, schema]))[0]?.ok) v.push(`role ${role} (${family}) can read the claim token hash`);
      if (strictTemp && (await q<{ ok: boolean }>("SELECT has_database_privilege($1, current_database(), 'TEMP') AS ok", [role]))[0]?.ok) v.push(`role ${role} (${family}) holds the TEMP privilege on the database (can create temporary objects: revoke it from PUBLIC and from the role)`);
      const writes = await q<{ obj: string; priv: string }>(
        `SELECT c.relname AS obj, p.priv FROM pg_class c, unnest(ARRAY['INSERT','UPDATE','DELETE','TRUNCATE','REFERENCES','TRIGGER']) p(priv)
          WHERE c.relnamespace = $1::regnamespace AND c.relkind = 'r' AND has_table_privilege($2, c.oid, p.priv)`, [schema, role]);
      for (const w of writes) v.push(`role ${role} (${family}) holds ${w.priv} on ${w.obj}`);
      const cols = await q<{ obj: string }>(
        `SELECT c.relname AS obj FROM pg_class c WHERE c.relnamespace = $1::regnamespace AND c.relkind = 'r' AND (has_any_column_privilege($2, c.oid, 'INSERT') OR has_any_column_privilege($2, c.oid, 'UPDATE'))`, [schema, role]);
      for (const c of cols) v.push(`role ${role} (${family}) holds a column write privilege on ${c.obj}`);
      const seqs = await q<{ obj: string }>(`SELECT c.relname AS obj FROM pg_class c WHERE c.relnamespace = $1::regnamespace AND CASE WHEN c.relkind = 'S' THEN has_sequence_privilege($2, c.oid, 'USAGE,SELECT,UPDATE') ELSE false END`, [schema, role]);
      for (const s of seqs) v.push(`role ${role} (${family}) holds a privilege on sequence ${s.obj}`);
      if ((await q<{ ok: boolean }>("SELECT has_schema_privilege($1, $2, 'CREATE') AS ok", [role, schema]))[0]?.ok) v.push(`role ${role} (${family}) can CREATE in the schema`);
      if (!(await q<{ ok: boolean }>("SELECT has_schema_privilege($1, $2, 'USAGE') AS ok", [role, schema]))[0]?.ok) v.push(`role ${role} (${family}) has no USAGE on the schema`);
      const allowed = family in ROLE_FUNCTIONS ? ROLE_FUNCTIONS[family as keyof typeof ROLE_FUNCTIONS].map((f) => f.slice(0, f.indexOf("("))) : [];
      const execs = await q<{ name: string; ok: boolean }>(`SELECT p.proname AS name, has_function_privilege($2, p.oid, 'EXECUTE') AS ok FROM pg_proc p WHERE p.pronamespace = $1::regnamespace`, [schema, role]);
      for (const e of execs) {
        if (e.ok && !allowed.includes(e.name)) v.push(`role ${role} (${family}) can EXECUTE ${e.name}`);
        if (!e.ok && allowed.includes(e.name)) v.push(`role ${role} (${family}) cannot EXECUTE ${e.name}`);
      }
    }
  }
  return v;
}
