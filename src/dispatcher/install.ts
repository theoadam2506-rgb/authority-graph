import { createHash, randomBytes } from "node:crypto";
import { escapeIdentifier, type Pool, type PoolClient } from "pg";
import { DISPATCHER_SCHEMA_VERSION, LIMITS, assertIdentifier, dispatcherGrantsSql, dispatcherSchemaSql, type DispatcherInstallOptions, type DispatcherRoles } from "./ddl.js";

/**
 * TRUST BOUNDARY of the installer and the audit (what is trusted, what is checked, what is out of scope):
 *
 *  - TRUSTED, fully: the BUILD (this code and its DDL) and the CONNECTION that runs the installer/audit (an administrator: a superuser, or a role that can create a schema owned by the owner role). A compromise
 *    of either is outside what any check in the database can detect.
 *  - NOT TRUSTED, whatever it contains: the schema being audited. NOTHING stored in it is believed (no stored fingerprint: a schema can write its own). The reference the live catalog is compared to is
 *    DERIVED BY THE BUILD, outside the audited schema: the build's own DDL (and grants) installed in a throwaway schema of the same server inside a transaction that is rolled back, then described exactly the
 *    way the live schema is. The two descriptions must be IDENTICAL (or the operator may pin a fingerprint computed by `referenceFingerprint` at release time for the PostgreSQL major version in use).
 *  - The comparison reads only the system catalogs (pg_catalog functions); it NEVER evaluates anything that lives in the audited schema (no view, function, policy or rule of it is ever executed) before the
 *    live description has matched the reference. Only afterwards are two plain, now-verified tables read (the schema version and the configuration row).
 *  - THE OWNER ROLE is the key to the schema: whoever can SET ROLE to it (a member, directly or through admin rights) can rewrite everything. The audit therefore requires that NO role is a member of it (and
 *    that it is a member of none), and that it is NOLOGIN, not superuser, without elevated attributes. The installing administrator is not "a member": it acts as a superuser or through its own rights.
 *  - THE APPLICATION ROLES (requester, reviewer, worker, dispatcher, operator, reader) are confined and fully described by the reference: owners, ACLs of every object and column, role settings, memberships.
 *  - OUT OF SCOPE (an administrator's responsibility, listed in DISPATCHER_STORAGE.md): event triggers, extensions, other schemas, publications of other tables, the content of `pg_hba.conf`, the TEMP privilege
 *    granted to PUBLIC by default (reported only with `strictTemp`), anything a superuser does after the audit.
 */

export class DispatcherInstallError extends Error {
  constructor(message: string, readonly violations: readonly string[] = []) {
    super(violations.length === 0 ? message : `${message}:\n - ${violations.join("\n - ")}`);
    this.name = "DispatcherInstallError";
  }
}

const SCHEMA_TOKEN = "§schema";
export interface AuditOptions extends Omit<DispatcherInstallOptions, "schema" | "owner"> {
  /** Also report the TEMP privilege (on the database) of the application roles. PUBLIC holds it by default: revoke it from PUBLIC where the cluster allows. */
  readonly strictTemp?: boolean;
  /** A fingerprint computed by `referenceFingerprint` for this build, these options and this PostgreSQL major version: compared INSTEAD of deriving a throwaway reference (needs no privilege to create a schema). */
  readonly expectedFingerprint?: string;
}

async function assertOwnerRole(client: PoolClient, owner: string): Promise<void> {
  const r = await client.query<{ rolsuper: boolean; rolcanlogin: boolean; rolcreaterole: boolean; rolcreatedb: boolean; rolreplication: boolean; rolbypassrls: boolean }>(
    "SELECT rolsuper, rolcanlogin, rolcreaterole, rolcreatedb, rolreplication, rolbypassrls FROM pg_roles WHERE rolname = $1", [owner]);
  const row = r.rows[0];
  if (row === undefined) throw new DispatcherInstallError(`the owner role "${owner}" does not exist: create it first (NOLOGIN, not superuser)`);
  const bad = Object.entries(row).filter(([, v]) => v === true).map(([k]) => k);
  if (bad.length > 0) throw new DispatcherInstallError(`the owner role "${owner}" must be a plain NOLOGIN role that the application never uses (it owns SECURITY DEFINER functions)`, bad);
}

