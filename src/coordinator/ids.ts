import { ACTOR_PATTERN, NAME_PATTERN } from "./ddl.js";

/**
 * Identifier hygiene. The database VALIDATES strictly and never normalizes: an id that is not canonical is refused, never silently rewritten, so two spellings can never be two
 * people (or one person counted twice). A host that receives free-form identities canonicalizes them deliberately with these helpers, then passes the result.
 *   - actor ids (reviewers, requesters): ASCII only (anything else is refused, never folded), lowercased, then /^[a-z0-9][a-z0-9._@:+-]{0,127}$/ (no whitespace, no control characters);
 *   - names (run, decision, worker ids): /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/ (case-sensitive; no ':' so that colon-separated event ids are injective).
 */
export function canonicalActorId(raw: string): string {
  if (typeof raw !== "string") throw new TypeError("an actor id must be a string");
  // ASCII only, BEFORE any case folding: Unicode folding maps look-alikes onto ASCII (the Kelvin sign U+212A lowercases to "k"), which would make two spellings one person.
  if (/[^\x00-\x7f]/.test(raw)) throw new TypeError("not a valid actor id: non-ASCII characters are refused, not folded");
  const canonical = raw.toLowerCase();
  if (!ACTOR_PATTERN.test(canonical)) throw new TypeError("not a valid actor id (ASCII letters, digits and . _ @ : + - only, 1 to 128 characters, no whitespace)");
  return canonical;
}
export function isCanonicalActorId(value: unknown): value is string {
  return typeof value === "string" && ACTOR_PATTERN.test(value);
}
export function isValidName(value: unknown): value is string {
  return typeof value === "string" && NAME_PATTERN.test(value);
}
