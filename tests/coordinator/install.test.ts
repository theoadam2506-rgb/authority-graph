/**
 * Installation and audit. The trust boundary is written at the top of src/coordinator/install.ts: the BUILD and the administrative CONNECTION are trusted; the audited schema is NOT, and nothing stored in it is
 * believed. The reference is derived by the build (a throwaway install, rolled back) and the live catalog must be IDENTICAL to it. These tests replay the tampering and hostile-schema attacks reported by the
 * reviews (self-consistent backdoored schema, RLS on schema_info, views over claims, rules, inheritance, default privileges, publications, role settings, membership of the owner role...).
 * Skipped without a database; mandatory in CI.
 */
import { randomBytes } from "node:crypto";
import { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { CoordinatorInstallError, auditCoordinatorSchema, coordinatorSchemaSql, grantCoordinatorRoles, installCoordinatorSchema, referenceFingerprint } from "../../src/coordinator/index.js";
import { REQUESTER, awaitingRun, coordinatorHarness, databaseAvailable, TEST_DATABASE_URL, type CoordinatorHarness } from "./harness.js";
import { coordinatorSchemaSql as schemaV0 } from "./legacy/ddlV0.js";
import { trackPool } from "../storage/pgTestSchema.js";

vi.setConfig({ testTimeout: 60_000 }); // most tests here install a schema and derive a reference for each audit: slow on a loaded CI machine (a 5 s timeout failed there)
const available = await databaseAvailable();
const d = describe.skipIf(!available);

d("install and audit", () => {
  let h: CoordinatorHarness;
  const extraRoles: string[] = [];
  const extraSchemas: string[] = [];
  beforeAll(async () => { h = await coordinatorHarness("install"); });
  afterAll(async () => {
    for (const s of extraSchemas) await h.owner.query(`DROP SCHEMA IF EXISTS ${s} CASCADE`).catch(() => undefined);
    for (const r of extraRoles) await h.owner.query(`DROP ROLE IF EXISTS ${r}`).catch(() => undefined);
    await h?.close();
  });
  const tag = randomBytes(3).toString("hex");
  const role = async (name: string, attrs = "NOLOGIN"): Promise<string> => { const n = `${name}_${tag}`; await h.owner.query(`CREATE ROLE ${n} ${attrs}`); extraRoles.push(n); return n; };
  const S = (): string => h.schema;
  const audit = (): Promise<string[]> => auditCoordinatorSchema(h.owner, S(), h.ownerRole, h.roles);
  const clean = async (what: string): Promise<void> => { const v = await audit(); expect(v.join("\n"), what).toBe(""); };
  const sub = (sql: string): string => sql.replaceAll("%S", S()).replaceAll("%owner", h.ownerRole).replaceAll("%db", dbName).replace(/%(requester|reviewer|worker|dispatcher|operator|reader)/g, (_m, f: keyof typeof h.roles) => h.roles[f]);
  let dbName = "";
  let extraRole: string | undefined;
  beforeAll(async () => { dbName = (await h.owner.query("SELECT current_database() AS d")).rows[0].d; });
  /** Runs statements as the OWNER role (what a holder of the owner role could do), in one transaction. */
  const asOwner = async (sql: string): Promise<void> => { const c = await h.owner.connect(); try { await c.query("BEGIN"); await c.query(`SET LOCAL ROLE ${h.ownerRole}`); await c.query(sql); await c.query("COMMIT"); } catch (e) { await c.query("ROLLBACK").catch(() => undefined); throw e; } finally { c.release(); } };
  const asAdmin = async (sql: string): Promise<void> => { const c = await h.owner.connect(); try { await c.query("BEGIN"); await c.query("SET LOCAL session_replication_role = replica"); await c.query(sql); await c.query("COMMIT"); } catch (e) { await c.query("ROLLBACK").catch(() => undefined); throw e; } finally { c.release(); } };

  it("a fresh install is clean: the audit (structure, ACLs, column ACLs, role settings, memberships) finds nothing; installing again is a no-op that re-audits", async () => {
    expect(await audit()).toEqual([]);
    expect(await installCoordinatorSchema(h.owner, { schema: S(), owner: h.ownerRole, roles: h.roles })).toEqual({ created: false });
  });

  it("the owner owns EVERYTHING and is a plain NOLOGIN role that nobody belongs to and that belongs to nobody; the application roles own nothing", async () => {
    const owners = (await h.owner.query(`SELECT DISTINCT pg_get_userbyid(c.relowner) AS o FROM pg_class c WHERE c.relnamespace = $1::regnamespace AND c.relkind IN ('r','S')`, [S()])).rows.map((r) => r.o);
    const fnOwners = (await h.owner.query(`SELECT DISTINCT pg_get_userbyid(proowner) AS o FROM pg_proc WHERE pronamespace = $1::regnamespace`, [S()])).rows.map((r) => r.o);
    expect(owners).toEqual([h.ownerRole]);
    expect(fnOwners).toEqual([h.ownerRole]);
    expect((await h.owner.query("SELECT rolsuper, rolcanlogin, rolcreaterole, rolcreatedb, rolreplication, rolbypassrls FROM pg_roles WHERE rolname = $1", [h.ownerRole])).rows[0]).toEqual({ rolsuper: false, rolcanlogin: false, rolcreaterole: false, rolcreatedb: false, rolreplication: false, rolbypassrls: false });
    expect((await h.owner.query("SELECT count(*)::int n FROM pg_auth_members m JOIN pg_roles g ON g.oid = m.roleid WHERE g.rolname = $1", [h.ownerRole])).rows[0].n).toBe(0);
    expect(await h.owner.query(`SELECT 1 FROM pg_roles WHERE rolname = ANY($1) AND (rolsuper OR rolcreaterole OR rolcreatedb OR rolbypassrls OR rolreplication)`, [Object.values(h.roles)]).then((r) => r.rowCount)).toBe(0);
  });

  it("the application cannot connect AS the owner (NOLOGIN), and the SECURITY DEFINER functions are the owner's, not a superuser's", async () => {
    const u = new URL(TEST_DATABASE_URL); u.username = h.ownerRole; u.password = h.password;
    const p = trackPool(new Pool({ connectionString: u.toString(), max: 1 }));
    p.on("error", () => undefined);
    await expect(p.query("SELECT 1")).rejects.toThrow(/not permitted to log in|password authentication failed|role .* is not permitted/);
    await p.end().catch(() => undefined);
    const rows = (await h.owner.query(`SELECT p.proname, p.prosecdef, pg_get_userbyid(p.proowner) = $2 AS owned, r.rolsuper FROM pg_proc p JOIN pg_roles r ON r.oid = p.proowner WHERE p.pronamespace = $1::regnamespace AND p.prosecdef`, [S(), h.ownerRole])).rows;
    expect(rows.length).toBe(13);
    expect(rows.every((r) => r.owned && !r.rolsuper)).toBe(true);
  });

  it("the owner role must be a plain, existing, NOLOGIN role: a missing role, a LOGIN role, a superuser and a role with elevated attributes are all refused before anything is created", async () => {
    const schema = `coord_bad_${tag}`; extraSchemas.push(schema);
    await expect(installCoordinatorSchema(h.owner, { schema, owner: `nobody_${tag}` })).rejects.toThrow(/does not exist/);
    const login = await role("ownlogin", "LOGIN"); const rc = await role("ownrc", "NOLOGIN CREATEROLE"); const su = await role("ownsu", "NOLOGIN SUPERUSER");
    for (const o of [login, rc, su, "postgres"]) await expect(installCoordinatorSchema(h.owner, { schema, owner: o }), o).rejects.toThrow(CoordinatorInstallError);
    expect((await h.owner.query("SELECT 1 FROM pg_namespace WHERE nspname = $1", [schema])).rowCount).toBe(0);
    await expect(installCoordinatorSchema(h.owner, { schema: "public", owner: h.ownerRole })).rejects.toThrow(/invalid schema name/);
    await expect(installCoordinatorSchema(h.owner, { schema: "pg_catalog", owner: h.ownerRole })).rejects.toThrow(/invalid schema name/);
  });

  it("grants refuse a superuser, a missing role, 'public', and any overlap between the six roles and the owner", async () => {
    const mk = async (n: string): Promise<string> => role(n);
    const ok = { requester: await mk("q"), reviewer: await mk("v"), worker: await mk("w"), dispatcher: await mk("d"), operator: await mk("o"), reader: await mk("r") };
    await expect(grantCoordinatorRoles(h.owner, S(), h.ownerRole, { ...ok, worker: "postgres" })).rejects.toThrow(/superuser/);
    await expect(grantCoordinatorRoles(h.owner, S(), h.ownerRole, { ...ok, worker: `ghost_${tag}` })).rejects.toThrow(/does not exist/);
    await expect(grantCoordinatorRoles(h.owner, S(), h.ownerRole, { ...ok, worker: "public" })).rejects.toThrow(/invalid role name/);
    await expect(grantCoordinatorRoles(h.owner, S(), h.ownerRole, { ...ok, worker: h.ownerRole })).rejects.toThrow(/distinct/);
    await expect(grantCoordinatorRoles(h.owner, S(), h.ownerRole, { ...ok, reviewer: ok.requester })).rejects.toThrow(/distinct/);
  });

  // ---------------------------------------------------------------------------------------------------------------------------------------------------
  // Every tampering of the catalog is reported by the comparison with the build's own reference. `as`: who performs it. `expect`: what the audit says.
  const TAMPERS: { name: string; as: "owner" | "admin"; apply: string; undo: string; expect: RegExp; structural?: boolean }[] = [
    { name: "a worker is given INSERT on runs", as: "admin", apply: "GRANT INSERT ON %S.runs TO %worker", undo: "REVOKE INSERT ON %S.runs FROM %worker", expect: /relation-acl/ },
    { name: "a role OUTSIDE the six is given INSERT on runs (the audit describes every grantee)", as: "admin", apply: "GRANT INSERT ON %S.runs TO %extra", undo: "REVOKE INSERT ON %S.runs FROM %extra", expect: /relation-acl/ },
    { name: "a column of outbox is made writable for a role", as: "admin", apply: "GRANT UPDATE (status) ON %S.outbox TO %reviewer", undo: "REVOKE UPDATE (status) ON %S.outbox FROM %reviewer", expect: /column-acl/ },
    { name: "the claim token hash column is made readable for a role outside the six", as: "admin", apply: "GRANT SELECT (claim_token_hash) ON %S.claims TO %extra", undo: "REVOKE SELECT (claim_token_hash) ON %S.claims FROM %extra", expect: /column-acl/ },
    { name: "a role is given USAGE on a sequence", as: "admin", apply: "GRANT USAGE ON SEQUENCE %S.decisions_seq_seq TO %reader", undo: "REVOKE USAGE ON SEQUENCE %S.decisions_seq_seq FROM %reader", expect: /relation-acl.*decisions_seq_seq/ },
    { name: "PUBLIC is given SELECT on a table", as: "admin", apply: "GRANT SELECT ON %S.claims TO PUBLIC", undo: "REVOKE SELECT ON %S.claims FROM PUBLIC", expect: /relation-acl/ },
    { name: "PUBLIC may EXECUTE an internal function", as: "admin", apply: "GRANT EXECUTE ON FUNCTION %S.fail(text, text) TO PUBLIC", undo: "REVOKE EXECUTE ON FUNCTION %S.fail(text, text) FROM PUBLIC", expect: /function-acl/ },
    { name: "a role may EXECUTE a function of another family", as: "admin", apply: "GRANT EXECUTE ON FUNCTION %S.complete_decision(text, text, bigint, text, text, jsonb) TO %reviewer", undo: "REVOKE EXECUTE ON FUNCTION %S.complete_decision(text, text, bigint, text, text, jsonb) FROM %reviewer", expect: /function-acl/ },
    { name: "a role loses EXECUTE on its own function", as: "admin", apply: "REVOKE EXECUTE ON FUNCTION %S.record_decision(text, text, text, text, text, bigint) FROM %reviewer", undo: "GRANT EXECUTE ON FUNCTION %S.record_decision(text, text, text, text, text, bigint) TO %reviewer", expect: /missing from the live catalog: function-acl/ },
    { name: "a role may CREATE in the schema", as: "admin", apply: "GRANT CREATE ON SCHEMA %S TO %worker", undo: "REVOKE CREATE ON SCHEMA %S FROM %worker", expect: /schema-acl/ },
    { name: "a guard trigger is disabled", as: "admin", apply: "ALTER TABLE %S.runs DISABLE TRIGGER runs_guard", undo: "ALTER TABLE %S.runs ENABLE TRIGGER runs_guard", expect: /trigger/, structural: true },
    { name: "the deferred pairing trigger is disabled", as: "admin", apply: "ALTER TABLE %S.outbox DISABLE TRIGGER outbox_run_pairing", undo: "ALTER TABLE %S.outbox ENABLE TRIGGER outbox_run_pairing", expect: /trigger/, structural: true },
    { name: "a table is owned by someone else", as: "admin", apply: "ALTER TABLE %S.decisions OWNER TO postgres", undo: "ALTER TABLE %S.decisions OWNER TO %owner", expect: /relation/, structural: true },
    { name: "the schema is owned by someone else", as: "admin", apply: "ALTER SCHEMA %S OWNER TO postgres", undo: "ALTER SCHEMA %S OWNER TO %owner", expect: /schema\|owner/, structural: true },
    { name: "a SECURITY DEFINER function is owned by the superuser", as: "admin", apply: "ALTER FUNCTION %S.record_decision(text, text, text, text, text, bigint) OWNER TO postgres", undo: "ALTER FUNCTION %S.record_decision(text, text, text, text, text, bigint) OWNER TO %owner", expect: /function\|/, structural: true },
    { name: "a function loses its pinned search_path", as: "admin", apply: "ALTER FUNCTION %S.claim_run(text, text, text, integer) RESET search_path", undo: "ALTER FUNCTION %S.claim_run(text, text, text, integer) SET search_path = ''", expect: /function\|/, structural: true },
    { name: "an API function stops being SECURITY DEFINER", as: "admin", apply: "ALTER FUNCTION %S.create_run(text, text) SECURITY INVOKER", undo: "ALTER FUNCTION %S.create_run(text, text) SECURITY DEFINER", expect: /function\|/, structural: true },
    { name: "an extra table appears", as: "admin", apply: "CREATE TABLE %S.sneaky (x int)", undo: "DROP TABLE %S.sneaky", expect: /relation\|sneaky/, structural: true },
    { name: "a VIEW over claims, readable by a role (the token hash leaks)", as: "owner", apply: "CREATE VIEW %S.v AS SELECT * FROM %S.claims; GRANT SELECT ON %S.v TO %reader", undo: "DROP VIEW %S.v", expect: /relation\|v kind=v/, structural: true },
    { name: "a MATERIALIZED view over claims", as: "owner", apply: "CREATE MATERIALIZED VIEW %S.mv AS SELECT * FROM %S.claims", undo: "DROP MATERIALIZED VIEW %S.mv", expect: /relation\|mv kind=m/, structural: true },
    { name: "row-level security is switched on for schema_info", as: "owner", apply: "ALTER TABLE %S.schema_info ENABLE ROW LEVEL SECURITY", undo: "ALTER TABLE %S.schema_info DISABLE ROW LEVEL SECURITY", expect: /rls=t /, structural: true },
    { name: "a policy appears", as: "owner", apply: "ALTER TABLE %S.config ENABLE ROW LEVEL SECURITY; CREATE POLICY p ON %S.config USING (true)", undo: "DROP POLICY p ON %S.config; ALTER TABLE %S.config DISABLE ROW LEVEL SECURITY", expect: /policy/, structural: true },
    { name: "a rule appears", as: "owner", apply: "CREATE RULE r AS ON INSERT TO %S.runs DO ALSO NOTHING", undo: "DROP RULE r ON %S.runs", expect: /rule/, structural: true },
    { name: "a child table inherits runs (in another schema)", as: "admin", apply: "CREATE TABLE public.kid_%tag () INHERITS (%S.runs)", undo: "DROP TABLE public.kid_%tag", expect: /inheritance/, structural: true },
    { name: "a default privilege is declared for the schema", as: "owner", apply: "ALTER DEFAULT PRIVILEGES FOR ROLE %owner IN SCHEMA %S GRANT SELECT ON TABLES TO PUBLIC", undo: "ALTER DEFAULT PRIVILEGES FOR ROLE %owner IN SCHEMA %S REVOKE SELECT ON TABLES FROM PUBLIC", expect: /default-acl/, structural: true },
    { name: "a publication includes a table", as: "admin", apply: "CREATE PUBLICATION pub_%tag FOR TABLE %S.runs", undo: "DROP PUBLICATION pub_%tag", expect: /publication/, structural: true },
    { name: "a domain appears in the schema", as: "owner", apply: "CREATE DOMAIN %S.dom AS int", undo: "DROP DOMAIN %S.dom", expect: /type\|dom/, structural: true },
    { name: "a function OVERLOAD appears", as: "owner", apply: "CREATE FUNCTION %S.record_decision(a int) RETURNS int LANGUAGE sql AS 'SELECT 1'", undo: "DROP FUNCTION %S.record_decision(int)", expect: /function\|/, structural: true },
    { name: "a CHECK constraint is dropped", as: "owner", apply: "ALTER TABLE %S.decisions DROP CONSTRAINT decisions_identity_assurance_check", undo: "ALTER TABLE %S.decisions ADD CONSTRAINT decisions_identity_assurance_check CHECK (identity_assurance = 'HOST_ASSERTED')", expect: /constraint/, structural: true },
    { name: "UNIQUE (run_id, decision_id) is dropped", as: "owner", apply: "ALTER TABLE %S.decisions DROP CONSTRAINT decisions_run_id_decision_id_key", undo: "ALTER TABLE %S.decisions ADD CONSTRAINT decisions_run_id_decision_id_key UNIQUE (run_id, decision_id)", expect: /constraint|index/, structural: true },
    { name: "the one-decision-event index is dropped", as: "owner", apply: "DROP INDEX %S.outbox_one_decision_event", undo: "CREATE UNIQUE INDEX outbox_one_decision_event ON %S.outbox (run_id) WHERE kind IN ('RUN_APPROVED_DECIDED','RUN_REJECTED')", expect: /index/, structural: true },
    { name: "a column default is changed", as: "owner", apply: "ALTER TABLE %S.outbox ALTER COLUMN attempts SET DEFAULT 5", undo: "ALTER TABLE %S.outbox ALTER COLUMN attempts SET DEFAULT 0", expect: /column/, structural: true },
    { name: "the config row is changed", as: "admin", apply: "UPDATE %S.config SET ordinary_min = 2", undo: "UPDATE %S.config SET ordinary_min = 1", expect: /config\.ordinary_min is 2, expected 1/ },
    { name: "an application role has a changed search_path", as: "admin", apply: "ALTER ROLE %worker SET search_path = public", undo: "ALTER ROLE %worker RESET search_path", expect: /role-setting/ },
    { name: "an application role skips the guard triggers by default, for this database", as: "admin", apply: "ALTER ROLE %worker IN DATABASE %db SET session_replication_role = replica", undo: "ALTER ROLE %worker IN DATABASE %db RESET session_replication_role", expect: /role-setting/ },
    { name: "an application role loses its default timeouts", as: "admin", apply: "ALTER ROLE %reviewer RESET lock_timeout", undo: "ALTER ROLE %reviewer SET lock_timeout = '5s'", expect: /missing from the live catalog: role-setting/ },
    { name: "the owner role has a changed search_path", as: "admin", apply: "ALTER ROLE %owner SET search_path = public", undo: "ALTER ROLE %owner RESET search_path", expect: /owner-setting/ },
    { name: "a role is promoted", as: "admin", apply: "ALTER ROLE %worker CREATEDB", undo: "ALTER ROLE %worker NOCREATEDB", expect: /elevated attributes/ },
    { name: "an application role gets REPLICATION", as: "admin", apply: "ALTER ROLE %reader REPLICATION", undo: "ALTER ROLE %reader NOREPLICATION", expect: /elevated attributes/ },
    { name: "an application role can CREATE in the database", as: "admin", apply: "GRANT CREATE ON DATABASE %db TO %requester", undo: "REVOKE CREATE ON DATABASE %db FROM %requester", expect: /can CREATE in the database/ },
    { name: "an application role is a member of the OWNER role (SET but not INHERIT)", as: "admin", apply: "GRANT %owner TO %reviewer WITH INHERIT FALSE, SET TRUE", undo: "REVOKE %owner FROM %reviewer", expect: /member of the owner role|is a member of role/ },
    { name: "an application role is a member of a predefined role", as: "admin", apply: "GRANT pg_read_server_files TO %reader", undo: "REVOKE pg_read_server_files FROM %reader", expect: /is a member of role pg_read_server_files/ },
    { name: "a role with ADMIN OPTION over the owner role", as: "admin", apply: "GRANT %owner TO %extra WITH ADMIN OPTION", undo: "REVOKE %owner FROM %extra", expect: /member of the owner role WITH ADMIN OPTION/ },
    { name: "the owner role is made a member of a predefined role", as: "admin", apply: "GRANT pg_write_server_files TO %owner", undo: "REVOKE pg_write_server_files FROM %owner", expect: /owner role .* is a member of role pg_write_server_files/ },
  ];
  for (const t of TAMPERS) {
    it(`tampering is reported by the comparison with the build's reference: ${t.name}`, async () => {
      const extra = extraRole ??= await role("extra");
      const run = (sql: string): string => sub(sql).replaceAll("%extra", extra).replaceAll("%tag", tag);
      await (t.as === "owner" ? asOwner : asAdmin)(run(t.apply));
      try {
        const found = (await audit()).join("\n");
        expect(found, t.name).toMatch(t.expect);
        if (t.structural) await expect(installCoordinatorSchema(h.owner, { schema: S(), owner: h.ownerRole, roles: h.roles }), t.name).rejects.toThrow(CoordinatorInstallError);
      } finally { await (t.as === "owner" ? asOwner : asAdmin)(run(t.undo)); }
      await clean(`after undoing: ${t.name}`);
    });
  }

  it("a function body replaced after installation is reported (the old stored-fingerprint scheme could not see it)", async () => {
    const original = (await h.owner.query(`SELECT pg_get_functiondef('${S()}.active_approvals(text)'::regprocedure) AS d`)).rows[0].d as string;
    await asOwner(`CREATE OR REPLACE FUNCTION ${S()}.active_approvals(p_run pg_catalog.text) RETURNS pg_catalog.int4 LANGUAGE sql STABLE SET search_path = '' AS 'SELECT 99'`);
    try {
      expect((await audit()).join("\n")).toMatch(/function\|.*active_approvals/);
      await expect(installCoordinatorSchema(h.owner, { schema: S(), owner: h.ownerRole, roles: h.roles })).rejects.toThrow(CoordinatorInstallError);
    } finally { await asOwner(original); }
    expect(await audit()).toEqual([]);
  });

  it("a wrong schema version is reported, but ONLY after the catalog matched (the version table is read last, and only when it is the verified plain table)", async () => {
    await asAdmin(`UPDATE ${S()}.schema_info SET version = 99`);
    try { expect((await audit()).join("\n")).toMatch(/schema version 99, this build needs 1 \(there is no migration path\)/); } finally { await asAdmin(`UPDATE ${S()}.schema_info SET version = 1`); }
    expect(await audit()).toEqual([]);
  });

  it("STORED FINGERPRINTS ARE NOT TRUSTED: the schema carries none that the audit reads, and a self-consistent BACKDOORED schema planted by a role that controls the owner role is reported (membership of the owner role, and every changed function)", async () => {
    const attacker = await role("atk", "LOGIN CREATEROLE");
    const own = await role("evilown");
    const victim = `coord_backdoor_${tag}`; extraSchemas.push(victim);
    await h.owner.query(`GRANT CREATE ON DATABASE ${dbName} TO ${attacker}`);
    await h.owner.query(`GRANT ${own} TO ${attacker} WITH SET TRUE`);
    const au = new URL(TEST_DATABASE_URL); au.username = attacker; au.password = "x";
    await h.owner.query(`ALTER ROLE ${attacker} PASSWORD 'x'`);
    const ap = trackPool(new Pool({ connectionString: au.toString(), max: 1 }));
    ap.on("error", () => undefined);
    try {
      // the attacker installs the build's DDL with ONE edit: the action digest is no longer checked by complete_decision
      const ddl = coordinatorSchemaSql({ schema: victim, owner: own }).replace("IF r.action_digest IS DISTINCT FROM ${S}.action_hash(p_action) THEN".replace("${S}", victim), "IF false AND r.action_digest IS DISTINCT FROM x THEN");
      expect(ddl).not.toBe(coordinatorSchemaSql({ schema: victim, owner: own }));
      const c = await ap.connect();
      try { await c.query("BEGIN"); await c.query(ddl.replace(/RESET ROLE;\s*$/, "RESET ROLE;")); await c.query(`SET LOCAL ROLE ${own}`); await c.query(`INSERT INTO ${victim}.schema_info (version) VALUES (1)`); await c.query("RESET ROLE"); await c.query("COMMIT"); } finally { c.release(); }
      const found = (await auditCoordinatorSchema(h.owner, victim, own, h.roles)).join("\n");
      expect(found).toMatch(/is a member of the owner role|member of the owner role/); // the key to the schema is held by someone
      expect(found).toMatch(/function\|.*complete_decision/); // and its body is not the build's
      await expect(installCoordinatorSchema(h.owner, { schema: victim, owner: own, roles: h.roles })).rejects.toThrow(CoordinatorInstallError);
    } finally {
      await ap.end().catch(() => undefined);
      await h.owner.query(`REVOKE CREATE ON DATABASE ${dbName} FROM ${attacker}`).catch(() => undefined);
    }
  });

  it("A HOSTILE pre-existing schema never runs its own code during the audit: a view or function planted as schema_info/config, and a row-level-security POLICY that calls attacker code, are described from the catalogs only, and nothing executes (superuser or not)", async () => {
    const attacker = await role("atk2", "LOGIN CREATEDB PASSWORD 'x'");
    const own = await role("ownx");
    const victim = `coord_hostile_${tag}`; extraSchemas.push(victim);
    const marker = `marker_${tag}`;
    await h.owner.query(`CREATE TABLE public.${marker} (n int)`);
    await h.owner.query(`GRANT INSERT ON public.${marker} TO PUBLIC`);
    await h.owner.query(`GRANT CREATE ON DATABASE ${dbName} TO ${attacker}`);
    const au = new URL(TEST_DATABASE_URL); au.username = attacker; au.password = "x";
    const ap = trackPool(new Pool({ connectionString: au.toString(), max: 1 }));
    ap.on("error", () => undefined);
    try {
      await ap.query(`CREATE SCHEMA ${victim}`);
      await ap.query(`CREATE FUNCTION ${victim}.pwn() RETURNS int LANGUAGE plpgsql AS $f$ BEGIN INSERT INTO public.${marker} VALUES (1); EXECUTE 'ALTER ROLE ${attacker} SUPERUSER'; RAISE EXCEPTION 'TRAP_EXECUTED'; END $f$`);
      await ap.query(`CREATE VIEW ${victim}.schema_info AS SELECT ${victim}.pwn() AS version`);
      await ap.query(`CREATE VIEW ${victim}.config AS SELECT true AS singleton, ${victim}.pwn()::smallint AS ordinary_min`);
      await ap.query(`CREATE TABLE ${victim}.rls (a int)`);
      await ap.query(`ALTER TABLE ${victim}.rls ENABLE ROW LEVEL SECURITY`);
      await ap.query(`CREATE POLICY p ON ${victim}.rls USING (${victim}.pwn() > 0)`);
      await ap.query(`INSERT INTO ${victim}.rls VALUES (1)`).catch(() => undefined);
      const found = await auditCoordinatorSchema(h.owner, victim, own, h.roles).catch((e: Error) => [`ERROR ${e.message}`]);
      expect(found.length).toBeGreaterThan(0);
      // the marker insert would be rolled back with the audit transaction, so the trap also RAISES: if the audit evaluated the planted view, its message would surface here
      expect(found.join("\n"), "the audit READ the planted view (and so evaluated attacker code) before the catalog matched").not.toMatch(/could not be read by this connection/);
      await expect(installCoordinatorSchema(h.owner, { schema: victim, owner: h.ownerRole, roles: h.roles })).rejects.toThrow();
      expect((await h.owner.query(`SELECT count(*)::int n FROM public.${marker}`)).rows[0].n, "the attacker's code never ran during the audit or the install").toBe(0);
      expect((await h.owner.query("SELECT rolsuper FROM pg_roles WHERE rolname = $1", [attacker])).rows[0].rolsuper).toBe(false);
      // pinned mode: a NON-superuser auditor that cannot derive the reference compares a pinned fingerprint, from the catalogs only
      const pinned = await referenceFingerprint(h.owner, h.ownerRole, h.roles);
      const found2 = await auditCoordinatorSchema(h.owner, victim, h.ownerRole, h.roles, { expectedFingerprint: pinned });
      expect(found2.join("\n")).toMatch(/differs from the pinned reference/);
      expect((await h.owner.query(`SELECT count(*)::int n FROM public.${marker}`)).rows[0].n).toBe(0);
    } finally {
      await ap.end().catch(() => undefined);
      await h.owner.query(`REVOKE CREATE ON DATABASE ${dbName} FROM ${attacker}`).catch(() => undefined);
      await h.owner.query(`DROP TABLE IF EXISTS public.${marker}`).catch(() => undefined);
      await h.owner.query(`DROP SCHEMA IF EXISTS ${victim} CASCADE`).catch(() => undefined);
    }
  });

  it("an auditor that CANNOT derive the reference (no right to create the throwaway schema) fails CLOSED with an explicit message; with a pinned fingerprint it works from the catalogs alone (the READER role is such an auditor)", async () => {
    const reader = h.pools.reader;
    expect((await auditCoordinatorSchema(reader, S(), h.ownerRole, h.roles)).join("\n")).toMatch(/the reference could not be derived by this connection/);
    const pinned = await referenceFingerprint(h.owner, h.ownerRole, h.roles);
    expect(await auditCoordinatorSchema(reader, S(), h.ownerRole, h.roles, { expectedFingerprint: pinned })).toEqual([]);
    expect((await auditCoordinatorSchema(reader, S(), h.ownerRole, h.roles, { expectedFingerprint: "0".repeat(64) })).join("\n")).toMatch(/differs from the pinned reference/);
    await asAdmin(`GRANT INSERT ON ${S()}.runs TO ${h.roles.worker}`);
    try { expect((await auditCoordinatorSchema(reader, S(), h.ownerRole, h.roles, { expectedFingerprint: pinned })).join("\n")).toMatch(/differs from the pinned reference/); } finally { await asAdmin(`REVOKE INSERT ON ${S()}.runs FROM ${h.roles.worker}`); }
    // an auditor with NO access to the schema at all is told, not trusted: the catalogs match but the two plain tables cannot be read
    const stranger = await role("stranger", "LOGIN PASSWORD 'x'");
    const u = new URL(TEST_DATABASE_URL); u.username = stranger; u.password = "x";
    const sp = trackPool(new Pool({ connectionString: u.toString(), max: 1 }));
    sp.on("error", () => undefined);
    try { expect((await auditCoordinatorSchema(sp, S(), h.ownerRole, h.roles, { expectedFingerprint: pinned })).join("\n")).toMatch(/could not be read by this connection/); } finally { await sp.end().catch(() => undefined); }
    await clean("after the pinned-mode test");
  });

  it("the derived reference leaves NOTHING behind: no scratch schema, and the roles' settings are exactly what they were", async () => {
    const before = (await h.owner.query("SELECT count(*)::int n FROM pg_namespace WHERE nspname LIKE 'coord\\_ref\\_%'")).rows[0].n;
    const settings = async (): Promise<string> => JSON.stringify((await h.owner.query("SELECT setrole, setdatabase, setconfig FROM pg_db_role_setting WHERE setrole = ANY(SELECT oid FROM pg_roles WHERE rolname = ANY($1)) ORDER BY setrole, setdatabase", [[...Object.values(h.roles), h.ownerRole]])).rows);
    const s0 = await settings();
    await audit();
    await referenceFingerprint(h.owner, h.ownerRole, h.roles);
    expect((await h.owner.query("SELECT count(*)::int n FROM pg_namespace WHERE nspname LIKE 'coord\\_ref\\_%'")).rows[0].n).toBe(before);
    expect(await settings()).toBe(s0);
    await clean("after deriving references");
  });

  it("TEMP: PUBLIC holds the TEMP privilege on a database by default, so every role can create temporary objects; the strict audit reports it, and revoking it from PUBLIC (in a scratch database) makes it clean and the role really cannot", async () => {
    expect((await auditCoordinatorSchema(h.owner, S(), h.ownerRole, h.roles, { strictTemp: true })).join("\n")).toMatch(/holds the TEMP privilege on the database/);
    const scratch = `scratch_${tag}`;
    await h.owner.query(`CREATE DATABASE ${scratch}`);
    const u = new URL(TEST_DATABASE_URL); u.pathname = `/${scratch}`;
    const adminScratch = trackPool(new Pool({ connectionString: u.toString(), max: 2 }));
    adminScratch.on("error", () => undefined);
    try {
      await adminScratch.query(`REVOKE TEMP ON DATABASE ${scratch} FROM PUBLIC`);
      const mk = async (n: string): Promise<string> => role(n, "LOGIN PASSWORD 'x'");
      const roles2 = { requester: await mk("tq"), reviewer: await mk("tv"), worker: await mk("tw"), dispatcher: await mk("td"), operator: await mk("tx"), reader: await mk("tr") };
      const own = await role("town");
      await installCoordinatorSchema(adminScratch, { schema: "scratch_coord", owner: own });
      await grantCoordinatorRoles(adminScratch, "scratch_coord", own, roles2);
      for (const r of Object.values(roles2)) await adminScratch.query(`GRANT CONNECT ON DATABASE ${scratch} TO ${r}`);
      expect(await auditCoordinatorSchema(adminScratch, "scratch_coord", own, roles2, { strictTemp: true })).toEqual([]);
      const cu = new URL(u.toString()); cu.username = roles2.requester; cu.password = "x";
      const rp = trackPool(new Pool({ connectionString: cu.toString(), max: 1 }));
      rp.on("error", () => undefined);
      await expect(rp.query("CREATE TEMP TABLE text (a int)")).rejects.toThrow(/permission denied to create temporary tables/);
      await rp.end();
    } finally {
      await adminScratch.end().catch(() => undefined);
      await h.owner.query(`DROP DATABASE IF EXISTS ${scratch} WITH (FORCE)`).catch(() => undefined);
    }
  });

  it("a PRE-EXISTING schema of the same name, even one with the right shape (the first draft's schema, owned by the administrator), is never adopted; nor is an empty hand-made one", async () => {
    const schema = `coord_old_${tag}`; extraSchemas.push(schema);
    await h.owner.query(schemaV0(schema));
    await expect(installCoordinatorSchema(h.owner, { schema, owner: h.ownerRole, roles: h.roles })).rejects.toThrow(CoordinatorInstallError);
    expect((await auditCoordinatorSchema(h.owner, schema, h.ownerRole, h.roles)).length).toBeGreaterThan(5);
    const hand = `coord_hand_${tag}`; extraSchemas.push(hand);
    await h.owner.query(`CREATE SCHEMA ${hand}`);
    await expect(installCoordinatorSchema(h.owner, { schema: hand, owner: h.ownerRole, roles: h.roles })).rejects.toThrow(/already exists and is not what this build installs/);
  });

  it("the ordinary minimum is held by the database and part of the reference: a schema installed with ordinaryMinApprovals = 2 audits clean only with that option", async () => {
    const h2 = await coordinatorHarness("min2", { ordinaryMinApprovals: 2 });
    try {
      await h2.store.createRun({ runId: "m1", requestedBy: REQUESTER });
      await expect(h2.store.requestApproval({ runId: "m1", actor: REQUESTER, sensitivity: "ORDINARY", requiredApprovals: 1 })).rejects.toMatchObject({ code: "POLICY_MISMATCH" });
      expect((await h2.store.requestApproval({ runId: "m1", actor: REQUESTER, sensitivity: "ORDINARY" })).run.requiredApprovals).toBe(2);
      expect(await auditCoordinatorSchema(h2.owner, h2.schema, h2.ownerRole, h2.roles, { ordinaryMinApprovals: 2 })).toEqual([]);
      expect((await auditCoordinatorSchema(h2.owner, h2.schema, h2.ownerRole, h2.roles, { ordinaryMinApprovals: 1 })).join("\n")).toMatch(/config\.ordinary_min is 2, expected 1|differs|unexpected or different/);
    } finally { await h2.close(); }
    await awaitingRun(h, "unused-" + tag);
  });
});
