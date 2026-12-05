/**
 * Installer and audit of the dispatcher schema: the reference is DERIVED BY THE BUILD (a throwaway schema in a rolled-back savepoint) and compared with the live catalog; roles are always required;
 * nothing of an audited schema is executed before it matches. Each tamper below must be reported, and undone it must audit clean again. Static checks of the function bodies and of the module boundary.
 */
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { DispatcherInstallError, auditDispatcherSchema, grantDispatcherRoles, installDispatcherSchema, referenceFingerprint, type DispatcherRoles } from "../../src/dispatcher/index.js";
import { ENFORCEMENT_POINT, TEST_DATABASE_URL, databaseAvailable, dispatcherHarness, type DispatcherHarness } from "./harness.js";

vi.setConfig({ testTimeout: 120_000 });
const available = await databaseAvailable();
const d = describe.skipIf(!available);

d("installer and audit", () => {
  let h: DispatcherHarness;
  const opts = { enforcementPointId: ENFORCEMENT_POINT };
  beforeAll(async () => { h = await dispatcherHarness("install"); });
  afterAll(async () => { await h?.close(); });
  const audit = async (): Promise<string> => (await auditDispatcherSchema(h.owner, h.schema, h.ownerRole, h.roles, opts)).join("\n");
  const asAdmin = async (sql: string): Promise<void> => { await h.owner.query(sql); };
  const asOwner = async (sql: string): Promise<void> => { const c = await h.owner.connect(); try { await c.query("BEGIN"); await c.query(`SET LOCAL ROLE ${h.ownerRole}`); await c.query(sql); await c.query("COMMIT"); } catch (e) { await c.query("ROLLBACK").catch(() => undefined); throw e; } finally { c.release(); } };

  it("a clean install audits clean; installing again is a no-op that re-audits; the schema is owned by the dedicated NOLOGIN owner and PUBLIC holds nothing", async () => {
    expect(await audit()).toBe("");
    expect(await installDispatcherSchema(h.owner, { schema: h.schema, owner: h.ownerRole, roles: h.roles, ...opts })).toEqual({ created: false });
    const own = (await h.owner.query(`SELECT r.rolcanlogin, r.rolsuper, (SELECT pg_get_userbyid(nspowner) FROM pg_namespace WHERE nspname = $2) o FROM pg_roles r WHERE r.rolname = $1`, [h.ownerRole, h.schema])).rows[0];
    expect(own).toMatchObject({ rolcanlogin: false, rolsuper: false, o: h.ownerRole });
  });

  it("ROLES ARE ALWAYS REQUIRED: an audit, a fingerprint, or the re-install of an existing schema without them is refused (an audit that skips the privileges would say 'clean' for a schema PUBLIC can write)", async () => {
    await expect(auditDispatcherSchema(h.owner, h.schema, h.ownerRole, undefined as never, opts)).rejects.toThrow(/needs the four application roles/);
    await expect(referenceFingerprint(h.owner, h.ownerRole, undefined as never, opts)).rejects.toThrow(/needs the four application roles/);
    await expect(installDispatcherSchema(h.owner, { schema: h.schema, owner: h.ownerRole, ...opts })).rejects.toThrow(/pass `roles`/);
    await asAdmin(`GRANT INSERT, UPDATE ON ALL TABLES IN SCHEMA ${h.schema} TO PUBLIC; GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA ${h.schema} TO PUBLIC`);
    try {
      expect(await audit()).toMatch(/unexpected or different in the live catalog/);
      await expect(installDispatcherSchema(h.owner, { schema: h.schema, owner: h.ownerRole, roles: h.roles, ...opts })).rejects.toThrow(DispatcherInstallError);
    } finally { await asAdmin(`REVOKE ALL ON ALL TABLES IN SCHEMA ${h.schema} FROM PUBLIC; REVOKE ALL ON ALL FUNCTIONS IN SCHEMA ${h.schema} FROM PUBLIC`); }
    expect(await audit()).toBe("");
  });

  it("each application role carries the server-side defaults (lock_timeout 5 s, statement_timeout 15 s, idle_in_transaction_session_timeout 30 s): a literal expectation, not a comparison with the build's own reference", async () => {
    for (const role of Object.values(h.roles)) {
      const cfg = (await h.owner.query(`SELECT unnest(s.setconfig) c FROM pg_db_role_setting s JOIN pg_roles r ON r.oid = s.setrole WHERE r.rolname = $1`, [role])).rows.map((r) => r.c as string).sort();
      expect(cfg, role).toEqual(["idle_in_transaction_session_timeout=30s", "lock_timeout=5s", "statement_timeout=15s"]);
    }
  });

  it("the configuration row is audited (enforcement point and journal window) and the four roles must be distinct, plain and unprivileged", async () => {
    expect((await auditDispatcherSchema(h.owner, h.schema, h.ownerRole, h.roles, { enforcementPointId: "another-ep" })).join("\n")).toMatch(/config is/);
    expect((await auditDispatcherSchema(h.owner, h.schema, h.ownerRole, h.roles, { ...opts, journalWindowMs: 120_000 })).join("\n")).toMatch(/unexpected|differs|config is|missing/);
    await expect(grantDispatcherRoles(h.owner, h.schema, h.ownerRole, { ...h.roles, operator: h.roles.worker })).rejects.toThrow(/distinct/);
    await expect(grantDispatcherRoles(h.owner, h.schema, h.ownerRole, { ...h.roles, reader: h.ownerRole })).rejects.toThrow(/distinct/);
    await expect(installDispatcherSchema(h.owner, { schema: "public", owner: h.ownerRole, ...opts })).rejects.toThrow(/invalid schema name/);
    await expect(installDispatcherSchema(h.owner, { schema: "pg_catalog", owner: h.ownerRole, ...opts })).rejects.toThrow(/invalid schema name/);
    await expect(installDispatcherSchema(h.owner, { schema: "x", owner: h.ownerRole, enforcementPointId: "bad id" })).rejects.toThrow(/enforcement point/);
    await expect(installDispatcherSchema(h.owner, { schema: "x", owner: h.ownerRole, ...opts, journalWindowMs: 10 })).rejects.toThrow(/journalWindowMs/);
  });

  const TAMPERS: { name: string; apply: (s: string) => string; undo: (s: string) => string; as?: "owner"; expect: RegExp }[] = [
    { name: "an API function loses SECURITY DEFINER", apply: (s) => `ALTER FUNCTION ${s}.register_action(text, text, text) SECURITY INVOKER`, undo: (s) => `ALTER FUNCTION ${s}.register_action(text, text, text) SECURITY DEFINER`, expect: /function/ },
    { name: "an API function loses its pinned search_path", apply: (s) => `ALTER FUNCTION ${s}.register_action(text, text, text) RESET search_path`, undo: (s) => `ALTER FUNCTION ${s}.register_action(text, text, text) SET search_path = ''`, expect: /config|function/ },
    { name: "PUBLIC may execute an API function", apply: (s) => `GRANT EXECUTE ON FUNCTION ${s}.advance(text, text, bigint, text, text, text, jsonb, timestamptz, bigint) TO PUBLIC`, undo: (s) => `REVOKE EXECUTE ON FUNCTION ${s}.advance(text, text, bigint, text, text, text, jsonb, timestamptz, bigint) FROM PUBLIC`, expect: /function-acl|advance/ },
    { name: "the guard trigger of deliveries is disabled", apply: (s) => `ALTER TABLE ${s}.deliveries DISABLE TRIGGER deliveries_guard`, undo: (s) => `ALTER TABLE ${s}.deliveries ENABLE TRIGGER deliveries_guard`, expect: /enabled=D|trigger/ },
    { name: "the append-only trigger of steps is dropped", as: "owner", apply: (s) => `DROP TRIGGER steps_append_only ON ${s}.steps`, undo: (s) => `CREATE TRIGGER steps_append_only BEFORE UPDATE OR DELETE ON ${s}.steps FOR EACH ROW EXECUTE FUNCTION ${s}.forbid_mutation()`, expect: /trigger/ },
    { name: "the unique index of one interaction per step is dropped", as: "owner", apply: (s) => `DROP INDEX ${s}.steps_one_per_interaction`, undo: (s) => `CREATE UNIQUE INDEX steps_one_per_interaction ON ${s}.steps (event_id, generation, kind, attempt, phase) WHERE phase IN ('INTENT', 'RESULT')`, expect: /index/ },
    { name: "the unique constraint on action ids is dropped", as: "owner", apply: (s) => `ALTER TABLE ${s}.deliveries DROP CONSTRAINT deliveries_action_id_key`, undo: (s) => `ALTER TABLE ${s}.deliveries ADD CONSTRAINT deliveries_action_id_key UNIQUE (action_id)`, expect: /constraint|index/ },
    { name: "a role may INSERT into the journal", apply: (s) => `GRANT INSERT ON ${s}.steps TO ${"__WORKER__"}`, undo: (s) => `REVOKE INSERT ON ${s}.steps FROM ${"__WORKER__"}`, expect: /steps|acl/ },
    { name: "a role may read the claim token hash", apply: (s) => `GRANT SELECT (claim_token_hash) ON ${s}.deliveries TO ${"__READER__"}`, undo: (s) => `REVOKE SELECT (claim_token_hash) ON ${s}.deliveries FROM ${"__READER__"}`, expect: /claim_token_hash|column/ },
    { name: "the reader may call an API function", apply: (s) => `GRANT EXECUTE ON FUNCTION ${s}.register_action(text, text, text) TO ${"__READER__"}`, undo: (s) => `REVOKE EXECUTE ON FUNCTION ${s}.register_action(text, text, text) FROM ${"__READER__"}`, expect: /register_action|function-acl/ },
    { name: "a role may CREATE in the schema", apply: (s) => `GRANT CREATE ON SCHEMA ${s} TO ${"__WORKER__"}`, undo: (s) => `REVOKE CREATE ON SCHEMA ${s} FROM ${"__WORKER__"}`, expect: /schema/ },
    { name: "a table appears", as: "owner", apply: (s) => `CREATE TABLE ${s}.planted (a int)`, undo: (s) => `DROP TABLE ${s}.planted`, expect: /planted/ },
    { name: "a view appears", as: "owner", apply: (s) => `CREATE VIEW ${s}.planted_view AS SELECT 1 AS a`, undo: (s) => `DROP VIEW ${s}.planted_view`, expect: /planted_view|kind=v/ },
    { name: "a policy (row-level security) appears", as: "owner", apply: (s) => `ALTER TABLE ${s}.steps ENABLE ROW LEVEL SECURITY; CREATE POLICY p ON ${s}.steps USING (true)`, undo: (s) => `DROP POLICY p ON ${s}.steps; ALTER TABLE ${s}.steps DISABLE ROW LEVEL SECURITY`, expect: /policy|rls/ },
    { name: "a rule appears", as: "owner", apply: (s) => `CREATE RULE r AS ON INSERT TO ${s}.generations DO INSTEAD NOTHING`, undo: (s) => `DROP RULE r ON ${s}.generations`, expect: /rule/ },
    { name: "a column default changes", as: "owner", apply: (s) => `ALTER TABLE ${s}.deliveries ALTER COLUMN claim_released SET DEFAULT false`, undo: (s) => `ALTER TABLE ${s}.deliveries ALTER COLUMN claim_released SET DEFAULT true`, expect: /claim_released/ },
    { name: "a table becomes UNLOGGED", as: "owner", apply: (s) => `ALTER TABLE ${s}.reconciliation_log SET UNLOGGED`, undo: (s) => `ALTER TABLE ${s}.reconciliation_log SET LOGGED`, expect: /persistence=u/ },
    { name: "a sequence is reconfigured", as: "owner", apply: (s) => `ALTER SEQUENCE ${s}.reconciliation_log_seq_seq INCREMENT BY -1 MINVALUE 1 MAXVALUE 100 RESTART WITH 100`, undo: (s) => `ALTER SEQUENCE ${s}.reconciliation_log_seq_seq INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 RESTART WITH 1`, expect: /sequence/ },
    { name: "a collation is planted in the schema", as: "owner", apply: (s) => `CREATE COLLATION ${s}.planted (provider = libc, locale = 'C')`, undo: (s) => `DROP COLLATION ${s}.planted`, expect: /collation/ },
    { name: "an index is invalid (a failed CREATE INDEX CONCURRENTLY)", apply: (s) => `UPDATE pg_index SET indisvalid = false WHERE indexrelid = '${s}.steps_one_per_interaction'::regclass`, undo: (s) => `UPDATE pg_index SET indisvalid = true WHERE indexrelid = '${s}.steps_one_per_interaction'::regclass`, expect: /valid=false/ },
    { name: "a role setting is changed (synchronous_commit off)", apply: () => `ALTER ROLE ${"__WORKER__"} SET synchronous_commit = off`, undo: () => `ALTER ROLE ${"__WORKER__"} RESET synchronous_commit`, expect: /role-setting|synchronous_commit/ },
    { name: "a role is made a member of the owner (the key to the schema)", apply: () => `GRANT ${"__OWNER__"} TO ${"__WORKER__"}`, undo: () => `REVOKE ${"__OWNER__"} FROM ${"__WORKER__"}`, expect: /member|membership/ },
    { name: "a role becomes a superuser", apply: () => `ALTER ROLE ${"__OPERATOR__"} SUPERUSER`, undo: () => `ALTER ROLE ${"__OPERATOR__"} NOSUPERUSER`, expect: /elevated/ },
    { name: "the owner may CREATE in the database", apply: () => `GRANT CREATE ON DATABASE ${new URL(TEST_DATABASE_URL).pathname.slice(1)} TO ${"__OWNER__"}`, undo: () => `REVOKE CREATE ON DATABASE ${new URL(TEST_DATABASE_URL).pathname.slice(1)} FROM ${"__OWNER__"}`, expect: /owner role can CREATE/ },
    { name: "the owner has default privileges (inherited by every object it creates)", apply: () => `ALTER DEFAULT PRIVILEGES FOR ROLE ${"__OWNER__"} GRANT EXECUTE ON FUNCTIONS TO ${"__READER__"}`, undo: () => `ALTER DEFAULT PRIVILEGES FOR ROLE ${"__OWNER__"} REVOKE EXECUTE ON FUNCTIONS FROM ${"__READER__"}`, expect: /default privileges/ },
  ];
  it("tamper reported, then clean once restored: a function body is changed (the saved definition is replayed to undo it)", async () => {
    expect(await audit()).toBe("");
    const saved = (await h.owner.query(`SELECT pg_get_functiondef('${h.schema}.token_hash(text)'::regprocedure) def`)).rows[0].def as string;
    await asOwner(`CREATE OR REPLACE FUNCTION ${h.schema}.token_hash(p_token text) RETURNS text LANGUAGE sql IMMUTABLE SET search_path = '' AS $$ SELECT 'x' $$`);
    try { expect(await audit()).toMatch(/function/); } finally { await asOwner(saved); }
    expect(await audit()).toBe("");
  });

  it("tamper reported, then clean once restored: the CHECK constraint that recomputes the action id is dropped (found by its definition, restored from the saved one)", async () => {
    expect(await audit()).toBe("");
    const c = (await h.owner.query(`SELECT conname, pg_get_constraintdef(oid) def FROM pg_constraint WHERE conrelid = '${h.schema}.deliveries'::regclass AND contype = 'c' AND pg_get_constraintdef(oid) LIKE '%derive_action_id%'`)).rows[0] as { conname: string; def: string };
    expect(c).toBeDefined();
    await asOwner(`ALTER TABLE ${h.schema}.deliveries DROP CONSTRAINT ${c.conname}`);
    try { expect(await audit()).toMatch(/constraint/); } finally { await asOwner(`ALTER TABLE ${h.schema}.deliveries ADD CONSTRAINT ${c.conname} ${c.def}`); }
    expect(await audit()).toBe("");
  });

  for (const t of TAMPERS) {
    it(`tamper reported, then clean once undone: ${t.name}`, async () => {
      const sub = (sql: string): string => sql.replaceAll("__WORKER__", h.roles.worker).replaceAll("__READER__", h.roles.reader).replaceAll("__OPERATOR__", h.roles.operator).replaceAll("__OWNER__", h.ownerRole);
      expect(await audit(), "clean before").toBe("");
      const run = t.as === "owner" ? asOwner : asAdmin;
      await run(sub(t.apply(h.schema)));
      try { expect(await audit(), t.name).toMatch(t.expect); }
      finally { await run(sub(t.undo(h.schema))); }
      expect(await audit(), "clean after").toBe("");
    });
  }

  it("a HOSTILE pre-existing schema never runs its own code during the audit or the install: a view and a function planted as schema_info/config, and a policy calling attacker code", async () => {
    const tag = randomBytes(3).toString("hex");
    const victim = `disp_hostile_${tag}`, attacker = `dispatk_${tag}`;
    await h.owner.query(`CREATE ROLE ${attacker} LOGIN CREATEDB PASSWORD 'x'`);
    await h.owner.query(`GRANT CREATE ON DATABASE ${new URL(TEST_DATABASE_URL).pathname.slice(1)} TO ${attacker}`);
    const au = new URL(TEST_DATABASE_URL); au.username = attacker; au.password = "x";
    const ap = new Pool({ connectionString: au.toString(), max: 1 }); ap.on("error", () => undefined);
    try {
      await ap.query(`CREATE SCHEMA ${victim}`);
      await ap.query(`CREATE FUNCTION ${victim}.pwn() RETURNS int LANGUAGE plpgsql AS $f$ BEGIN RAISE EXCEPTION 'TRAP_EXECUTED'; END $f$`);
      await ap.query(`CREATE VIEW ${victim}.schema_info AS SELECT ${victim}.pwn() AS version`);
      await ap.query(`CREATE VIEW ${victim}.config AS SELECT true AS singleton, 'x'::text AS enforcement_point_id, ${victim}.pwn() AS journal_window_ms`);
      await ap.query(`CREATE TABLE ${victim}.t (a int)`); await ap.query(`ALTER TABLE ${victim}.t ENABLE ROW LEVEL SECURITY`); await ap.query(`CREATE POLICY p ON ${victim}.t USING (${victim}.pwn() > 0)`);
      const found = (await auditDispatcherSchema(h.owner, victim, h.ownerRole, h.roles, opts).catch((e: Error) => [`ERROR ${e.message}`])).join("\n");
      expect(found.length).toBeGreaterThan(0);
      expect(found, "the audit READ the planted view (and so evaluated attacker code) before the catalog matched").not.toMatch(/could not be read by this connection/);
      await expect(installDispatcherSchema(h.owner, { schema: victim, owner: h.ownerRole, roles: h.roles, ...opts })).rejects.toThrow();
    } finally {
      await ap.end().catch(() => undefined);
      await h.owner.query(`DROP SCHEMA IF EXISTS ${victim} CASCADE`).catch(() => undefined);
      await h.owner.query(`REVOKE CREATE ON DATABASE ${new URL(TEST_DATABASE_URL).pathname.slice(1)} FROM ${attacker}`).catch(() => undefined);
      await h.owner.query(`DROP ROLE IF EXISTS ${attacker}`).catch(() => undefined);
    }
  });

  it("a pinned fingerprint (computed for this build and options) is compared INSTEAD of deriving a reference: a tamper is reported, and the clean schema matches", async () => {
    const pinned = await referenceFingerprint(h.owner, h.ownerRole, h.roles, opts);
    expect(await auditDispatcherSchema(h.owner, h.schema, h.ownerRole, h.roles, { ...opts, expectedFingerprint: pinned })).toEqual([]);
    await asAdmin(`GRANT SELECT ON ${h.schema}.steps TO PUBLIC`);
    try { expect((await auditDispatcherSchema(h.owner, h.schema, h.ownerRole, h.roles, { ...opts, expectedFingerprint: pinned })).join("\n")).toMatch(/differs from the pinned reference/); }
    finally { await asAdmin(`REVOKE ALL ON ${h.schema}.steps FROM PUBLIC`); }
  });

  it("STATIC: no function body names a built-in type without the pg_catalog qualification (declarations, casts, CAST(), SQL functions), and no type NAME is passed as a bare string to a catalog lookup (pg_input_is_valid(x, 'jsonb') resolves through the session's pg_temp: found by the hostile tests)", async () => {
    const types = "text|record|int2|int4|int8|bool|jsonb|json|timestamptz|timestamp|date|interval|bytea|numeric|uuid|varchar|bigint|integer|boolean|smallint|oid|name|regclass|regtype|float8";
    const scan = (src: string): string[] => {
      const code = src.replace(/--[^\n]*/g, "").replace(/'(?:[^']|'')*'/g, "''").toLowerCase();
      return [
        ...[...code.matchAll(new RegExp(`^\\s*[a-z_][a-z0-9_]*\\s+(?:constant\\s+)?(?:${types})\\s*(?:\\[\\s*\\])?\\s*(?:not\\s+null\\s*)?(?:default\\b|:=|;)`, "gm"))].map((m) => m[0].trim()),
        ...[...code.matchAll(new RegExp(`::\\s*(?:${types})\\b`, "g"))].map((m) => m[0]),
        ...[...code.matchAll(new RegExp(`cast\\s*\\([^)]*\\bas\\s+(?:${types})\\b`, "g"))].map((m) => m[0]),
      ];
    };
    for (const naive of ["x text[];", "x TEXT;", "x CONSTANT text := 1;", "y := z:: text;", "y := CAST(z AS text);"]) expect(scan(naive), `the scanner must see: ${naive}`).not.toEqual([]);
    for (const fine of ["x pg_catalog.text;", "y := z::pg_catalog.text;", "r s.deliveries%ROWTYPE;"]) expect(scan(fine), `the scanner must accept: ${fine}`).toEqual([]);
    const rows = (await h.owner.query(`SELECT p.proname, p.prosrc FROM pg_proc p WHERE p.pronamespace = $1::regnamespace AND p.prolang IN (SELECT oid FROM pg_language WHERE lanname IN ('plpgsql', 'sql'))`, [h.schema])).rows as { proname: string; prosrc: string }[];
    expect(rows.length).toBeGreaterThan(20);
    for (const { proname, prosrc } of rows) {
      expect(scan(prosrc), `function ${proname}`).toEqual([]);
      expect(prosrc.match(new RegExp(`(pg_input_is_valid|pg_input_error_info|to_regtype|to_regclass)\\s*\\([^)]*,\\s*'(?!pg_catalog\\.)(${types})'`, "gi")) ?? [], `function ${proname}: a bare type name as a string`).toEqual([]);
    }
  });
});

d("module boundary", () => {
  const walk = (dir: string): string[] => readdirSync(dir).flatMap((f) => { const p = join(dir, f); return statSync(p).isDirectory() ? walk(p) : [p]; });
  it("nothing outside src/dispatcher imports the dispatcher; the dispatcher imports only node built-ins, pg and its own files (no coordinator internals, no Authority internals, no network API)", () => {
    for (const f of walk("src").filter((x) => !x.startsWith(join("src", "dispatcher")) && x.endsWith(".ts"))) expect(readFileSync(f, "utf8"), f).not.toMatch(/dispatcher\//);
    for (const f of walk(join("src", "dispatcher")).filter((x) => x.endsWith(".ts"))) {
      const src = readFileSync(f, "utf8");
      for (const m of src.matchAll(/from\s+"([^"]+)"/g)) expect(m[1], `${f} imports ${m[1]}`).toMatch(/^(node:[a-z/]+|pg|\.\/[A-Za-z]+\.js)$/);
      expect(src, f).not.toMatch(/\b(fetch|XMLHttpRequest|WebSocket|http\.request|https\.request|net\.connect)\b/);
    }
  });
});

export type { DispatcherRoles };