/**
 * Creates the dispatcher schema, owned by the dedicated OWNER role (run with an administrative connection, never the application's). If the schema already exists it is NOT adopted: its catalog is compared to
 * the reference derived by this build (structure; the grants are checked later by `auditDispatcherSchema` with the roles) and the install fails with the list of differences.
 */
export async function installDispatcherSchema(pool: Pool, options: DispatcherInstallOptions & { readonly roles?: DispatcherRoles }): Promise<{ created: boolean }> {
  const schema = assertIdentifier(options.schema, "schema name");
  const owner = assertIdentifier(options.owner, "owner role");
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query("SELECT pg_advisory_xact_lock(hashtext($1))", [`authority_dispatcher_install:${schema}`]);
    await client.query("SET LOCAL search_path = pg_catalog");
    await assertOwnerRole(client, owner);
    const exists = await client.query("SELECT 1 FROM pg_namespace WHERE nspname = $1", [schema]);
    if (exists.rowCount === 0) {
      await client.query(dispatcherSchemaSql(options));
      await client.query(`SET LOCAL ROLE ${owner}`);
      await client.query(`INSERT INTO ${schema}.schema_info (version) VALUES ($1)`, [DISPATCHER_SCHEMA_VERSION]);
      await client.query("RESET ROLE");
      await client.query("COMMIT");
      return { created: true };
    }
    // An existing schema is audited COMPLETELY, privileges included: without the roles the ACLs cannot be judged, so the install refuses to conclude rather than answer "fine".
    if (options.roles === undefined || options.roles === null) throw new DispatcherInstallError(`dispatcher schema "${schema}" already exists: pass \`roles\` so that its privileges are audited too (an audit without the roles would not look at them)`);
    const violations = await auditWith(client, schema, owner, options.roles, options);
    await client.query("ROLLBACK");
    if (violations.length > 0) throw new DispatcherInstallError(`dispatcher schema "${schema}" already exists and is not what this build installs`, violations);
    return { created: false };
  } catch (err) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw err;
  } finally {
    client.release();
  }
}

/** An audit or fingerprint WITHOUT the roles would skip every privilege comparison and could answer "clean" for a schema PUBLIC can write: it is refused, also for a caller that bypasses the types. */
function requireRoles(roles: unknown, who: string): void {
  if (roles === undefined || roles === null || typeof roles !== "object") throw new DispatcherInstallError(`${who} needs the four application roles: without them no privilege would be audited`);
}

/** Grants the four application roles (distinct from each other and from the owner). Idempotent. */
export async function grantDispatcherRoles(pool: Pool, schema: string, owner: string, roles: DispatcherRoles): Promise<void> {
  dispatcherGrantsSql(schema, owner, roles); // validates every name and the distinctness BEFORE touching the database
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    for (const role of Object.values(roles)) {
      const r = await client.query<{ rolsuper: boolean }>("SELECT rolsuper FROM pg_roles WHERE rolname = $1", [role]);
      if (r.rows[0] === undefined) throw new DispatcherInstallError(`the role "${role}" does not exist`);
      if (r.rows[0].rolsuper) throw new DispatcherInstallError(`the role "${role}" is a superuser: a superuser bypasses every privilege and trigger of this schema`);
    }
    await client.query(dispatcherGrantsSql(schema, owner, roles));
    await client.query("COMMIT");
  } catch (err) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw err;
  } finally {
    client.release();
  }
}

/**
 * Audit of an installed schema (it changes nothing that survives, but it is NOT passive: it runs in a transaction that creates and rolls back a scratch schema, so event triggers fire and catalog locks are taken meanwhile) against the reference derived by this build (see the trust boundary above). Returns the list of violations: every difference between the live catalog and the
 * reference (an object that should not exist, one that is missing, one that differs: owner, ACL, column ACL, function body and settings, trigger, constraint, index, rule, policy, row-level security flag,
 * inheritance, publication, default privilege, type, view, sequence), plus the roles' attributes, memberships, per-role GUC settings and database privileges. Empty = exactly what this build installs.
 */
