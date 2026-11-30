# OIDC and KMS — comparison for the durable coordinator (no provider selected)

Status: **comparison only**. Decision D-3 of the owner: *provider-independent OIDC and KMS interfaces; compare concrete solutions before selecting one.* Nothing here is
implemented, no provider is chosen, and nothing in `src/coordinator` depends on any of them (reviewer identities are `HOST_ASSERTED` until a later PR).
**Verification status — read this first.** An independent review found that an earlier wording of this paragraph ("facts were checked against public documentation") overstated what had been done. The honest statement is:
* Only **two** facts were looked up in public documentation, on 2026-11-29: (a) symmetric AES-GCM keys are available in Azure Key Vault **Managed HSM**, not in the standard Key Vault ([Microsoft docs](https://learn.microsoft.com/en-us/azure/key-vault/managed-hsm/about-keys-details)); (b) HashiCorp moved Vault to the Business Source License in 2023 and OpenBao is a Linux-Foundation fork of the last MPL-2.0 line ([HashiCorp](https://www.hashicorp.com/en/blog/hashicorp-adopts-business-source-license), [The New Stack](https://thenewstack.io/meet-openbao-an-open-source-fork-of-hashicorp-vault/)). The AAD parameter of the Managed HSM encrypt API was **not** found.
* **Every other statement below** about a vendor's features, limits, licences or prices comes from the author's general knowledge and was **not verified** against current documentation, whether or not it carries a ⚠. In particular nothing about Zitadel, Cognito, Okta/Auth0, Entra ID, Google, Keycloak, Ory, AWS KMS, Google Cloud KMS or Vault's Transit options was checked.
* Nothing here is a recommendation and no provider is selected. Do not base a decision on this document without re-checking the relevant vendor pages, quotas and price lists and recording the date.

## 1. What the coordinator needs from each side

### 1.1 Reviewer authentication (OIDC)
A human approval is only worth what proves who gave it, and that they meant *this* approval *now*. Requirements, from the study (docs/v1/DURABLE_COORDINATOR_STUDY.md §3.2):

| # | Requirement | OIDC feature that provides it |
|---|---|---|
| A1 | The approver is a known person of the organization | authorization code flow + PKCE, ID token signed by the IdP, `iss`/`sub`/`aud` validated |
| A2 | Fresh authentication for each sensitive approval | `prompt=login` / `max_age=0` and the `auth_time` claim checked by the coordinator |
| A3 | Strong factor for sensitive operations (two distinct approvers) | `acr_values` / `acr` and `amr` claims (e.g. MFA); the IdP must be able to *enforce* a step-up, not only report it |
| A4 | The authentication is bound to one approval, not replayable | `nonce` = hash(run id, decision id, request digest); `jti`/token-id replay cache; short `exp` |
| A5 | Authorisation (is this person allowed to approve this class of operation?) | a group/role claim mapped by the *coordinator's* policy; never trust a free-form claim without a mapping |
| A6 | Offboarding takes effect quickly | short token lifetimes, no long refresh tokens for approvers, IdP session revocation; the coordinator re-validates at decision time |
| A7 | The IdP outage must not turn into a silent approval | fail closed: no verification → the decision is not recorded as authenticated |
| A8 | Audit | the verified assertion (`iss`, `sub`, `auth_time`, `acr`, token id) is stored with the decision; raw tokens are not |

What the coordinator itself must always do, whatever the IdP: verify the signature against the IdP's JWKS (with key rotation and a pinned issuer), check `aud`,
`exp`, `nbf`, `nonce`, reject `alg: none` and algorithm confusion, keep a replay cache, and store only the verified claims. This is code we own; the IdP does not do it for us.

### 1.2 Snapshot protection (KMS)
Protected snapshots (study §3.5) need *authenticated encryption with associated data* where the AAD binds the ciphertext to its context (run id, snapshot version, schema version),
so that a valid ciphertext cannot be replayed into another run. Requirements:

| # | Requirement |
|---|---|
| K1 | Envelope encryption: a data key per snapshot (or per run), wrapped by a key that never leaves the KMS |
| K2 | AAD / encryption context supported and **enforced on decrypt** (a different context must fail) |
| K3 | Key rotation without re-encrypting history (key id / version stored with the ciphertext) |
| K4 | Separation: the worker may *decrypt snapshots of runs it holds a claim on* and nothing else; the KMS policy cannot be widened by the application's database role |
| K5 | Auditable use (who decrypted what, when), outside the database |
| K6 | Regional availability and an explicit behaviour when the KMS is unreachable: fail closed |
| K7 | Exportable ciphertext format, no lock-in of the *data* (only of the key custody) |

## 2. OIDC candidates

| Candidate | Model / licence | Fit for A1–A8 | Notes |
|---|---|---|---|
| **Keycloak** | self-hosted, open source (Apache-2.0) | A1–A6 all available (step-up authentication, `acr`/`amr`, `max_age`, groups/roles) | you operate it (HA, upgrades, DB); strongest control and no per-user fee; a team must own it |
| **Ory (Hydra + Kratos)** | self-hosted or managed, open source core | OIDC certified server (Hydra); authentication UX is yours (Kratos or your own) | flexible and API-first; more assembly than Keycloak |
| **Zitadel** | self-hosted or managed, open source core ⚠ licence terms of recent versions | OIDC, MFA, multi-tenant | younger project; check step-up (`acr`) behaviour ⚠ |
| **Authentik / Dex** | self-hosted | Authentik: full IdP; Dex: federation proxy only (no MFA of its own) | Dex cannot satisfy A2/A3 alone |
| **Microsoft Entra ID** | managed, enterprise suite | Conditional Access can enforce MFA / fresh sign-in; `acr`-style authentication context ⚠ exact claim names | natural if the organization is already on Microsoft 365 |
| **Google Cloud Identity / Workspace** | managed | OIDC with Google Sign-In; step-up and `max_age` support ⚠ | natural if on Google Workspace; less control over `acr` |
| **Okta / Auth0** | managed commercial | `acr_values` step-up, MFA policies, `max_age`, groups | mature; per-user/MAU pricing ⚠ |
| **AWS Cognito** | managed | OIDC, MFA; custom claim/step-up needs extra work ⚠ | the weakest fit for A2/A3 in our reading ⚠ verify |

Selection criteria, in the order we would apply them: (1) can the IdP *enforce* A2+A3 for a given client (not just report an `amr`)? (2) is the organization already
on one of them (the approvers' accounts exist, offboarding is already wired)? (3) can the coordinator run with only the public discovery + JWKS endpoints
(no secret shared with the IdP)? (4) operating cost: a managed IdP or a team that runs Keycloak. **No candidate is required by the design**: the interface the code will
depend on is `verify(assertion, expected) → VerifiedReviewer`, with a `HOST_ASSERTED` implementation (today) and any OIDC implementation behind it.

## 3. KMS candidates

| Candidate | Model | AAD / context (K2) | Rotation (K3) | Notes |
|---|---|---|---|---|
| **AWS KMS** | managed; customer-managed keys | `EncryptionContext` — authenticated, enforced on decrypt, logged in CloudTrail | automatic annual rotation for symmetric keys; key id embedded in the ciphertext | direct `Encrypt` is for small payloads (4 KB ⚠ verify) → use `GenerateDataKey` (envelope) for snapshots |
| **Google Cloud KMS** | managed | `additionalAuthenticatedData` on encrypt/decrypt | key versions, scheduled rotation | direct encrypt payload limit ⚠ verify (tens of KB) → envelope |
| **Azure Key Vault Managed HSM** | managed HSM | AES-GCM available on Managed HSM symmetric keys ([docs](https://learn.microsoft.com/en-us/azure/key-vault/managed-hsm/about-keys-details)); ⚠ check the encrypt API's AAD parameter | key versions | **standard Key Vault has no symmetric keys** (RSA/EC only): wrapping a data key with RSA is possible but is a different construction; Managed HSM costs more ⚠ |
| **HashiCorp Vault — Transit** | self-hosted or managed (HCP) | `context` / associated data support ⚠ verify per algorithm | key versions with `min_decryption_version` | Vault's licence changed to BSL 1.1 in 2023 ([source](https://www.hashicorp.com/en/blog/hashicorp-adopts-business-source-license)); a legal review is needed if self-hosting |
| **OpenBao — Transit** | self-hosted, open source fork of Vault from the last MPL-2.0 line ([source](https://thenewstack.io/meet-openbao-an-open-source-fork-of-hashicorp-vault/)) | API-compatible with Vault's Transit for most uses ⚠ verify | as Vault | you operate it (seal/unseal, HA, backups) |
| **In-process key (age / libsodium)** | no KMS | AAD supported by the primitive | manual | **not acceptable for production**: the key sits next to the data. Allowed only in tests |

Selection criteria: (1) K2 enforced on decrypt — non-negotiable; (2) the cloud the coordinator already runs in (latency and IAM integration); (3) separation K4 expressible in the
KMS's own policy language; (4) the operational burden (managed vs self-hosted); (5) cost per operation at the expected snapshot rate ⚠ (measure the rate first: one snapshot per
run decision, not per event).

## 4. What the interfaces will look like (a later PR; not implemented here)

```ts
// OIDC: the coordinator never sees a provider SDK, only this.
interface ReviewerAuthenticator {
  verify(assertion: string, expected: { nonce: string; audience: string; maxAgeSeconds: number; acr?: string }): Promise<VerifiedReviewer>;
}
// KMS: authenticated encryption with the context bound; the ciphertext carries its key id.
interface SnapshotSealer {
  seal(plaintext: Uint8Array, aad: { runId: string; version: number; schema: number }): Promise<SealedSnapshot>;
  open(sealed: SealedSnapshot, aad: { runId: string; version: number; schema: number }): Promise<Uint8Array>; // a different aad MUST fail
}
```
The database already has the seam for the first one: `decisions.identity_assurance` is a column pinned by a CHECK to `'HOST_ASSERTED'`; the PR that introduces authentication
changes that constraint on purpose, and the tests that pin it (`schemaGuards.test.ts`, mutant "an authenticated-looking assurance level is accepted") will have to change with it.

## 5. Decision procedure proposed

1. The owner names the organization's existing identity and cloud platforms (this decides most of the table).
2. Spike (one afternoon each, no production code): enforce `max_age=0` + MFA on a test client; `seal`/`open` with a wrong AAD must fail.
3. Verify EVERY vendor statement in this document (not only the ⚠ ones) against current documentation and the price list, and record the date and the source of each.
4. Write the selection with its reasons in a short ADR; the interfaces above stay unchanged.
