/**
 * Installation and audit: a dedicated owner, five distinct roles, and a schema that is never trusted just because it exists. Tampering (as the administrator) is detected by the audit and
 * makes the installer refuse the schema. Skipped without a database; mandatory in CI.
 */
import { randomBytes } from "node:crypto";
import { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { CoordinatorInstallError, auditCoordinatorSchema, grantCoordinatorRoles, installCoordinatorSchema } from "../../src/coordinator/index.js";
import { REQUESTER, awaitingRun, coordinatorHarness, databaseAvailable, TEST_DATABASE_URL, type CoordinatorHarness } from "./harness.js";
import { coordinatorSchemaSql as schemaV0 } from "./legacy/ddlV0.js";
import { trackPool } from "../storage/pgTestSchema.js";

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

  it("a fresh install is clean: the audit finds nothing, for the structure and for each role's privileges", async () => {
    expect(await audit()).toEqual([]);
    expect(await installCoordinatorSchema(h.owner, { schema: S(), owner: h.ownerRole })).toEqual({ created: false }); // idempotent: the existing schema is audited and accepted
  });

  it("the owner owns EVERYTHING and is a plain NOLOGIN role that the application never uses; the application roles own nothing", async () => {
    const owners = (await h.owner.query(`SELECT DISTINCT pg_get_userbyid(c.relowner) AS o FROM pg_class c WHERE c.relnamespace = $1::regnamespace AND c.relkind IN ('r','S')`, [S()])).rows.map((r) => r.o);
    const fnOwners = (await h.owner.query(`SELECT DISTINCT pg_get_userbyid(proowner) AS o FROM pg_proc WHERE pronamespace = $1::regnamespace`, [S()])).rows.map((r) => r.o);
    expect(owners).toEqual([h.ownerRole]);
    expect(fnOwners).toEqual([h.ownerRole]);
    const flags = (await h.owner.query("SELECT rolsuper, rolcanlogin, rolcreaterole, rolcreatedb, rolreplication, rolbypassrls FROM pg_roles WHERE rolname = $1", [h.ownerRole])).rows[0];
    expect(flags).toEqual({ rolsuper: false, rolcanlogin: false, rolcreaterole: false, rolcreatedb: false, rolreplication: false, rolbypassrls: false });
    expect(await h.owner.query(`SELECT 1 FROM pg_roles WHERE rolname = ANY($1) AND (rolsuper OR rolcreaterole OR rolcreatedb OR rolbypassrls)`, [Object.values(h.roles)]).then((r) => r.rowCount)).toBe(0);
  });

  it("the application cannot connect AS the owner (NOLOGIN), and the SECURITY DEFINER functions are the owner's, not a superuser's", async () => {
    const u = new URL(TEST_DATABASE_URL); u.username = h.ownerRole; u.password = h.password;
    const p = trackPool(new Pool({ connectionString: u.toString(), max: 1 }));
    await expect(p.query("SELECT 1")).rejects.toThrow(/not permitted to log in|password authentication failed|role .* is not permitted/);
    await p.end().catch(() => undefined);
    const rows = (await h.owner.query(`SELECT p.proname, p.prosecdef, pg_get_userbyid(p.proowner) = $2 AS owned, r.rolsuper FROM pg_proc p JOIN pg_roles r ON r.oid = p.proowner WHERE p.pronamespace = $1::regnamespace AND p.prosecdef`, [S(), h.ownerRole])).rows;
    expect(rows.length).toBe(10);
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

  it("grants refuse a superuser, a missing role, 'public', and any overlap between the five roles and the owner", async () => {
    const q = await role("q"); const v = await role("v"); const w = await role("w"); const dsp = await role("d"); const r = await role("r");
    const ok = { requester: q, reviewer: v, worker: w, dispatcher: dsp, reader: r };
    await expect(grantCoordinatorRoles(h.owner, S(), h.ownerRole, { ...ok, worker: "postgres" })).rejects.toThrow(/superuser/);
    await expect(grantCoordinatorRoles(h.owner, S(), h.ownerRole, { ...ok, worker: `ghost_${tag}` })).rejects.toThrow(/does not exist/);
    await expect(grantCoordinatorRoles(h.owner, S(), h.ownerRole, { ...ok, worker: "public" })).rejects.toThrow(/invalid role name/);
    await expect(grantCoordinatorRoles(h.owner, S(), h.ownerRole, { ...ok, worker: h.ownerRole })).rejects.toThrow(/distinct/);
    await expect(grantCoordinatorRoles(h.owner, S(), h.ownerRole, { ...ok, reviewer: q })).rejects.toThrow(/distinct/);
  });

  const TAMPERS: { name: string; apply: string; undo: string; expect: RegExp; structural: boolean }[] = [
    { name: "a worker is given INSERT on runs", apply: "GRANT INSERT ON %S.runs TO %worker", undo: "REVOKE INSERT ON %S.runs FROM %worker", expect: /holds INSERT on runs/, structural: false },
    { name: "a role is given UPDATE on one column of outbox", apply: "GRANT UPDATE (status) ON %S.outbox TO %reviewer", undo: "REVOKE UPDATE (status) ON %S.outbox FROM %reviewer", expect: /column write privilege on outbox/, structural: false },
    { name: "a role is given USAGE on a sequence", apply: "GRANT USAGE ON SEQUENCE %S.decisions_seq_seq TO %reader", undo: "REVOKE USAGE ON SEQUENCE %S.decisions_seq_seq FROM %reader", expect: /privilege on sequence decisions_seq_seq/, structural: false },
    { name: "PUBLIC is given SELECT on a table", apply: "GRANT SELECT ON %S.claims TO PUBLIC", undo: "REVOKE SELECT ON %S.claims FROM PUBLIC", expect: /PUBLIC has privileges on claims/, structural: true },
    { name: "PUBLIC may EXECUTE an internal function", apply: "GRANT EXECUTE ON FUNCTION %S.fail(text, text) TO PUBLIC", undo: "REVOKE EXECUTE ON FUNCTION %S.fail(text, text) FROM PUBLIC", expect: /executable by PUBLIC/, structural: true },
    { name: "a role may EXECUTE a function of another family", apply: "GRANT EXECUTE ON FUNCTION %S.complete_decision(text, text, bigint, text, text, jsonb) TO %reviewer", undo: "REVOKE EXECUTE ON FUNCTION %S.complete_decision(text, text, bigint, text, text, jsonb) FROM %reviewer", expect: /can EXECUTE complete_decision/, structural: false },
    { name: "a role loses EXECUTE on its own function", apply: "REVOKE EXECUTE ON FUNCTION %S.record_decision(text, text, text, text, text, bigint) FROM %reviewer", undo: "GRANT EXECUTE ON FUNCTION %S.record_decision(text, text, text, text, text, bigint) TO %reviewer", expect: /cannot EXECUTE record_decision/, structural: false },
    { name: "a role may CREATE in the schema", apply: "GRANT CREATE ON SCHEMA %S TO %worker", undo: "REVOKE CREATE ON SCHEMA %S FROM %worker", expect: /can CREATE in the schema/, structural: false },
    { name: "a guard trigger is disabled", apply: "ALTER TABLE %S.runs DISABLE TRIGGER runs_guard", undo: "ALTER TABLE %S.runs ENABLE TRIGGER runs_guard", expect: /trigger runs_guard is not enabled/, structural: true },
    { name: "the deferred pairing trigger is disabled", apply: "ALTER TABLE %S.outbox DISABLE TRIGGER outbox_run_pairing", undo: "ALTER TABLE %S.outbox ENABLE TRIGGER outbox_run_pairing", expect: /trigger outbox_run_pairing is not enabled/, structural: true },
    { name: "a table is owned by someone else", apply: "ALTER TABLE %S.decisions OWNER TO postgres", undo: "ALTER TABLE %S.decisions OWNER TO %owner", expect: /table decisions is owned by postgres/, structural: true },
    { name: "a SECURITY DEFINER function is owned by the superuser", apply: "ALTER FUNCTION %S.record_decision(text, text, text, text, text, bigint) OWNER TO postgres", undo: "ALTER FUNCTION %S.record_decision(text, text, text, text, text, bigint) OWNER TO %owner", expect: /function record_decision is owned by postgres/, structural: true },
    { name: "a function loses its pinned search_path", apply: "ALTER FUNCTION %S.claim_run(text, text, text, integer) RESET search_path", undo: "ALTER FUNCTION %S.claim_run(text, text, text, integer) SET search_path = ''", expect: /claim_run does not pin an empty search_path/, structural: true },
    { name: "an API function stops being SECURITY DEFINER", apply: "ALTER FUNCTION %S.create_run(text, text) SECURITY INVOKER", undo: "ALTER FUNCTION %S.create_run(text, text) SECURITY DEFINER", expect: /API function create_run is not SECURITY DEFINER/, structural: true },
    { name: "an internal helper becomes SECURITY DEFINER", apply: "ALTER FUNCTION %S.fail(text, text) SECURITY DEFINER", undo: "ALTER FUNCTION %S.fail(text, text) SECURITY INVOKER", expect: /internal function fail must not be SECURITY DEFINER/, structural: true },
    { name: "an extra table appears", apply: "CREATE TABLE %S.sneaky (x int)", undo: "DROP TABLE %S.sneaky", expect: /unexpected table sneaky/, structural: true },
    { name: "a role is promoted", apply: "ALTER ROLE %worker CREATEDB", undo: "ALTER ROLE %worker NOCREATEDB", expect: /elevated attributes/, structural: false },
  ];
  for (const t of TAMPERS) {
    it(`tampering is detected, and the installer then refuses the schema: ${t.name}`, async () => {
      const sub = (sql: string): string => sql.replaceAll("%S", S()).replaceAll("%owner", h.ownerRole).replace(/%(requester|reviewer|worker|dispatcher|reader)/g, (_m, f: keyof typeof h.roles) => h.roles[f]);
      await h.owner.query(sub(t.apply));
      try {
        const found = await audit();
        expect(found.join("\n")).toMatch(t.expect);
        if (t.structural) await expect(installCoordinatorSchema(h.owner, { schema: S(), owner: h.ownerRole })).rejects.toThrow(CoordinatorInstallError); // structural tampering: the installer itself refuses; role-specific drift needs the role list, which the operator's audit passes
      } finally { await h.owner.query(sub(t.undo)); }
      expect(await audit()).toEqual([]);
    });
  }

  it("a wrong schema version, or a DDL that is not this build's (fingerprint), is refused: no silent trust, and no migration path is pretended", async () => {
    const c = await h.owner.connect();
    try {
      await c.query("BEGIN"); await c.query("SET LOCAL session_replication_role = replica");
      await c.query(`UPDATE ${S()}.schema_info SET version = 99`);
      await c.query("COMMIT");
      expect((await audit()).join("\n")).toMatch(/schema version 99, this build needs 1 \(there is no migration path\)/);
      await expect(installCoordinatorSchema(h.owner, { schema: S(), owner: h.ownerRole })).rejects.toThrow(/already exists and is not what this build installs/);
      await c.query("BEGIN"); await c.query("SET LOCAL session_replication_role = replica");
      await c.query(`UPDATE ${S()}.schema_info SET version = 1, ddl_sha256 = repeat('0', 64)`);
      await c.query("COMMIT");
      await expect(installCoordinatorSchema(h.owner, { schema: S(), owner: h.ownerRole })).rejects.toThrow(/fingerprint/);
    } finally { c.release(); }
    // restore the real fingerprint by reinstalling the same options into a scratch schema and copying it back
    const { coordinatorDdlFingerprint } = await import("../../src/coordinator/index.js");
    const c2 = await h.owner.connect();
    try {
      await c2.query("BEGIN"); await c2.query("SET LOCAL session_replication_role = replica");
      await c2.query(`UPDATE ${S()}.schema_info SET ddl_sha256 = $1`, [coordinatorDdlFingerprint({ schema: S(), owner: h.ownerRole })]);
      await c2.query("COMMIT");
    } finally { c2.release(); }
    expect(await audit()).toEqual([]);
  });

  it("the catalog fingerprint catches what the checklist cannot: a function body replaced, a CHECK dropped, a UNIQUE constraint dropped, an index dropped, the config row changed, a column default changed", async () => {
    const ownerSql = async (sql: string): Promise<void> => { const c = await h.owner.connect(); try { await c.query("BEGIN"); await c.query(`SET LOCAL ROLE ${h.ownerRole}`); await c.query(sql); await c.query("COMMIT"); } catch (e) { await c.query("ROLLBACK").catch(() => undefined); throw e; } finally { c.release(); } };
    const adminSql = async (sql: string): Promise<void> => { const c = await h.owner.connect(); try { await c.query("BEGIN"); await c.query("SET LOCAL session_replication_role = replica"); await c.query(sql); await c.query("COMMIT"); } catch (e) { await c.query("ROLLBACK").catch(() => undefined); throw e; } finally { c.release(); } };
    const original = (await h.owner.query(`SELECT pg_get_functiondef('${S()}.active_approvals(text)'::regprocedure) AS d`)).rows[0].d as string;
    const cases: { name: string; apply: () => Promise<void>; undo: () => Promise<void> }[] = [
      { name: "active_approvals() returns 99", apply: () => ownerSql(`CREATE OR REPLACE FUNCTION ${S()}.active_approvals(p_run pg_catalog.text) RETURNS pg_catalog.int4 LANGUAGE sql STABLE SET search_path = '' AS 'SELECT 99'`), undo: () => ownerSql(original) },
      { name: "a CHECK constraint is dropped", apply: () => ownerSql(`ALTER TABLE ${S()}.decisions DROP CONSTRAINT decisions_identity_assurance_check`), undo: () => ownerSql(`ALTER TABLE ${S()}.decisions ADD CONSTRAINT decisions_identity_assurance_check CHECK (identity_assurance = 'HOST_ASSERTED')`) },
      { name: "UNIQUE (run_id, decision_id) is dropped", apply: () => ownerSql(`ALTER TABLE ${S()}.decisions DROP CONSTRAINT decisions_run_id_decision_id_key`), undo: () => ownerSql(`ALTER TABLE ${S()}.decisions ADD CONSTRAINT decisions_run_id_decision_id_key UNIQUE (run_id, decision_id)`) },
      { name: "the one-decision-event index is dropped", apply: () => ownerSql(`DROP INDEX ${S()}.outbox_one_decision_event`), undo: () => ownerSql(`CREATE UNIQUE INDEX outbox_one_decision_event ON ${S()}.outbox (run_id) WHERE kind IN ('RUN_APPROVED_DECIDED','RUN_REJECTED')`) },
      { name: "the config row is changed", apply: () => adminSql(`UPDATE ${S()}.config SET ordinary_min = 2`), undo: () => adminSql(`UPDATE ${S()}.config SET ordinary_min = 1`) },
      { name: "a column default is changed", apply: () => ownerSql(`ALTER TABLE ${S()}.outbox ALTER COLUMN attempts SET DEFAULT 5`), undo: () => ownerSql(`ALTER TABLE ${S()}.outbox ALTER COLUMN attempts SET DEFAULT 0`) },
    ];
    for (const t of cases) {
      await t.apply();
      try {
        const found = (await audit()).join("\n");
        expect(found, t.name).toMatch(/live catalog .* differs from what was installed/);
        await expect(installCoordinatorSchema(h.owner, { schema: S(), owner: h.ownerRole }), t.name).rejects.toThrow(CoordinatorInstallError);
      } finally { await t.undo(); }
    }
    expect(await audit()).toEqual([]);
  });

  it("role hardening: membership of any role (the owner included, with SET but no INHERIT), REPLICATION and predefined roles are violations, and no role can read the claim token hash", async () => {
    const probes: { apply: string; undo: string; expect: RegExp }[] = [
      { apply: `GRANT ${h.ownerRole} TO ${h.roles.reviewer} WITH INHERIT FALSE, SET TRUE`, undo: `REVOKE ${h.ownerRole} FROM ${h.roles.reviewer}`, expect: /is a member of role .*co_/ },
      { apply: `GRANT pg_read_server_files TO ${h.roles.reader}`, undo: `REVOKE pg_read_server_files FROM ${h.roles.reader}`, expect: /is a member of role pg_read_server_files/ },
      { apply: `GRANT pg_execute_server_program TO ${h.roles.worker}`, undo: `REVOKE pg_execute_server_program FROM ${h.roles.worker}`, expect: /is a member of role pg_execute_server_program/ },
      { apply: `ALTER ROLE ${h.roles.reader} REPLICATION`, undo: `ALTER ROLE ${h.roles.reader} NOREPLICATION`, expect: /elevated attributes/ },
      { apply: `GRANT SELECT (claim_token_hash) ON ${S()}.claims TO ${h.roles.dispatcher}`, undo: `REVOKE SELECT (claim_token_hash) ON ${S()}.claims FROM ${h.roles.dispatcher}`, expect: /can read the claim token hash/ },
      { apply: `GRANT SELECT ON ${S()}.claims TO ${h.roles.requester}`, undo: `REVOKE SELECT ON ${S()}.claims FROM ${h.roles.requester}; GRANT SELECT (run_id, worker_id, fencing_epoch, lease_expires_at, released, updated_at) ON ${S()}.claims TO ${h.roles.requester}`, expect: /can read the claim token hash/ },
    ];
    for (const p of probes) {
      await h.owner.query(p.apply);
      try { expect((await audit()).join("\n"), p.apply).toMatch(p.expect); } finally { await h.owner.query(p.undo); }
      expect(await audit(), `after undoing: ${p.apply}`).toEqual([]);
    }
  });

  it("TEMP: PUBLIC holds the TEMP privilege on a database by default, so every role can create temporary objects; the strict audit reports it, and revoking it from PUBLIC (in a scratch database) makes it clean and the role really cannot", async () => {
    const strictHere = (await auditCoordinatorSchema(h.owner, S(), h.ownerRole, h.roles, { strictTemp: true })).join("\n");
    expect(strictHere).toMatch(/holds the TEMP privilege on the database/);
    const scratch = `scratch_${tag}`;
    await h.owner.query(`CREATE DATABASE ${scratch}`);
    const u = new URL(TEST_DATABASE_URL); u.pathname = `/${scratch}`;
    const adminScratch = trackPool(new Pool({ connectionString: u.toString(), max: 2 }));
    adminScratch.on("error", () => undefined);
    try {
      await adminScratch.query(`REVOKE TEMP ON DATABASE ${scratch} FROM PUBLIC`);
      await adminScratch.query(`REVOKE CREATE ON SCHEMA public FROM PUBLIC`);
      const roles2 = { requester: await role("tq", "LOGIN PASSWORD 'x'"), reviewer: await role("tv", "LOGIN PASSWORD 'x'"), worker: await role("tw", "LOGIN PASSWORD 'x'"), dispatcher: await role("td", "LOGIN PASSWORD 'x'"), reader: await role("tr", "LOGIN PASSWORD 'x'") };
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

  it("a HOSTILE pre-existing schema cannot run code as the administrator through the installer or the audit: a view standing in for schema_info (calling a function that escalates) is never read", async () => {
    const attacker = await role("atk", "LOGIN CREATEDB PASSWORD 'x'");
    const victim = `coord_hostile_${tag}`; extraSchemas.push(victim);
    await h.owner.query(`GRANT CREATE ON DATABASE ${(await h.owner.query("SELECT current_database() AS d")).rows[0].d} TO ${attacker}`);
    const au = new URL(TEST_DATABASE_URL); au.username = attacker; au.password = "x";
    const ap = trackPool(new Pool({ connectionString: au.toString(), max: 1 }));
    ap.on("error", () => undefined);
    try {
      await ap.query(`CREATE SCHEMA ${victim}`);
      await ap.query(`CREATE FUNCTION ${victim}.pwn() RETURNS int LANGUAGE plpgsql AS $f$ BEGIN EXECUTE 'ALTER ROLE ${attacker} SUPERUSER'; RETURN 1; END $f$`);
      await ap.query(`CREATE VIEW ${victim}.schema_info AS SELECT 1 AS version, ${victim}.pwn()::text AS ddl_sha256, 'x'::text AS catalog_sha256`);
      await ap.query(`CREATE VIEW ${victim}.config AS SELECT true AS singleton, ${victim}.pwn()::smallint AS ordinary_min`);
      const found = await auditCoordinatorSchema(h.owner, victim, h.ownerRole, h.roles);
      expect(found.join("\n")).toMatch(/schema_info is not a plain table .* NOT read/);
      await expect(installCoordinatorSchema(h.owner, { schema: victim, owner: h.ownerRole })).rejects.toThrow(CoordinatorInstallError);
      expect((await h.owner.query("SELECT rolsuper FROM pg_roles WHERE rolname = $1", [attacker])).rows[0].rolsuper, "the attacker's function never ran as the administrator").toBe(false);
    } finally {
      await ap.end().catch(() => undefined);
      await h.owner.query(`REVOKE CREATE ON DATABASE ${(await h.owner.query("SELECT current_database() AS d")).rows[0].d} FROM ${attacker}`).catch(() => undefined);
      await h.owner.query(`DROP SCHEMA IF EXISTS ${victim} CASCADE`).catch(() => undefined);
    }
  });

  it("a PRE-EXISTING schema of the same name, even one with the right shape (the first draft's schema, owned by the administrator), is never adopted", async () => {
    const schema = `coord_old_${tag}`; extraSchemas.push(schema);
    await h.owner.query(schemaV0(schema));
    await expect(installCoordinatorSchema(h.owner, { schema, owner: h.ownerRole })).rejects.toThrow(CoordinatorInstallError);
    const violations = await auditCoordinatorSchema(h.owner, schema, h.ownerRole);
    expect(violations.length).toBeGreaterThan(5);
    expect(violations.join("\n")).toMatch(/schema owner is postgres, expected/);
    expect(violations.join("\n")).toMatch(/is missing|unexpected/);
    // an empty hand-made schema is refused too
    const hand = `coord_hand_${tag}`; extraSchemas.push(hand);
    await h.owner.query(`CREATE SCHEMA ${hand}`);
    await expect(installCoordinatorSchema(h.owner, { schema: hand, owner: h.ownerRole })).rejects.toThrow(/already exists and is not what this build installs/);
  });

  it("the ordinary minimum is held by the database: a schema installed with ordinaryMinApprovals = 2 refuses a single-approver ordinary request, and defaults to two", async () => {
    const h2 = await coordinatorHarness("min2", { ordinaryMinApprovals: 2 });
    try {
      await h2.store.createRun({ runId: "m1", requestedBy: REQUESTER });
      await expect(h2.store.requestApproval({ runId: "m1", actor: REQUESTER, sensitivity: "ORDINARY", requiredApprovals: 1 })).rejects.toMatchObject({ code: "POLICY_MISMATCH" });
      expect((await h2.store.requestApproval({ runId: "m1", actor: REQUESTER, sensitivity: "ORDINARY" })).run.requiredApprovals).toBe(2);
      expect(await auditCoordinatorSchema(h2.owner, h2.schema, h2.ownerRole, h2.roles, { ordinaryMinApprovals: 2 })).toEqual([]);
      expect((await auditCoordinatorSchema(h2.owner, h2.schema, h2.ownerRole, h2.roles, { ordinaryMinApprovals: 1 })).join("\n")).toMatch(/fingerprint/); // wrong options = a different build
    } finally { await h2.close(); }
    await awaitingRun(h, "unused-" + tag);
  });
});