export async function auditDispatcherSchema(pool: Pool, schema: string, owner: string, roles: DispatcherRoles, options: AuditOptions): Promise<string[]> {
  requireRoles(roles, "auditDispatcherSchema");
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query("SET LOCAL search_path = pg_catalog");
    const violations = await auditWith(client, assertIdentifier(schema, "schema name"), assertIdentifier(owner, "owner role"), roles, options);
    await client.query("ROLLBACK");
    return violations;
  } catch (err) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw err;
  } finally {
    client.release();
  }
}

/** The fingerprint of the reference this build derives (hex sha-256 of the sorted description lines), for an operator who wants to PIN it per release and PostgreSQL major version. */
export async function referenceFingerprint(pool: Pool, owner: string, roles: DispatcherRoles, options: AuditOptions): Promise<string> {
  requireRoles(roles, "referenceFingerprint");
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query("SET LOCAL search_path = pg_catalog");
    const lines = await derivedReference(client, assertIdentifier(owner, "owner role"), roles, options);
    await client.query("ROLLBACK");
    return createHash("sha256").update(lines.join("\n"), "utf8").digest("hex");
  } catch (err) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw err;
  } finally {
    client.release();
  }
}

type Tokens = ReadonlyMap<string, string>;
function tokensFor(owner: string, roles: DispatcherRoles | undefined): Tokens {
  const m = new Map<string, string>([[owner, "§owner"]]);
  if (roles !== undefined) for (const [family, name] of Object.entries(roles)) m.set(name, `§${family}`);
  return m;
}
function normalize(text: string, schema: string, tokens: Tokens): string {
  let out = text.replace(new RegExp(`\\b${schema}\\b`, "g"), SCHEMA_TOKEN);
  for (const [name, token] of tokens) out = out.replace(new RegExp(`\\b${name}\\b`, "g"), token);
  return out;
}

/**
 * Describes a schema from the system catalogs ONLY (no object of the schema is evaluated). Names of the schema and of the roles are replaced by tokens, so that a scratch schema and the live one compare equal.
 * `withGrants` adds everything that depends on the roles (ACLs, role settings, memberships).
 */
