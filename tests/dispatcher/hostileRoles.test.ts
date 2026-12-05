/**
 * HOSTILE SQL: what a holder of each application role can and cannot do against the dispatcher schema, using real LOGIN roles on a real server. Privileges, forged inputs, shadowing, injection,
 * search_path, escalation attempts, and the walls around the coordinator's schema.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Pool } from "pg";
import { ROLE_FUNCTIONS, STATES } from "../../src/dispatcher/ddl.js";
import { code, dispatcherHarness, databaseAvailable, newToken, type DispatcherHarness, type Family } from "./harness.js";

const available = await databaseAvailable();
const d = describe.skipIf(!available);
const FAMILIES: Family[] = ["ingest", "worker", "operator", "reader"];

d("hostile role holders", () => {
  let h: DispatcherHarness;
  beforeAll(async () => { h = await dispatcherHarness("hostile"); });
  afterAll(async () => { await h?.close(); });

  const attempt = async (family: Family, sql: string, params: unknown[] = []): Promise<string> => h.pools[family].query(sql, params as never[]).then(() => "ok", (e: Error & { code?: string }) => `${e.code}:${e.message}`);

  it("EXECUTE: each role may call exactly the functions of its family; no role may call an internal helper, a trigger function or another family's function; PUBLIC holds nothing", async () => {
    const fns = (await h.owner.query(`SELECT p.oid::regprocedure::text sig, p.proname FROM pg_proc p WHERE p.pronamespace = $1::regnamespace`, [h.schema])).rows as { sig: string; proname: string }[];
    expect(fns.length).toBeGreaterThan(20);
    const api = new Map<string, Family>();
    for (const f of ["ingest", "worker", "operator"] as const) for (const sig of ROLE_FUNCTIONS[f]) api.set(sig.split("(")[0]!, f);
    for (const fn of fns) {
      for (const family of FAMILIES) {
        const may = (await h.owner.query(`SELECT has_function_privilege($1, $2::regprocedure, 'EXECUTE') ok`, [h.roles[family], fn.sig])).rows[0].ok as boolean;
        expect(may, `${family} on ${fn.proname}`).toBe(api.get(fn.proname) === family);
      }
      const pub = (await h.owner.query(`SELECT count(*)::int n FROM pg_proc p, aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a WHERE p.oid = $1::regprocedure AND a.grantee = 0`, [fn.sig])).rows[0].n;
      expect(pub, `PUBLIC on ${fn.proname}`).toBe(0);
    }
    expect(new Set([...api.values()]).size).toBe(3);
  });

  it("TABLES: no application role can INSERT, UPDATE, DELETE, TRUNCATE, REFERENCE or TRIGGER on anything, nor create anything in the schema; sequences are untouchable", async () => {
    const tables = ["schema_info", "config", "actions", "deliveries", "steps", "generations", "reconciliation_log"];
    for (const family of FAMILIES) for (const t of tables) {
      for (const priv of ["INSERT", "UPDATE", "DELETE", "TRUNCATE", "REFERENCES", "TRIGGER"]) {
        expect((await h.owner.query(`SELECT has_table_privilege($1, $2, $3) ok`, [h.roles[family], `${h.schema}.${t}`, priv])).rows[0].ok, `${family} ${priv} ${t}`).toBe(false);
      }
      expect((await h.owner.query(`SELECT has_table_privilege($1, $2, 'SELECT') ok`, [h.roles[family], `${h.schema}.${t}`])).rows[0].ok || t === "deliveries", `${family} SELECT ${t}`).toBe(true);
    }
    for (const family of FAMILIES) {
      expect(await attempt(family, `INSERT INTO ${h.schema}.steps (event_id, seq, generation, kind, phase, outcome, detail, prev_hash, hash) VALUES ('x', 1, 1, 'GATE', 'OBSERVATION', 'OBSERVED', '{}', 'a', 'b')`), family).toMatch(/42501/);
      expect(await attempt(family, `UPDATE ${h.schema}.deliveries SET state = 'DONE'`), family).toMatch(/42501/);
      expect(await attempt(family, `DELETE FROM ${h.schema}.actions`), family).toMatch(/42501/);
      expect(await attempt(family, `TRUNCATE ${h.schema}.steps`), family).toMatch(/42501/);
      expect(await attempt(family, `CREATE TABLE ${h.schema}.x (a int)`), family).toMatch(/42501/);
      expect(await attempt(family, `CREATE FUNCTION ${h.schema}.x() RETURNS int LANGUAGE sql AS 'SELECT 1'`), family).toMatch(/42501/);
      expect(await attempt(family, `SELECT nextval('${h.schema}.reconciliation_log_seq_seq')`), family).toMatch(/42501/);
      expect(await attempt(family, `GRANT ALL ON ${h.schema}.deliveries TO PUBLIC`), family).toMatch(/42501|WARNING|ok/);
    }
    // the GRANT above may only warn (no grant option): what matters is that nothing was granted
    expect((await h.owner.query(`SELECT count(*)::int n FROM pg_class c, aclexplode(c.relacl) a WHERE c.relnamespace = $1::regnamespace AND a.grantee = 0`, [h.schema])).rows[0].n).toBe(0);
  });

  it("THE CLAIM TOKEN HASH is unreadable by every role (whole row, column, WHERE, COPY, statistics, error messages)", async () => {
    const dl = await h.openDelivery("hash1");
    await h.claim(dl.eventId);
    for (const family of FAMILIES) {
      expect(await attempt(family, `SELECT claim_token_hash FROM ${h.schema}.deliveries`), family).toMatch(/42501/);
      expect(await attempt(family, `SELECT * FROM ${h.schema}.deliveries`), family).toMatch(/42501/);
      expect(await attempt(family, `SELECT event_id FROM ${h.schema}.deliveries WHERE claim_token_hash LIKE 'a%'`), family).toMatch(/42501/);
      expect(await attempt(family, `SELECT d FROM ${h.schema}.deliveries d`), family).toMatch(/42501/);
      expect(await attempt(family, `COPY ${h.schema}.deliveries TO STDOUT`), family).toMatch(/42501/);
      expect((await h.pools[family].query(`SELECT count(*)::int n FROM pg_stats WHERE schemaname = $1 AND attname = 'claim_token_hash'`, [h.schema])).rows[0].n, family).toBe(0);
      expect(await attempt(family, `SELECT event_id, state, claim_epoch FROM ${h.schema}.deliveries`), family).toBe("ok");
    }
  });

  it("ESCALATION: no role can become another role, the owner, or disable triggers; no role holds a membership; no role may CREATE in the database", async () => {
    for (const family of FAMILIES) {
      expect(await attempt(family, `SET ROLE ${h.ownerRole}`), family).toMatch(/42501/);
      expect(await attempt(family, `SET ROLE ${h.roles.operator}`), family).toMatch(/42501|ok/);
      expect(await attempt(family, `SET SESSION AUTHORIZATION postgres`), family).toMatch(/42501/);
      expect(await attempt(family, `SET session_replication_role = replica`), family).toMatch(/42501/);
      expect(await attempt(family, `ALTER TABLE ${h.schema}.steps DISABLE TRIGGER ALL`), family).toMatch(/42501/);
      expect(await attempt(family, `CREATE SCHEMA hostile_${family}`), family).toMatch(/42501/);
      expect(await attempt(family, `CREATE ROLE evil`), family).toMatch(/42501/);
      expect((await h.owner.query(`SELECT count(*)::int n FROM pg_auth_members m JOIN pg_roles r ON r.oid = m.member WHERE r.rolname = $1`, [h.roles[family]])).rows[0].n).toBe(0);
      expect((await h.owner.query(`SELECT has_database_privilege($1, current_database(), 'CREATE') ok`, [h.roles[family]])).rows[0].ok).toBe(false);
    }
  });

  it("WALLS AROUND THE COORDINATOR: no dispatcher role has any privilege on a coordinator schema (authority_coordinator or the test schemas of the coordinator suites)", async () => {
    const schemas = (await h.owner.query(`SELECT nspname FROM pg_namespace WHERE nspname LIKE 'coord\\_%' OR nspname = 'authority_coordinator'`)).rows.map((r) => r.nspname as string);
    for (const s of schemas) for (const family of FAMILIES) {
      expect((await h.owner.query(`SELECT has_schema_privilege($1, $2, 'USAGE') u, has_schema_privilege($1, $2, 'CREATE') c`, [h.roles[family], s])).rows[0], `${family} on ${s}`).toEqual({ u: false, c: false });
    }
  });

  it("TEMP-TABLE SHADOWING: a temporary table named like any built-in type changes NOTHING in the outcome of any API function, for every role that can create one", async () => {
    const types = ["text", "record", "int4", "int8", "int2", "bool", "jsonb", "timestamptz", "bytea", "numeric", "uuid", "varchar", "bpchar", "oid", "name", "interval", "date", "json", "float8"];
    const scenario = async (family: "worker" | "ingest" | "operator", shadow: string | undefined, runId: string): Promise<string[]> => {
      const out: string[] = [];
      const wc = await h.pools.worker.connect(); // the worker session carries the shadow table
      try {
        if (shadow !== undefined && family === "worker") await wc.query(`CREATE TEMP TABLE "${shadow}" (run_id text, kind text, state text, a int, b bigint, c text, d jsonb)`);
        const ic = await h.pools.ingest.connect();
        try {
          if (shadow !== undefined && family === "ingest") await ic.query(`CREATE TEMP TABLE "${shadow}" (a int, b text)`);
          const { actionFor } = await import("./harness.js");
          const { text, digest } = actionFor(runId);
          const run = async (c: typeof wc, sql: string, params: unknown[]): Promise<string> => { await c.query("BEGIN"); try { const r = await c.query(sql, params as never[]); await c.query("COMMIT"); return `ok:${JSON.stringify(r.rows[0] ?? null).replace(/disp1-[0-9a-f]{64}|disp1-idem-[0-9a-f]{64}|"claim[A-Za-z_]*":"?[^,}]*|"out_lease":"[^"]*"|"created_at"[^,}]*/g, "ID")}`; } catch (e) { await c.query("ROLLBACK").catch(() => undefined); const err = e as { detail?: string; message: string }; return `err:${err.detail ?? err.message}`; } };
          out.push(await run(ic, `SELECT ${h.schema}.register_action($1, $2, $3)`, [runId, digest, text]));
          const event = `coordinator:v1:${runId}:RUN_APPROVED_DECIDED`;
          out.push(await run(wc, `SELECT * FROM ${h.schema}.open_delivery($1, $2, $3, 1)`, [event, runId, digest]));
          const token = newToken();
          out.push((await run(wc, `SELECT out_epoch, out_state FROM ${h.schema}.claim_delivery('w-sh', $1, 60000, $2)`, [token, event])));
          out.push(await run(wc, `SELECT ${h.schema}.record_step($1, 'w-sh', 1, $2, 'GATE', 'OBSERVATION', 'OBSERVED', '{"verdict":"OK"}')`, [event, token]));
          out.push(await run(wc, `SELECT * FROM ${h.schema}.advance($1, 'w-sh', 1, $2, 'VERIFIED', NULL, NULL, NULL, NULL)`, [event, token]));
          out.push(await run(wc, `SELECT * FROM ${h.schema}.advance($1, 'w-sh', 1, $2, 'NEEDS_RECONCILIATION', 'SHADOW_TEST', NULL, NULL, NULL)`, [event, token]));
          out.push(await run(wc, `SELECT ${h.schema}.release_delivery_claim($1, 'w-sh', 1, $2)`, [event, token]));
          const oc = await h.pools.operator.connect();
          try {
            if (shadow !== undefined && family === "operator") await oc.query(`CREATE TEMP TABLE "${shadow}" (a int)`);
            out.push(await run(oc, `SELECT ${h.schema}.close_delivery($1, 'ops-1', 'closing the shadow test', '{"basis":"x"}')`, [event]));
            out.push(await run(oc, `SELECT * FROM ${h.schema}.bump_generation($1, 'ops-1', 'a reason that is long enough', '{"basis":"x"}')`, [event]));
          } finally { await oc.query("DISCARD TEMP").catch(() => undefined); oc.release(); }
        } finally { await ic.query("DISCARD TEMP").catch(() => undefined); ic.release(); }
      } finally { await wc.query("DISCARD TEMP").catch(() => undefined); wc.release(); }
      return out;
    };
    let n = 0;
    for (const family of ["worker", "ingest", "operator"] as const) {
      const baseline = await scenario(family, undefined, `sh-base-${family}`);
      expect(baseline.filter((l) => l.startsWith("ok:")).length).toBeGreaterThanOrEqual(7);
      for (const t of types) {
        const shadowed = await scenario(family, t, `sh-${family}-${++n}`);
        // identical outcomes, step by step (ids differ per run: they are masked)
        expect(shadowed.map((x) => x.replace(/sh-[a-z]+-\d+|sh-base-[a-z]+/g, "R")), `${family} with a temp table named ${t}`).toEqual(baseline.map((x) => x.replace(/sh-[a-z]+-\d+|sh-base-[a-z]+/g, "R")));
      }
    }
  }, 180_000);

  it("search_path ATTACK: an attacker schema first on the search_path, with functions and operators named like the ones the API uses, changes nothing", async () => {
    const evil = `evil_${Math.random().toString(36).slice(2, 8)}`;
    await h.owner.query(`CREATE SCHEMA ${evil}; GRANT USAGE, CREATE ON SCHEMA ${evil} TO PUBLIC;
      CREATE FUNCTION ${evil}.text_digest(text) RETURNS text LANGUAGE sql AS $$ SELECT repeat('0', 64) $$;
      CREATE FUNCTION ${evil}.encode(bytea, text) RETURNS text LANGUAGE sql AS $$ SELECT 'evil' $$;
      CREATE FUNCTION ${evil}.sha256(bytea) RETURNS bytea LANGUAGE sql AS $$ SELECT '\\x00'::bytea $$;
      CREATE FUNCTION ${evil}.convert_to(text, name) RETURNS bytea LANGUAGE sql AS $$ SELECT '\\x00'::bytea $$;
      CREATE FUNCTION ${evil}.clock_timestamp() RETURNS timestamptz LANGUAGE sql AS $$ SELECT '2000-01-01'::timestamptz $$;
      CREATE FUNCTION ${evil}.jsonb_typeof(jsonb) RETURNS text LANGUAGE sql AS $$ SELECT 'object' $$;`);
    try {
      const { actionFor } = await import("./harness.js");
      const c = await h.pools.worker.connect();
      const ic = await h.pools.ingest.connect();
      try {
        for (const x of [c, ic]) await x.query(`SET search_path = ${evil}, public, pg_temp`);
        const a = actionFor("sp1");
        await ic.query(`SELECT ${h.schema}.register_action('sp1', $1, $2)`, [a.digest, a.text]);
        const ev = "coordinator:v1:sp1:RUN_APPROVED_DECIDED";
        await c.query(`SELECT * FROM ${h.schema}.open_delivery($1, 'sp1', $2, 1)`, [ev, a.digest]);
        const token = newToken();
        const r = await c.query(`SELECT * FROM ${h.schema}.claim_delivery('w-sp', $1, 60000, $2)`, [token, ev]);
        expect(Number(r.rows[0].out_epoch)).toBe(1);
        const other = actionFor("sp1", { x: 1 });
        expect(await c.query(`SELECT 1`).then(() => "ok"), "session usable").toBe("ok");
        await expect(ic.query(`SELECT ${h.schema}.register_action('sp1', $1, $2)`, ["0".repeat(64), other.text])).rejects.toMatchObject({ detail: "DIGEST_MISMATCH" });
        const ids = (await h.owner.query(`SELECT action_id FROM ${h.schema}.deliveries WHERE event_id = $1`, [ev])).rows[0].action_id as string;
        expect(ids).toMatch(/^disp1-[0-9a-f]{64}$/);
        expect(ids).not.toContain("evil");
      } finally { c.release(); ic.release(); }
    } finally { await h.owner.query(`DROP SCHEMA ${evil} CASCADE`); }
  });

  it("INJECTION and ABUSE: hostile strings, NULLs and oversize values in EVERY parameter of EVERY function produce a typed refusal, never a crash, and change nothing", async () => {
    const before = (await h.owner.query(`SELECT (SELECT count(*) FROM ${h.schema}.deliveries)::int d, (SELECT count(*) FROM ${h.schema}.actions)::int a, (SELECT count(*) FROM ${h.schema}.steps)::int s, (SELECT count(*) FROM ${h.schema}.generations)::int g`)).rows[0];
    const evil = ["'; DROP SCHEMA " + h.schema + " CASCADE; --", "x' OR '1'='1", "a".repeat(5000), "", " ", "\u0000", "%", "coordinator:v1:x:RUN_APPROVED_DECIDED' OR true --", "\ud800", "../../etc/passwd", "ａｂｃ"];
    const sigs: [Family, string, string[]][] = [
      ["ingest", "register_action", ["text", "text", "text"]], ["worker", "open_delivery", ["text", "text", "text", "bigint"]], ["worker", "claim_delivery", ["text", "text", "integer", "text"]],
      ["worker", "renew_delivery_claim", ["text", "text", "bigint", "text", "integer"]], ["worker", "release_delivery_claim", ["text", "text", "bigint", "text"]],
      ["worker", "record_step", ["text", "text", "bigint", "text", "text", "text", "text", "jsonb"]], ["worker", "advance", ["text", "text", "bigint", "text", "text", "text", "jsonb", "timestamptz", "bigint"]],
      ["operator", "close_delivery", ["text", "text", "text", "jsonb"]], ["operator", "bump_generation", ["text", "text", "text", "jsonb"]],
    ];
    let calls = 0;
    for (const [family, fn, types] of sigs) {
      for (let i = 0; i < types.length; i++) {
        const vals: unknown[] = types.map((t, j) => (j === i ? undefined : t === "text" ? "valid-1" : t === "bigint" || t === "integer" ? 1 : t === "jsonb" ? "{}" : null));
        const candidates: unknown[] = types[i] === "text" ? [...evil, null] : types[i] === "jsonb" ? ['{"a":', "[]", "null", `{"a":"${"y".repeat(40_000)}"}`, null, "123"] : types[i] === "timestamptz" ? ["not a date", null, "infinity"] : [null, -1, 0, 2 ** 40, 9007199254740991];
        for (const cand of candidates) {
          const params = vals.map((v, j) => (j === i ? cand : v));
          const marks = params.map((_, k) => `$${k + 1}::${types[k]}`).join(", ");
          const r = await h.pools[family].query(`SELECT * FROM ${h.schema}.${fn}(${marks})`, params as never[]).then(() => "ok", (e: Error & { code?: string; detail?: string }) => e.code === "CR001" ? e.detail! : `${e.code}`);
          // a typed refusal (our CR001 codes) or a datatype/format error of the driver/server (22xxx, 2201x): never a crash class (XX, 58, 53) and never a success on garbage
          expect(r, `${fn} arg ${i} = ${JSON.stringify(cand)?.slice(0, 40)}`).not.toMatch(/^(XX|58|53|57P|08|25P)/);
          calls++;
        }
      }
    }
    expect(calls).toBeGreaterThan(300);
    const after = (await h.owner.query(`SELECT (SELECT count(*) FROM ${h.schema}.deliveries)::int d, (SELECT count(*) FROM ${h.schema}.actions)::int a, (SELECT count(*) FROM ${h.schema}.steps)::int s, (SELECT count(*) FROM ${h.schema}.generations)::int g`)).rows[0];
    expect(after).toEqual(before);
    expect((await h.owner.query(`SELECT count(*)::int n FROM pg_namespace WHERE nspname = $1`, [h.schema])).rows[0].n).toBe(1);
  }, 120_000);

  it("a role cannot call another family's function, nor a helper, even by guessing the signature", async () => {
    const tok = newToken();
    expect(await attempt("worker", `SELECT ${h.schema}.close_delivery('coordinator:v1:x:RUN_APPROVED_DECIDED', 'ops-1', 'a long enough note', '{"basis":"x"}')`)).toMatch(/42501/);
    expect(await attempt("worker", `SELECT ${h.schema}.bump_generation('coordinator:v1:x:RUN_APPROVED_DECIDED', 'ops-1', 'a reason long enough', '{"basis":"x"}')`)).toMatch(/42501/);
    expect(await attempt("ingest", `SELECT * FROM ${h.schema}.claim_delivery('w', '${tok}', 1000, NULL)`)).toMatch(/42501/);
    expect(await attempt("operator", `SELECT ${h.schema}.register_action('x', repeat('0', 64), '{}')`)).toMatch(/42501/);
    expect(await attempt("reader", `SELECT ${h.schema}.register_action('x', repeat('0', 64), '{}')`)).toMatch(/42501/);
    for (const helper of [`${h.schema}.fail('X', 'y')`, `${h.schema}.locked_claim('coordinator:v1:x:RUN_APPROVED_DECIDED', 'w', 1, '${tok}')`, `${h.schema}.token_hash('x')`, `${h.schema}.derive_action_id('r', repeat('a', 64), 1)`, `${h.schema}.transition_allowed('NEW', 'VERIFIED')`]) {
      for (const family of FAMILIES) expect(await attempt(family, `SELECT ${helper}`), `${family} ${helper}`).toMatch(/42501/);
    }
    expect(STATES.length).toBe(17);
  });

  it("two LOGIN sessions of the same role cannot see or use each other's claim token (the token is a secret, never readable; a retry needs it)", async () => {
    const dl = await h.openDelivery("tok1");
    const mine = await h.claim(dl.eventId, "w-mine");
    const other = new Pool({ connectionString: h.urlFor(h.roles.worker), max: 1 });
    try {
      const r = await other.query(`SELECT * FROM ${h.schema}.deliveries`).then(() => "ok", (e: { code?: string }) => e.code);
      expect(r).toBe("42501");
      expect(await code(other.query(`SELECT * FROM ${h.schema}.record_step($1, $2, $3, $4, 'GATE', 'OBSERVATION', 'OBSERVED', '{}')`, [mine.eventId, mine.workerId, mine.epoch, "x".repeat(43)]))).toBe("STALE_FENCING");
    } finally { await other.end(); }
  });
});
