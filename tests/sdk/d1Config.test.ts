/** D1 configuration: AUTHORITY_AUTHORIZE_SNAPSHOT is validated strictly, and the prototype adds nothing to the public types. No database needed. */
import { afterEach, describe, expect, it } from "vitest";
import { createAuthority, createEventBuilders, memoryBackend, postgresBackend } from "../../src/sdk/index.js";
import { AuthorityConfigError } from "../../src/sdk/types.js";
import { authorizeSnapshotMode, singleSnapshotOf } from "../../src/sdk/internal.js";

const saved = process.env.AUTHORITY_AUTHORIZE_SNAPSHOT;
afterEach(() => { if (saved === undefined) delete process.env.AUTHORITY_AUTHORIZE_SNAPSHOT; else process.env.AUTHORITY_AUTHORIZE_SNAPSHOT = saved; });
const clock = { now: () => "2026-06-01T09:00:00.000Z" };
const make = () => createAuthority({ backend: memoryBackend(), clock, enforcementPointId: "ep" });

describe("AUTHORITY_AUTHORIZE_SNAPSHOT", () => {
  it("accepts exactly: unset, empty, sequential, single", () => {
    const env = (v: string | undefined) => (v === undefined ? {} : { AUTHORITY_AUTHORIZE_SNAPSHOT: v });
    expect(authorizeSnapshotMode(env(undefined))).toBe("sequential");
    expect(authorizeSnapshotMode(env(""))).toBe("sequential");
    expect(authorizeSnapshotMode(env("sequential"))).toBe("sequential");
    expect(authorizeSnapshotMode(env("single"))).toBe("single");
  });
  for (const bad of ["Single", "SINGLE", " single", "single ", "singel", "true", "1", "on", "snapshot", "none"]) {
    it(`rejects ${JSON.stringify(bad)} at createAuthority, with a configuration error that names the variable`, () => {
      process.env.AUTHORITY_AUTHORIZE_SNAPSHOT = bad;
      expect(() => make()).toThrow(AuthorityConfigError);
      expect(() => make()).toThrow(/AUTHORITY_AUTHORIZE_SNAPSHOT/);
    });
  }
  it("a value that becomes invalid after the authority was created is thrown by authorize() to the caller (not UNAVAILABLE, not ignored)", async () => {
    delete process.env.AUTHORITY_AUTHORIZE_SNAPSHOT;
    const a = make();
    process.env.AUTHORITY_AUTHORIZE_SNAPSHOT = "singel";
    await expect(a.authorize({ actionId: "x", agentId: "agent", delegationId: "d", capability: { resource: "r", action: "x" } })).rejects.toBeInstanceOf(AuthorityConfigError);
  });
  it("`single` with the in-memory backend is accepted and runs the sequential protocol (there is no lock to take)", async () => {
    process.env.AUTHORITY_AUTHORIZE_SNAPSHOT = "single";
    const a = make();
    const ev = createEventBuilders({ clock });
    await a.record([ev.delegation({ delegationId: "d", grantor: "alice", grantee: "agent", capabilities: [{ resource: "r", action: "x" }], canDelegate: false, expiresAt: null, thresholds: { automaticMax: { value: 5, currency: "EUR" }, approvalMax: { value: 9, currency: "EUR" } } })]);
    expect(((await a.authorize({ actionId: "m1", agentId: "agent", delegationId: "d", capability: { resource: "r", action: "x" }, amount: { value: 1, currency: "EUR" } })) as any).status).toBe("AUTHORIZED");
  });
});

describe("the prototype is not visible in the parts a backend builds", () => {
  it("the parts of both backends have exactly store, issuance and redemption (no enumerable member, no symbol)", () => {
    const fakePool = { connect: async () => { throw new Error("not used"); }, query: async () => { throw new Error("not used"); }, on: () => undefined } as any;
    for (const backend of [memoryBackend(), postgresBackend(fakePool)]) {
      const parts = backend.build({ authorityTime: () => clock.now() } as any);
      expect(Object.getOwnPropertyNames(parts).sort()).toEqual(["issuance", "redemption", "store"]);
      expect(Object.getOwnPropertySymbols(parts)).toEqual([]);
    }
    expect(singleSnapshotOf(memoryBackend().build({ authorityTime: () => clock.now() } as any))).toBeUndefined();
    expect(singleSnapshotOf(postgresBackend(fakePool).build({ authorityTime: () => clock.now() } as any))).toBeDefined(); // attached, but only the SDK internals can see it
  });
});