async function describeSchema(client: PoolClient, schema: string, owner: string, roles: DispatcherRoles | undefined, withGrants: boolean): Promise<string[]> {
  const t = tokensFor(owner, roles);
  const out: string[] = [];
  const q = async <T extends Record<string, unknown>>(sql: string, params: unknown[] = []): Promise<T[]> => (await client.query<T>(sql, params)).rows;
  const add = (kind: string, text: string): void => { out.push(`${kind}|${normalize(text, schema, t)}`); };
  const ns = (await q<{ owner: string; acl: string[] | null }>("SELECT pg_get_userbyid(nspowner) AS owner, coalesce(nspacl, acldefault('n'::\"char\", nspowner))::text[] AS acl FROM pg_namespace WHERE nspname = $1", [schema]))[0];
  if (ns === undefined) return [`missing|schema ${SCHEMA_TOKEN} does not exist`];
  add("schema", `owner=${ns.owner}`);
  if (withGrants) for (const a of (ns.acl ?? []).sort()) add("schema-acl", a);
  for (const r of await q<{ line: string }>(
    `SELECT format('%s kind=%s owner=%s rls=%s forcerls=%s replident=%s persistence=%s options=%s partition=%s inherits=%s',
       c.relname, c.relkind, pg_get_userbyid(c.relowner), c.relrowsecurity, c.relforcerowsecurity, c.relreplident, c.relpersistence, coalesce(c.reloptions::text, ''), c.relispartition,
       (SELECT coalesce(string_agg(p.relname, ','), '') FROM pg_inherits i JOIN pg_class p ON p.oid = i.inhparent WHERE i.inhrelid = c.oid)) AS line
     FROM pg_class c WHERE c.relnamespace = $1::regnamespace`, [schema])) add("relation", r.line);
  if (withGrants) {
    for (const r of await q<{ line: string }>("SELECT c.relname || ' ' || a AS line FROM pg_class c, unnest(coalesce(c.relacl, acldefault((CASE c.relkind WHEN 'S' THEN 's' ELSE 'r' END)::\"char\", c.relowner))::text[]) a WHERE c.relnamespace = $1::regnamespace AND c.relkind <> 'i'", [schema])) add("relation-acl", r.line);
    for (const r of await q<{ line: string }>("SELECT c.relname || '.' || at.attname || ' ' || a AS line FROM pg_class c JOIN pg_attribute at ON at.attrelid = c.oid, unnest(at.attacl::text[]) a WHERE c.relnamespace = $1::regnamespace AND at.attnum > 0 AND NOT at.attisdropped", [schema])) add("column-acl", r.line);
  }
  for (const r of await q<{ line: string }>(
    `SELECT c.relname || '.' || a.attname || ' collation=' || a.attcollation::regcollation::text || ' stattarget=' || coalesce(a.attstattarget::text, '') || ' attoptions=' || coalesce((SELECT string_agg(o, ',' ORDER BY o) FROM unnest(a.attoptions) o WHERE o NOT LIKE 'pg\\_attver=%'), '') || ' ' || format_type(a.atttypid, a.atttypmod) || ' notnull=' || a.attnotnull::text || ' default=' || coalesce(pg_get_expr(d.adbin, d.adrelid), '') || ' identity=' || a.attidentity::text || ' generated=' || a.attgenerated::text AS line
     FROM pg_attribute a JOIN pg_class c ON c.oid = a.attrelid LEFT JOIN pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum
     WHERE c.relnamespace = $1::regnamespace AND a.attnum > 0 AND NOT a.attisdropped AND c.relkind IN ('r','v','m','f','p')`, [schema])) add("column", r.line);
  for (const r of await q<{ line: string }>("SELECT c.relname || ' type=' || s.seqtypid::regtype::text || ' start=' || s.seqstart || ' inc=' || s.seqincrement || ' min=' || s.seqmin || ' max=' || s.seqmax || ' cache=' || s.seqcache || ' cycle=' || s.seqcycle::text AS line FROM pg_sequence s JOIN pg_class c ON c.oid = s.seqrelid WHERE c.relnamespace = $1::regnamespace", [schema])) add("sequence", r.line);
  // Every OTHER kind of object that can live in a schema (none exists in the reference): operators, collations, text-search objects, extended statistics, conversions, operator classes and families.
  for (const r of await q<{ line: string }>(`SELECT 'operator ' || oprname::text AS line FROM pg_operator WHERE oprnamespace = $1::regnamespace
      UNION ALL SELECT 'collation ' || collname::text FROM pg_collation WHERE collnamespace = $1::regnamespace
      UNION ALL SELECT 'ts-config ' || cfgname::text FROM pg_ts_config WHERE cfgnamespace = $1::regnamespace
      UNION ALL SELECT 'ts-dict ' || dictname::text FROM pg_ts_dict WHERE dictnamespace = $1::regnamespace
      UNION ALL SELECT 'ts-parser ' || prsname::text FROM pg_ts_parser WHERE prsnamespace = $1::regnamespace
      UNION ALL SELECT 'ts-template ' || tmplname::text FROM pg_ts_template WHERE tmplnamespace = $1::regnamespace
      UNION ALL SELECT 'statistics ' || stxname::text FROM pg_statistic_ext WHERE stxnamespace = $1::regnamespace
      UNION ALL SELECT 'conversion ' || conname::text FROM pg_conversion WHERE connamespace = $1::regnamespace
      UNION ALL SELECT 'opclass ' || opcname::text FROM pg_opclass WHERE opcnamespace = $1::regnamespace
      UNION ALL SELECT 'opfamily ' || opfname::text FROM pg_opfamily WHERE opfnamespace = $1::regnamespace`, [schema])) add("other-object", r.line);
  for (const r of await q<{ line: string }>("SELECT c.relname || ' ' || x.conname || ' ' || pg_get_constraintdef(x.oid) AS line FROM pg_constraint x JOIN pg_class c ON c.oid = x.conrelid WHERE x.connamespace = $1::regnamespace", [schema])) add("constraint", r.line);
  for (const r of await q<{ line: string }>("SELECT pg_get_indexdef(x.indexrelid) || ' valid=' || x.indisvalid::text || ' ready=' || x.indisready::text || ' live=' || x.indislive::text || ' immediate=' || x.indimmediate::text AS line FROM pg_index x JOIN pg_class c ON c.oid = x.indexrelid WHERE c.relnamespace = $1::regnamespace", [schema])) add("index", r.line);
  for (const r of await q<{ line: string }>("SELECT pg_get_triggerdef(t.oid) || ' enabled=' || t.tgenabled::text AS line FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid WHERE c.relnamespace = $1::regnamespace AND NOT t.tgisinternal", [schema])) add("trigger", r.line);
  for (const r of await q<{ line: string }>("SELECT pg_get_ruledef(w.oid) AS line FROM pg_rewrite w JOIN pg_class c ON c.oid = w.ev_class WHERE c.relnamespace = $1::regnamespace AND c.relkind <> 'v'", [schema])) add("rule", r.line);
  for (const r of await q<{ line: string }>("SELECT c.relname || ' ' || p.polname || ' cmd=' || p.polcmd::text || ' permissive=' || p.polpermissive::text || ' qual=' || coalesce(pg_get_expr(p.polqual, p.polrelid), '') || ' check=' || coalesce(pg_get_expr(p.polwithcheck, p.polrelid), '') AS line FROM pg_policy p JOIN pg_class c ON c.oid = p.polrelid WHERE c.relnamespace = $1::regnamespace", [schema])) add("policy", r.line);
  for (const r of await q<{ line: string }>("SELECT c.relname || ' inherited by ' || n.nspname || '.' || k.relname AS line FROM pg_inherits i JOIN pg_class c ON c.oid = i.inhparent JOIN pg_class k ON k.oid = i.inhrelid JOIN pg_namespace n ON n.oid = k.relnamespace WHERE c.relnamespace = $1::regnamespace", [schema])) add("inheritance", r.line);
  for (const r of await q<{ line: string }>("SELECT pub.pubname || ' ' || c.relname AS line FROM pg_publication_rel pr JOIN pg_publication pub ON pub.oid = pr.prpubid JOIN pg_class c ON c.oid = pr.prrelid WHERE c.relnamespace = $1::regnamespace", [schema])) add("publication", r.line);
  for (const r of await q<{ line: string }>("SELECT pg_get_userbyid(d.defaclrole) || ' ' || d.defaclobjtype::text || ' ' || d.defaclacl::text AS line FROM pg_default_acl d WHERE d.defaclnamespace = $1::regnamespace", [schema])) add("default-acl", r.line);
  for (const r of await q<{ line: string }>(
    `SELECT pg_get_functiondef(p.oid) || ' owner=' || pg_get_userbyid(p.proowner) || ' secdef=' || p.prosecdef::text || ' config=' || coalesce(p.proconfig::text, '') || ' leakproof=' || p.proleakproof::text AS line
     FROM pg_proc p WHERE p.pronamespace = $1::regnamespace`, [schema])) add("function", r.line);
  if (withGrants) for (const r of await q<{ line: string }>("SELECT p.proname || '(' || pg_get_function_identity_arguments(p.oid) || ') ' || a AS line FROM pg_proc p, unnest(coalesce(p.proacl, acldefault('f'::\"char\", p.proowner))::text[]) a WHERE p.pronamespace = $1::regnamespace", [schema])) add("function-acl", r.line);
  for (const r of await q<{ line: string }>("SELECT ty.typname || ' kind=' || ty.typtype::text || ' owner=' || pg_get_userbyid(ty.typowner) AS line FROM pg_type ty WHERE ty.typnamespace = $1::regnamespace AND ty.typrelid = 0 AND ty.typcategory <> 'A'", [schema])) add("type", r.line);
  if (roles !== undefined) {
    for (const [family, name] of Object.entries(roles)) {
      for (const r of await q<{ line: string }>("SELECT coalesce(d.datname, '*') || ' ' || cfg AS line FROM pg_db_role_setting s JOIN pg_roles u ON u.oid = s.setrole LEFT JOIN pg_database d ON d.oid = s.setdatabase, unnest(s.setconfig) cfg WHERE u.rolname = $1", [name])) add("role-setting", `${family} ${r.line}`);
    }
    for (const r of await q<{ line: string }>("SELECT coalesce(d.datname, '*') || ' ' || cfg AS line FROM pg_db_role_setting s JOIN pg_roles u ON u.oid = s.setrole LEFT JOIN pg_database d ON d.oid = s.setdatabase, unnest(s.setconfig) cfg WHERE u.rolname = $1", [owner])) add("owner-setting", r.line);
  }
  if (!withGrants) return out.filter((l) => !l.startsWith("role-setting") && !l.startsWith("owner-setting")).sort();
  return out.sort();
}

