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
      await client.query(`SET LOCAL ROLE ${owner}`);
      await client.query(`INSERT INTO ${schema}.schema_info (version, ddl_sha256) VALUES ($1, $2)`, [COORDINATOR_SCHEMA_VERSION, coordinatorDdlFingerprint(options)]);
      await client.query("RESET ROLE");
      await client.query("COMMIT");
      return { created: true };
    }
    const violations = await auditWith(client, schema, owner, undefined, options);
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
 * Read-only audit of an installed schema. Returns the list of violations (empty = what this build installs, with the roles confined to their families). Checks: the schema
 * and every table, sequence and function belong to the owner; version and DDL fingerprint; every trigger exists and is enabled; the API functions are SECURITY DEFINER with a pinned
 * empty search_path; nothing is granted to PUBLIC; and, when `roles` is given, no role has any write privilege on any table or any sequence, none can create in the schema, and each one
 * can EXECUTE exactly the functions of its family.
 */
export async function auditCoordinatorSchema(pool: Pool, schema: string, owner: string, roles?: CoordinatorRoles, options?: Omit<CoordinatorInstallOptions, "schema" | "owner">): Promise<string[]> {
  const client = await pool.connect();
  try {
    return await auditWith(client, assertIdentifier(schema, "schema name"), assertIdentifier(owner, "owner role"), roles, options === undefined ? undefined : { schema, owner, ...options });
  } finally {
    client.release();
  }
}

async function auditWith(client: PoolClient, schema: string, owner: string, roles: CoordinatorRoles | undefined, options: CoordinatorInstallOptions | undefined): Promise<string[]> {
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
  const hasInfo = (await q("SELECT 1 FROM information_schema.columns WHERE table_schema = $1 AND table_name = 'schema_info' AND column_name = 'ddl_sha256'", [schema])).length === 1;
  const info = hasInfo ? (await q<{ version: number; ddl_sha256: string }>(`SELECT version, ddl_sha256 FROM ${schema}.schema_info`))[0] : undefined;
  if (info === undefined) v.push("schema_info is missing, empty or has no DDL fingerprint (not a schema this build installed)");
  else {
    if (info.version !== COORDINATOR_SCHEMA_VERSION) v.push(`schema version ${info.version}, this build needs ${COORDINATOR_SCHEMA_VERSION} (there is no migration path)`);
    if (options !== undefined && info.ddl_sha256 !== coordinatorDdlFingerprint(options)) v.push("the DDL fingerprint differs from the one this build installs for these options");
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
      const flags = (await q<{ rolsuper: boolean; rolcreaterole: boolean; rolcreatedb: boolean; rolbypassrls: boolean }>("SELECT rolsuper, rolcreaterole, rolcreatedb, rolbypassrls FROM pg_roles WHERE rolname = $1", [role]))[0];
      if (flags?.rolsuper || flags?.rolcreaterole || flags?.rolcreatedb || flags?.rolbypassrls) v.push(`role ${role} (${family}) has elevated attributes`);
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