/**
 * Derives the reference: the build's own DDL (and, when roles are given, grants and role settings) installed in a THROWAWAY schema of the same name pattern, described, and rolled back. Runs inside the caller's transaction
 * (which the caller rolls back): ALTER ROLE ... SET and CREATE SCHEMA are transactional, nothing survives.
 */
async function derivedReference(client: PoolClient, owner: string, roles: DispatcherRoles | undefined, options: AuditOptions): Promise<string[]> {
  const scratch = `coord_ref_${randomBytes(6).toString("hex")}`;
  await client.query("SAVEPOINT reference");
  try {
    await client.query(dispatcherSchemaSql({ schema: scratch, owner, enforcementPointId: options.enforcementPointId, ...(options.journalWindowMs === undefined ? {} : { journalWindowMs: options.journalWindowMs }) }));
    if (roles !== undefined) {
      // The reference must describe what THIS BUILD sets, not what the live roles happen to carry: wipe the settings of the roles (transactionally: rolled back) before the build's own grants set them again.
      const db = (await client.query<{ d: string }>("SELECT current_database() AS d")).rows[0]!.d;
      for (const name of [owner, ...Object.values(roles)]) await client.query(`ALTER ROLE ${name} RESET ALL; ALTER ROLE ${name} IN DATABASE ${escapeIdentifier(db)} RESET ALL`);
      await client.query(dispatcherGrantsSql(scratch, owner, roles));
    }
    const lines = await describeSchema(client, scratch, owner, roles, roles !== undefined);
    return lines;
  } finally {
    await client.query("ROLLBACK TO SAVEPOINT reference").catch(() => undefined);
  }
}

/**
 * ABSOLUTE checks on the roles (a reference derived from the live roles could not judge their own attributes): the owner is a plain NOLOGIN role, belongs to nobody, and NOBODY belongs to it (membership with
 * SET or ADMIN rights is the key to the schema); the application roles are plain, belong to nobody, and cannot create schemas in the database.
 */
async function roleViolations(client: PoolClient, schema: string, owner: string, roles: DispatcherRoles | undefined): Promise<string[]> {
  const v: string[] = [];
  const q = async <T extends Record<string, unknown>>(sql: string, params: unknown[] = []): Promise<T[]> => (await client.query<T>(sql, params)).rows;
  const attrs = async (name: string, who: string, login: boolean): Promise<void> => {
    const r = (await q<{ rolsuper: boolean; rolcanlogin: boolean; rolcreaterole: boolean; rolcreatedb: boolean; rolreplication: boolean; rolbypassrls: boolean }>("SELECT rolsuper, rolcanlogin, rolcreaterole, rolcreatedb, rolreplication, rolbypassrls FROM pg_roles WHERE rolname = $1", [name]))[0];
    if (r === undefined) { v.push(`${who} role ${name} does not exist`); return; }
    if (r.rolsuper || r.rolcreaterole || r.rolcreatedb || r.rolreplication || r.rolbypassrls) v.push(`${who} role ${name} has elevated attributes`);
    if (!login && r.rolcanlogin) v.push(`${who} role ${name} can log in (it must never be used by an application)`);
    for (const g of await q<{ rolname: string; admin_option: boolean }>("SELECT g.rolname, m.admin_option FROM pg_auth_members m JOIN pg_roles g ON g.oid = m.roleid JOIN pg_roles u ON u.oid = m.member WHERE u.rolname = $1", [name])) v.push(`${who} role ${name} is a member of role ${g.rolname} (membership may let it SET ROLE or inherit privileges)`);
  };
  await attrs(owner, "owner", false);
  // The owner's DEFAULT PRIVILEGES (global or in any schema) apply to every object the build creates as the owner, in the live schema AND in the derived reference, so a comparison cannot see them: refuse them absolutely.
  for (const d of await q<{ line: string }>("SELECT coalesce(n.nspname, '*') || ' ' || d.defaclobjtype::text || ' ' || d.defaclacl::text AS line FROM pg_default_acl d LEFT JOIN pg_namespace n ON n.oid = d.defaclnamespace WHERE d.defaclrole = (SELECT oid FROM pg_roles WHERE rolname = $1)", [owner])) v.push(`the owner role has default privileges (${d.line}): they would grant access to every object it creates; remove them with ALTER DEFAULT PRIVILEGES … REVOKE`);
  if ((await q<{ n: string }>("SELECT current_setting('max_prepared_transactions') AS n"))[0]?.n !== "0") v.push("max_prepared_transactions is not 0: a prepared transaction keeps its locks past the end of its session and the lease of its claim");
  for (const m of await q<{ rolname: string; admin_option: boolean }>("SELECT u.rolname, m.admin_option FROM pg_auth_members m JOIN pg_roles g ON g.oid = m.roleid JOIN pg_roles u ON u.oid = m.member WHERE g.rolname = $1", [owner])) v.push(`role ${m.rolname} is a member of the owner role${m.admin_option ? " WITH ADMIN OPTION" : ""}: it can rewrite the whole schema`);
  // What the OWNER could do or hold OUTSIDE the schema: it may not create anything anywhere else (a SECURITY DEFINER function planted elsewhere runs with its rights) nor own anything else.
  if ((await q<{ ok: boolean }>("SELECT has_database_privilege($1, current_database(), 'CREATE') AS ok", [owner]))[0]?.ok) v.push(`the owner role can CREATE in the database (it could plant objects outside the schema)`);
  for (const n of await q<{ nspname: string }>("SELECT nspname FROM pg_namespace WHERE nspname NOT LIKE 'pg\\_%' AND nspname <> 'information_schema' AND nspname <> $2 AND has_schema_privilege($1, oid, 'CREATE')", [owner, schema])) v.push(`the owner role can CREATE in schema ${n.nspname} (it could plant objects outside the schema)`);
  for (const o of await q<{ what: string }>(`SELECT 'relation ' || n.nspname || '.' || c.relname AS what FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE c.relowner = (SELECT oid FROM pg_roles WHERE rolname = $1) AND n.nspname <> $2 AND n.nspname NOT LIKE 'pg\\_%'
      UNION ALL SELECT 'function ' || n.nspname || '.' || p.proname FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace WHERE p.proowner = (SELECT oid FROM pg_roles WHERE rolname = $1) AND n.nspname <> $2 AND n.nspname NOT LIKE 'pg\\_%'
      UNION ALL SELECT 'schema ' || nspname FROM pg_namespace WHERE nspowner = (SELECT oid FROM pg_roles WHERE rolname = $1) AND nspname <> $2 AND nspname NOT LIKE 'pg\\_%' LIMIT 20`, [owner, schema])) v.push(`the owner role owns ${o.what}, outside the audited schema (one owner per dispatcher schema)`);
  // Settings that void the guarantees whatever the schema looks like: database-wide or cluster-wide behaviour.
  for (const s of await q<{ cfg: string }>("SELECT cfg FROM pg_db_role_setting s, unnest(s.setconfig) cfg WHERE s.setrole = 0 AND (s.setdatabase = 0 OR s.setdatabase = (SELECT oid FROM pg_database WHERE datname = current_database())) AND (lower(cfg) LIKE 'session\\_replication\\_role=%' OR (lower(cfg) LIKE 'synchronous\\_commit=%' AND lower(replace(cfg, '''', '')) NOT IN ('synchronous_commit=on', 'synchronous_commit=remote_apply', 'synchronous_commit=true', 'synchronous_commit=yes', 'synchronous_commit=1', 'synchronous_commit=t', 'synchronous_commit=y')) OR lower(cfg) LIKE 'session\\_preload\\_libraries=%' OR lower(cfg) LIKE 'local\\_preload\\_libraries=%')")) v.push(`a database-wide or cluster-wide setting changes the behaviour of every session: ${s.cfg}`);
  if ((await q<{ v: string }>("SELECT current_setting('session_replication_role') AS v"))[0]?.v !== "origin") v.push("session_replication_role is not origin for this session (set by the server configuration or the database): triggers would not fire");
  for (const p of ["fsync", "full_page_writes"]) if ((await q<{ v: string }>("SELECT current_setting($1) AS v", [p]))[0]?.v !== "on") v.push(`${p} is not on: an acknowledged COMMIT would not be durable`);
  for (const who of [owner, ...(roles === undefined ? [] : Object.values(roles))]) if ((await q<{ n: number }>("SELECT count(*)::int AS n FROM pg_roles WHERE rolname = $1", [who]))[0]?.n === 1) for (const param of ["session_replication_role", "session_preload_libraries", "local_preload_libraries"]) {
    if ((await q<{ ok: boolean }>("SELECT has_parameter_privilege($1, $2, 'SET') AS ok", [who, param]))[0]?.ok && !(await q<{ s: boolean }>("SELECT rolsuper AS s FROM pg_roles WHERE rolname = $1", [who]))[0]?.s) v.push(`role ${who} may SET ${param} (a parameter grant that disables triggers or loads code)`);
  }
  if (roles !== undefined) {
    for (const [family, name] of Object.entries(roles)) {
      await attrs(name, `application (${family})`, true);
      if ((await q<{ ok: boolean }>("SELECT has_database_privilege($1, current_database(), 'CREATE') AS ok", [name]))[0]?.ok) v.push(`role ${name} (${family}) can CREATE in the database (it could plant a schema)`);
    }
  }
  return v;
}

async function auditWith(client: PoolClient, schema: string, owner: string, roles: DispatcherRoles | undefined, options: AuditOptions | DispatcherInstallOptions | undefined): Promise<string[]> {
  const opts: AuditOptions = (options ?? {}) as AuditOptions;
  const v: string[] = await roleViolations(client, schema, owner, roles);
  const withGrants = roles !== undefined;
  const live = await describeSchema(client, schema, owner, roles, withGrants);
  let expected: string[] | undefined;
  if (opts.expectedFingerprint !== undefined) {
    const fp = createHash("sha256").update(live.join("\n"), "utf8").digest("hex");
    if (fp !== opts.expectedFingerprint) v.push(`the live catalog fingerprint ${fp.slice(0, 16)}… differs from the pinned reference ${opts.expectedFingerprint.slice(0, 16)}…`);
  } else {
    try {
      expected = await derivedReference(client, owner, roles, opts);
    } catch (err) {
      return [`the reference could not be derived by this connection (it needs the right to create a schema owned by the owner role; otherwise pin a fingerprint from referenceFingerprint): ${(err as Error).message}`];
    }
    const liveSet = new Set(live);
    const refSet = new Set(expected);
    for (const l of live) if (!refSet.has(l)) v.push(`unexpected or different in the live catalog: ${l.length > 400 ? `${l.slice(0, 400)}…` : l}`);
    for (const l of expected) if (!liveSet.has(l)) v.push(`missing from the live catalog: ${l.length > 400 ? `${l.slice(0, 400)}…` : l}`);
  }
  if (roles !== undefined && opts.strictTemp === true) {
    for (const [family, role] of Object.entries(roles)) {
      const r = await client.query<{ ok: boolean }>("SELECT has_database_privilege($1, current_database(), 'TEMP') AS ok", [role]);
      if (r.rows[0]?.ok) v.push(`role ${role} (${family}) holds the TEMP privilege on the database (can create temporary objects: revoke it from PUBLIC and from the role)`);
    }
  }
  // Only now that the live catalog matched the reference are the two plain tables READ (verified: owner-owned, no policy, no rule, no view): the schema version and the configuration row.
  if (v.length === 0) {
    try {
      const info = (await client.query<{ version: number }>(`SELECT version FROM ${schema}.schema_info`)).rows;
      if (info.length !== 1 || info[0]?.version !== DISPATCHER_SCHEMA_VERSION) v.push(`schema version ${String(info[0]?.version)}, this build needs ${DISPATCHER_SCHEMA_VERSION} (there is no migration path)`);
      const cfg = (await client.query<{ enforcement_point_id: string; journal_window_ms: number }>(`SELECT enforcement_point_id, journal_window_ms FROM ${schema}.config`)).rows;
      const wantedWindow = opts.journalWindowMs ?? LIMITS.defaultJournalWindowMs;
      if (cfg.length !== 1 || cfg[0]?.enforcement_point_id !== opts.enforcementPointId || cfg[0]?.journal_window_ms !== wantedWindow) {
        v.push(`config is ${JSON.stringify(cfg[0])}, expected enforcement point ${opts.enforcementPointId} and journal window ${wantedWindow} ms`);
      }
    } catch (err) {
      v.push(`the schema version and the configuration row could not be read by this connection (${(err as Error).message}): run the audit as an administrator or as the reader role`);
    }
  }
  return v;
}
