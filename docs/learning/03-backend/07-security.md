# 07 — Security

**Read this when:** you are writing something that touches untrusted input, or
reviewing a change and want to know which of the defences in this codebase
already exist so you do not rebuild one.

This file is applied security for **this** repository. Every mitigation quoted
here was read out of the source. Where a protection does **not** exist, it says
so.

---

## Threat modelling, briefly

Threat modelling sounds like ceremony. It is three questions.

### 1. What are we defending?

| Asset | Where it lives | Loss if compromised |
|---|---|---|
| BYOK provider keys (users' OpenAI/Anthropic/etc. keys) | `provider_keys.ciphertext`, AES-256-GCM | Direct financial loss to that user, plus access to their other services |
| LayerFlow gateway keys (`lf_live_…`) | `api_keys.key_hash`, HMAC-SHA256 | Someone spends the owner's money through the gateway |
| Session cookies | the user's browser | Account takeover |
| `BETTER_AUTH_SECRET` | environment | Forge sessions for any user |
| `PROVIDER_KEYS_KEK` | environment | Decrypt every BYOK key in the database |
| Customer data (prompts, memories, jobs) | Postgres | Privacy breach across tenants |
| The KEK + the database | together | BYOK vault falls |

### 2. From whom?

| Attacker | Capability | What they want |
|---|---|---|
| Anonymous internet | can reach public routes | signup abuse, credential stuffing, LLM bill |
| Authenticated user | one workspace | other tenants' data, more spend than their plan |
| Malicious tenant | a full account + API key | escape the sandbox, run up the owner's bill |
| Prompt-injected agent | indirect — writes agent input | escalate permissions, reach internal network |
| Buggy client | a legitimate key in a loop | runaway spend |
| Someone with a DB dump | offline | every secret above |

### 3. What is each defence worth against which?

Not all controls are equal. A rate limit does nothing against an offline
attacker with a database dump; encryption does nothing against a live API
misconfiguration. The table in this file maps controls to threats because that
mapping is what tells you whether you have a real gap.

---

## Input validation — the first line

### Every boundary is validated

The rule in this codebase: **anything that crosses the network is parsed by a
Zod schema before it reaches a service.** Not "most things". Every route.

```ts
// apps/api/src/routes/jobs/jobs.ts
jobsRouter.post("/", async (c) => {
  const body = createJobRequestSchema.parse(await c.req.json().catch(() => ({})));
  const job = await jobService.createJob(c.get("workspaceId"), c.get("userId"), body);
  const response: JobResponse = { job };
  return c.json(response, 201);
});
```

`.catch(() => ({}))` on the JSON parse is deliberate — a malformed body should
produce a *validation* error listing which field is wrong, not a 500 from
`JSON.parse`. And because `handleError` maps `ZodError` to `400`, the client
gets a useful message for free:

```ts
if (err instanceof ZodError) {
  const message = err.issues.map((i) => `${i.path.join(".") || "body"}: ${i.message}`).join("; ");
  return c.json(errorBody("validation_error", message), 400);
}
```

### The schemas carry the bounds

```ts
// packages/contracts/src/job.ts
export const createJobRequestSchema = z.object({
  title: z.string().trim().max(200).optional(),
  objective: z.string().trim().max(10_000).optional(),
  origin: z.enum(JOB_ORIGINS).default("chat"),
  /** Micro-dollar ceiling for the whole job. Enforced atomically. */
  budgetMicro: z.number().int().positive().max(10_000_000_000).optional(),
});
```

| Bound | Defends against |
|---|---|
| `.max(200)` on `title` | Unbounded string growth in a column read on every timeline poll |
| `.int()` on `budgetMicro` | A float sneaks in and the ledger arithmetic stops balancing |
| `.max(10_000_000_000)` | `$10,000` budget — a free cap that would let one request reserve a year of spend |
| `.enum(JOB_ORIGINS)` | Any string becomes a valid `origin` |
| `.default("chat")` | A missing required-ish field; the default is applied server-side, so the client cannot omit its way to an unexpected value |

### Body size limits, at the edge

```ts
// apps/api/src/app.ts
/** JSON bodies are capped small; file-content uploads get the contract max. */
const JSON_BODY_LIMIT_BYTES = 1 * 1024 * 1024;

const jsonBodyLimit = bodyLimit({
  maxSize: JSON_BODY_LIMIT_BYTES,
  onError: () => {
    throw new AppError(413, "payload_too_large", "Request body exceeds 1 MB");
  },
});

const fileBodyLimit = bodyLimit({
  maxSize: MAX_FILE_SIZE_BYTES + 64 * 1024, // contract max + envelope slack
  onError: () => {
    throw new AppError(413, "payload_too_large", "File exceeds the 25 MB upload limit");
  },
});

// ...
app.use("/api/*", (c, next) =>
  c.req.path.startsWith("/api/files/") ? fileBodyLimit(c, next) : jsonBodyLimit(c, next),
);
app.use("/v1/*", jsonBodyLimit);
```

1 MB for JSON, 25 MB for files. Applied **before** the body is read into
memory, so a 4 GB upload never allocates 4 GB. And a hard request deadline:

```ts
// Hard request deadline. SSE routes return their Response immediately and
// stream afterwards, so this only bounds time-to-first-byte for them.
app.use("/api/*", timeout(120_000));
app.use("/v1/*", timeout(120_000));
```

### Defence in depth: validated at the service too

Some services re-parse even though the route already did:

```ts
// apps/api/src/services/jobs/jobs.ts
export async function createJob(workspaceId: string, userId: string | undefined, input: CreateJobRequest) {
  const parsed = createJobRequestSchema.parse(input);
```

This looks redundant and is not. Services are callable from the worker, from
tests, and from the MCP server — not only from routes. Re-parsing means the
service is safe regardless of caller. It costs microseconds and removes a whole
class of "someone called it wrong" bug.

---

## SQL injection

### Why parameterised queries make it impossible

The vulnerability:

```sql
-- NEVER
SELECT * FROM jobs WHERE workspace_id = 'ws_1' AND title = '<user input>';
```

If `<user input>` is `ws_1' OR '1'='1`, the string is spliced into the SQL text
and the database parses it as SQL, not as a string. The `WHERE` becomes always
true and the query returns every workspace's jobs.

The fix is to send the SQL and the values **separately**, so the database never
sees user input as code:

```sql
-- what actually goes over the wire
PREPARE q AS SELECT * FROM jobs WHERE workspace_id = $1 AND title = $2;
EXECUTE q('ws_1', 'ws_1'' OR ''1''=''1');
```

The value arrives as a *value*. It cannot change the parse. That is the whole
defence, and it is why "parameterised queries" is a complete answer rather than
a mitigation.

### Drizzle makes this the default

Every query in this codebase goes through Drizzle, and Drizzle **cannot emit an
unparameterised value** — the expression tree is compiled into a statement with
a placeholder plus a bind value.

```ts
// apps/api/src/services/jobs/jobs.ts
const [row] = await db
  .update(jobs)
  .set({ state: toState, /* … */ })
  .where(and(eq(jobs.id, jobId), eq(jobs.workspaceId, workspaceId)))
  .returning();
```

`eq(jobs.id, jobId)` becomes `jobs.id = $1` with `jobId` bound separately. There
is no string concatenation anywhere in this path, and no way to introduce one
without dropping to a lower-level API.

The relational query builder makes the tenant rule and the parameterisation the
**same line of code**:

```ts
where: and(eq(jobs.id, jobId), eq(jobs.workspaceId, workspaceId))
```

You cannot write that filter without it being parameterised. See
[06 — Auth and tenancy](06-auth-and-tenancy.md) for why the second clause is a
security requirement.

### Where raw SQL exists — and how it is still parameterised

Raw SQL is not banned. It appears where Drizzle has no builder, and the
`sql` tagged template keeps the parameterisation:

```ts
// apps/api/src/services/jobs/jobs.ts
export async function reserveJobBudget(jobId: string, estimateMicro: number) {
  const estimate = Math.max(0, Math.floor(estimateMicro));
  const [row] = await db
    .update(jobs)
    .set({ reservedMicro: sql`${jobs.reservedMicro} + ${estimate}` })
    .where(
      and(
        eq(jobs.id, jobId),
        // Unlimited jobs, or jobs with room, pass. The comparison happens
        // inside the statement so the read and the increment cannot interleave.
        sql`(${jobs.budgetMicro} IS NULL OR ${jobs.budgetMicro} >= ${jobs.spentMicro} + ${jobs.reservedMicro} + ${estimate})`,
      ),
    )
    .returning(/* … */);
```

Read that carefully. `${estimate}` is an **interpolation into a tagged template,
not into a string**. Drizzle's `sql` tag splits the literal text from the
interpolated values and emits placeholders for the values. So `estimate` — a
number, but it could be anything — becomes `$3`. It cannot become SQL.

The comment is also the security argument:

> Deliberately a SQL compare-and-set rather than a read-then-write: the
> remaining figure is computed in the UPDATE's WHERE clause, so twenty
> concurrent agents cannot each read "10 left" and all claim it.

That is an integrity property, not injection — but it is the reason this raw
SQL exists at all.

Other `sql` uses, all the same shape:

| Location | Fragment |
|---|---|
| `services/jobs/jobs.ts` | `sql\`${jobs.spentMicro} + ${costMicro}\`` — atomic increment |
| `services/jobs/jobs.ts` | `sql\`greatest(0, ${jobs.reservedMicro} - ${amount})\`` — floor at zero |
| `services/jobs/blackboard.ts` | `sql\`(${jobBlackboard.expiresAt} IS NULL OR ${jobBlackboard.expiresAt} > now())\`` — TTL filter |
| `jobs/processors/agent-maintenance.ts` | `sql\`greatest(1, ${agentMemories.importance} - 1)\`` — decay with a floor |
| `routes/sync/sync.ts` | ``sql`SELECT COALESCE(MAX(sequence), 0)::int AS max FROM sync_operations WHERE workspace_id = ${workspaceId}` `` |

The last one is the most direct-looking — raw `SELECT` with an interpolation —
and it is still parameterised, because `sql` is a tag and not a template
function.

### The honest answer about raw string building

**There is no string-concatenated SQL in this codebase.** Verified two ways:

- `grep -rn "sql\.raw\|\.raw\(" apps/api/src` → **no matches**.
- Every `` sql`…` `` interpolation found by `grep -rn 'sql`[^`]*\${'` is a
  Drizzle tagged-template interpolation (14 matches), all of which bind as
  parameters.

What does **not** exist here is a Postgres `row-level security` policy or a
second validation layer at the database. The tenant rule is entirely the
application's responsibility. See
[06 — Auth and tenancy](06-auth-and-tenancy.md).

### Redis is the same story, via Lua

Redis has no `?` placeholders in `EVAL`, so parameters are passed as `ARGV`:

```ts
// apps/api/src/services/budgets/enforce.ts
const argv = [
  String(estimateMicro),
  hardBlock ? "1" : "0",
  ...specs.map((s) => String(s.limitMicro)),
];
result = (await client.eval(RESERVE_LUA, keys.length, ...keys, ...argv)) as number;
```

```lua
-- apps/api/src/services/budgets/lua.ts
local estimate = tonumber(ARGV[1])
local hardBlock = tonumber(ARGV[2])
local n = #KEYS

for i = 1, n do
  local limit = tonumber(ARGV[2 + i])
  if limit ~= nil and limit >= 0 then
    local spent = tonumber(redis.call('GET', KEYS[i]) or '0') or 0
    if spent + estimate > limit and hardBlock == 1 then
      return 0
    end
  end
end

for i = 1, n do
  redis.call('INCRBY', KEYS[i], estimate)
end
return 1
```

`KEYS` and `ARGV` are separate from the script text, and `tonumber()` coerces
them. Redis Lua is **not sandboxed from the keyspace**, so passing a script
interpolated with user input would be a genuine injection. This passes them as
arguments. Note also that the check-then-increment loop is atomic because the
whole script is — see the next section.

---

## The BYOK vault

### Why encryption at rest

Users paste their own OpenAI, Anthropic and Groq keys. Those are *their* keys
for *other* services. A database leak therefore leaks credentials that have
nothing to do with LayerFlow and cannot be rotated by LayerFlow.

That makes this the highest-consequence secret in the system, and the reason it
gets real cryptography rather than application-level encoding.

### The KEK pattern

**KEK = Key Encryption Key.** The idea: one root secret, the KEK, encrypts the
many secrets. It lives in the environment, never in the database. The database
holds only ciphertext.

```ts
// apps/api/src/services/crypto.ts
import {
  createCipheriv,
  createDecipheriv,
  createHmac,
  randomBytes,
  timingSafeEqual,
} from "node:crypto";
import { getEnv } from "../config/env";

/**
 * Crypto helpers for secrets at rest.
 *
 * - BYOK provider keys: AES-256-GCM, keyed by PROVIDER_KEYS_KEK.
 * - LayerFlow API keys: HMAC-SHA256 hash (we never store the raw key).
 */

const IV_LENGTH = 12; // GCM standard nonce size
const AUTH_TAG_LENGTH = 16;

function kek(kekHex?: string): Buffer {
  return Buffer.from(kekHex ?? getEnv().PROVIDER_KEYS_KEK, "hex");
}

/**
 * Encrypt a secret. Output format (base64): iv || authTag || ciphertext.
 * A fresh random IV per call means encrypting the same value twice yields
 * different ciphertexts. Pass `kekHex` to encrypt under a specific key
 * (used by provider-key vault rotation); defaults to the env KEK.
 */
export function encryptSecret(plaintext: string, kekHex?: string): string {
  const iv = randomBytes(IV_LENGTH);
  const cipher = createCipheriv("aes-256-gcm", kek(kekHex), iv);
  const ciphertext = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
  const authTag = cipher.getAuthTag();
  return Buffer.concat([iv, authTag, ciphertext]).toString("base64");
}

/** Decrypt a value produced by encryptSecret. Throws if tampered or wrong key. */
export function decryptSecret(encoded: string, kekHex?: string): string {
  const raw = Buffer.from(encoded, "base64");
  const iv = raw.subarray(0, IV_LENGTH);
  const authTag = raw.subarray(IV_LENGTH, IV_LENGTH + AUTH_TAG_LENGTH);
  const ciphertext = raw.subarray(IV_LENGTH + AUTH_TAG_LENGTH);
  const decipher = createDecipheriv("aes-256-gcm", kek(kekHex), iv);
  decipher.setAuthTag(authTag);
  return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString("utf8");
}

/** Deterministic HMAC-SHA256 hash of an API key, hex-encoded. Store this, not the key. */
export function hashApiKey(apiKey: string): string {
  return createHmac("sha256", kek()).update(apiKey).digest("hex");
}

/** Constant-time comparison of a presented API key against a stored hash. */
export function verifyApiKey(apiKey: string, storedHash: string): boolean {
  const presented = Buffer.from(hashApiKey(apiKey), "hex");
  const stored = Buffer.from(storedHash, "hex");
  return presented.length === stored.length && timingSafeEqual(presented, stored);
}

/** Generate a new gateway key: full secret + display prefix. Show secret once. */
export function generateApiKey(): { secret: string; prefix: string } {
  const secret = `lf_live_${randomBytes(24).toString("base64url")}`;
  return { secret, prefix: secret.slice(0, 12) };
}
```

### Why AES-256-GCM specifically

| Property | What it gives | Where it is used |
|---|---|---|
| **AEAD** (authenticated encryption) | Confidentiality *and* integrity in one primitive | `createCipheriv("aes-256-gcm", …)` |
| **Fresh random 12-byte IV per call** | Encrypting the same key twice gives different ciphertexts, so an observer cannot tell which rows share a key | `randomBytes(IV_LENGTH)` |
| **Auth tag** | Tampering with the ciphertext makes decryption **throw** rather than return garbage | `cipher.getAuthTag()` / `decipher.setAuthTag()` |
| **IV stored with the ciphertext** | No IV management table; `iv \|\| authTag \|\| ciphertext` is self-describing | `Buffer.concat([iv, authTag, ciphertext])` |

Nonce reuse under GCM is catastrophic — it leaks the keystream and the auth key.
Using `randomBytes(12)` every call makes a collision implausible for the number
of keys a workspace will ever hold, and it removes the "did I increment this
counter correctly" failure mode entirely.

**Integrity is the part people forget.** Without GCM, an attacker with database
write access could flip bits in the ciphertext and change the decrypted key to
one they control. GCM's tag makes that a decryption failure.

### Two different treatments for two kinds of key

| | BYOK provider keys | LayerFlow gateway keys |
|---|---|---|
| Primitive | AES-256-GCM | HMAC-SHA256 |
| Reversible? | Yes — LayerFlow must send the key to the provider | **No** — LayerFlow only needs to *compare* |
| Stored | `provider_keys.ciphertext` | `api_keys.key_hash` |
| Lookup | by `workspaceId` + `provider` | `where: eq(k.keyHash, keyHash)` — must be deterministic |
| Schema comment | `/** BYOK provider keys. Ciphertext is AES-256-GCM; plaintext never persists. */` | `/** HMAC-SHA256 of the full secret — see services/crypto.ts. */` |

The distinction is exact and worth stating: **encryption is for secrets you
must send somewhere; hashing is for secrets you only need to recognise.**
LayerFlow never needs the plaintext of an `lf_live_` key, so it must not have
it.

### Constant-time comparison

```ts
export function verifyApiKey(apiKey: string, storedHash: string): boolean {
  const presented = Buffer.from(hashApiKey(apiKey), "hex");
  const stored = Buffer.from(storedHash, "hex");
  return presented.length === stored.length && timingSafeEqual(presented, stored);
}
```

`===` on strings short-circuits at the first differing byte, leaking timing
information about how much of the hash matched. `timingSafeEqual` compares in
constant time. Here the practical benefit is small (the attacker is going
through HMAC anyway), but the primitive is correct and the intent is documented.

Note the honest detail: `findApiKeyBySecret` does the lookup by **hash equality
in the database**, not by calling `verifyApiKey`. The database does the
comparison. `verifyApiKey` exists as a primitive; the hot path uses an indexed
`eq(k.keyHash, keyHash)` with a unique index on `key_hash`.

### `PROVIDER_KEYS_KEK` must be valid and identical everywhere

```ts
// apps/api/src/config/env.ts
// Crypto: 32-byte key as 64 hex chars, used for BYOK encryption + API key HMAC
PROVIDER_KEYS_KEK: z
  .string()
  .regex(/^[0-9a-fA-F]{64}$/, "must be 64 hex chars (use `openssl rand -hex 32`)"),
```

Validated by regex at boot — 64 hex chars is exactly 32 bytes, the AES-256 key
size. Generate with `openssl rand -hex 32`.

`infra/README.md` marks it with a ⚠️:

> `PROVIDER_KEYS_KEK` | ⚠️ must match — BYOK keys will not decrypt otherwise

**This is the operational trap.** There is one `.env` shared by the web and api
containers in production, but two environments in some deployments, and a
mismatch is total, silent, and unrecoverable: every `decryptSecret` throws, and
every BYOK key is gone. `apps/api/README.md` says to regenerate it if you move.

### Rotation is supported

```ts
// apps/api/src/services/keys/provider-keys.ts
/**
 * Rotate the vault: re-encrypt every non-revoked provider key under a new KEK
 * (plaintext stays in memory only; never touches the DB or logs). Audit one
 * system event for the rotation. The operator swaps PROVIDER_KEYS_KEK to the
 * new value after this returns — until then, rows are under the NEW key, so
 * swap env + re-deploy immediately after.
 */
export async function rotateProviderKeys(newKekHex: string): Promise<{ rotated: number; failed: number }> {
  if (!/^[0-9a-fA-F]{64}$/.test(newKekHex)) {
    throw new AppError(400, "invalid_kek", "newKekHex must be 64 hex chars (use `openssl rand -hex 32`)");
  }
  const rows = await db.query.providerKeys.findMany({
    where: (k, { isNull }) => isNull(k.revokedAt),
  });

  let rotated = 0;
  let failed = 0;
  for (const row of rows) {
    try {
      const plaintext = decryptSecret(row.ciphertext);
      await db.update(providerKeys).set({ ciphertext: encryptSecret(plaintext, newKekHex) })
        .where(eq(providerKeys.id, row.id));
      rotated += 1;
    } catch {
      failed += 1;
    }
  }

  await writeAuditLog({
    actorType: "system",
    action: "provider_keys.vault_rotated",
    detail: { rotated, failed },
  });
  return { rotated, failed };
}
```

Four details:

| Detail | Why |
|---|---|
| Plaintext never leaves memory | Decrypt → re-encrypt → overwrite. No intermediate storage. |
| `failed` is counted, not thrown | One bad row must not abort the rotation of 10 000 good ones. |
| One audit event, `actorType: "system"` | Rotation is not attributable to a user. |
| **"swap env + re-deploy immediately after"** | Between the rotation and the env swap, rows are under the new key and the running process still uses the old one. There is a window, and the comment says so. |

Exposed at `POST /api/admin/security/rotate-provider-keys`, behind both
`requireAuth` and `requireAdminEmail`:

```ts
// apps/api/src/routes/admin/security.ts
adminSecurityRouter.post("/security/rotate-provider-keys", async (c) => {
  const body = await c.req.json().catch(() => ({}));
  if (!body || typeof body.newKekHex !== "string") {
    return c.json({ error: "missing newKekHex" }, 400);
  }
  const result = await rotateProviderKeys(body.newKekHex);
  return c.json(result);
});
```

### Every vault access is audited

```ts
void writeAuditLog({
  workspaceId,
  actorType: "api",
  action: "provider_key.decrypted",
  detail: { provider, keyHint: row.keyHint, keyId: row.id },
});
return decryptSecret(row.ciphertext);
```

**`provider_key.decrypted` is the important one.** The other two
(`created`, `revoked`) are lifecycle events anyone can see from the row state.
A *decrypt* event records that a plaintext key left the vault, when, and which
one — the only way to answer "who read my provider key?".

The audit log never contains the key itself. Only `provider` and `keyHint`,
where the hint is the last 4 characters:

```ts
function hintFromSecret(secret: string): string {
  const trimmed = secret.trim();
  return trimmed.slice(-4);
}
```

Enough for a human to tell two keys apart in the UI. Not enough to use.

---

## SSRF

### The risk

The SEO audit endpoint fetches a URL the user supplies:

```ts
// apps/api/src/routes/business/business.ts
businessRouter.post("/seo/audit", requireAuth, seoLimit, async (c) => {
  const body = auditRequestSchema.parse(await c.req.json());
  const audit = await auditPage(body.url);
  return c.json(audit);
});
```

**Server-Side Request Forgery** is what that becomes without a guard: the server
issues the request, from inside the network, to whatever address the user names.
Against a cloud VM that means reaching `169.254.169.254` — the instance metadata
service — and reading the IAM credentials off it. Against a Docker host it means
`redis://`, the Docker socket, and any other container.

The request is **authenticated** (`requireAuth`), which limits the attacker to
anyone with an account. That is not nothing — signup is open — but it is not a
boundary.

### The defences, all of them

The route does two things, and the service does the rest.

**Route level — shape validation and a rate limit:**

```ts
// routes/business/business.ts
// Crawling is network work on someone else's server. Rate limit harder than a
// normal read, and never enough to look like load testing.
const seoLimit = rateLimit({ requestsPerMinute: 20 });

const urlSchema = z
  .string()
  .trim()
  .min(1)
  .max(2048)
  .refine((v) => /^https?:\/\//i.test(v), {
    message: "Must be an http:// or https:// URL",
  });
```

The regex is a cheap first pass; the real guard is in
`services/agents/ssrf.ts`, which is 280 lines and about six separate attacks.

**1. Protocol allowlist**

```ts
// apps/api/src/services/agents/ssrf.ts
// Only allow HTTP / HTTPS
if (url.protocol !== "http:" && url.protocol !== "https:") {
  return {
    ok: false,
    error: `Protocol "${url.protocol}" is not allowed — only http:// and https://`,
  };
}
```

`file:///etc/passwd`, `gopher://`, `dict://` are all refused. Without this,
`file://` alone is a local-file-read primitive.

**2. Private and reserved IP blocking**

```ts
function isIpInRange(ip: string, base: string, mask: number): boolean {
  const parts = ip.split(".").map(Number);
  if (parts.length !== 4 || parts.some(isNaN)) return false;
  const baseParts = base.split(".").map(Number);
  const ipInt = (parts[0] << 24) + (parts[1] << 16) + (parts[2] << 8) + parts[3];
  const baseInt = (baseParts[0] << 24) + (baseParts[1] << 16) + (baseParts[2] << 8) + baseParts[3];
  const maskBits = ~((1 << (32 - mask)) - 1);
  return (ipInt & maskBits) === (baseInt & maskBits);
}

// 10.0.0.0/8        PRIVATE_RANGES.push({ label: "10.x.x.x",        test: (ip) => isIpInRange(ip, "10.0.0.0", 8) });
// 172.16.0.0/12     PRIVATE_RANGES.push({ label: "172.16-31.x.x",  test: (ip) => isIpInRange(ip, "172.16.0.0", 12) });
// 192.168.0.0/16    PRIVATE_RANGES.push({ label: "192.168.x.x",    test: (ip) => isIpInRange(ip, "192.168.0.0", 16) });
// 127.0.0.0/8       PRIVATE_RANGES.push({ label: "127.x.x.x",      test: (ip) => isIpInRange(ip, "127.0.0.0", 8) });
// 169.254.0.0/16    PRIVATE_RANGES.push({ label: "169.254.x.x",    test: (ip) => isIpInRange(ip, "169.254.0.0", 16) });
// 0.0.0.0/8         PRIVATE_RANGES.push({ label: "0.x.x.x",        test: (ip) => isIpInRange(ip, "0.0.0.0", 8) });
```

CIDR matching by integer arithmetic, not string prefixes — `10.0.0.1` and
`10.255.255.254` are both caught by `isIpInRange(ip, "10.0.0.0", 8)`.

**3. Cloud metadata specifically** — `169.254.0.0/16` is in that list, and the
comment says why:

```ts
( a === 169 && b === 254) || // 169.254.0.0/16 link-local / cloud metadata
```

**4. IPv6, including IPv4-mapped IPv6**

```ts
function isPrivateIPv6(ip: string): boolean {
  // Normalize: strip zone ID, handle ::ffff: prefix (IPv4-mapped)
  const clean = ip.toLowerCase().replace(/%\w+$/, "");
  // IPv4-mapped IPv6: ::ffff:127.0.0.1 → check inner IPv4
  const v4Mapped = clean.match(/^::ffff:(\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3})$/);
  if (v4Mapped) return isPrivateIp(v4Mapped[1]);

  if (clean === "::1" || clean === "0:0:0:0:0:0:0:1") return true;   // loopback
  if (clean === "::" || clean === "0:0:0:0:0:0:0:0") return true;    // unspecified
  if (/^f[cd]/.test(clean)) return true;      // Unique Local fc00::/7
  if (/^fe[89ab]/.test(clean)) return true;   // Link-local fe80::/10

  return false;
}
```

The IPv4-mapped case is a real bypass: `[::ffff:127.0.0.1]` looks like an IPv6
literal, so an IPv4-only range check would miss it entirely.

**5. DNS resolution, and DNS rebinding**

```ts
  // Resolve DNS using lookup (returns both IPv4/IPv6 mapped addresses) and
  // reject if ANY resolved address is private — DNS rebinding defense.
  try {
    const dns = await import("node:dns/promises");
    const lookupResult = await dns.lookup(hostname, { all: true, family: 0 });
    const addresses = lookupResult.map((r) => r.address);
    if (addresses.length === 0) {
      return { ok: false, error: `DNS resolution returned no records for: ${hostname}` };
    }
    const privateAddrs = addresses.filter((addr) => isPrivateIp(addr));
    if (privateAddrs.length > 0) {
      return {
        ok: false,
        error: `Blocked request to private IP range: ${privateAddrs.join(", ")} (resolved from ${hostname})`,
      };
    }
    resolvedIp = addresses[0];
  } catch (err) {
    // ...
  }
```

**This is the defence that most implementations miss.** Validating the *hostname*
is useless — `evil.example.com` resolves to whatever its owner wants. Here the
name is resolved and **every** returned address is checked. `all: true` and the
"ANY resolved address is private" rule mean a hostname that returns one public
and one private address is rejected.

**DNS rebinding** is the version of the attack where a name resolves to a public
IP during your check and to `127.0.0.1` when `fetch()` does its own lookup.
Resolving once and refusing any private answer narrows the window considerably;
closing it completely requires pinning the resolved IP into the connection,
which this code does **not** do. Stated plainly: this is a strong guard, not a
proof.

**6. Redirect validation — every hop**

```ts
// Maximum hops for SSRF redirect validation
const MAX_SSRF_REDIRECTS = 5;

export async function safeFetch(
  urlString: string,
  options: { timeoutMs?: number; maxBytes?: number } = {},
): Promise<{ ok: true; body: string; contentType: string } | { ok: false; error: string }> {
  const validated = await validateUrl(urlString);
  if (!validated.ok) return validated;

  const { timeoutMs = 15_000, maxBytes = 2 * 1024 * 1024 } = options;

  let currentUrl = validated.url;
  for (let hop = 0; hop <= MAX_SSRF_REDIRECTS; hop++) {
    // Validate every hop — a public URL redirecting to an internal IP is SSRF.
    if (hop > 0) {
      const hopValidated = await validateUrl(currentUrl.toString());
      if (!hopValidated.ok) {
        return { ok: false, error: `Redirect rejected: ${hopValidated.error}` };
      }
    }
    // ...
      const response = await fetch(currentUrl, {
        signal: controller.signal,
        redirect: "manual",     // ← we follow manually, so we can validate
        headers: { "User-Agent": "LayerFlow-Agent/1.0" },
      });

      // Manually follow redirects so each hop gets SSRF-validated.
      if (
        (response.status === 301 || response.status === 302 ||
          response.status === 303 || response.status === 307 || response.status === 308) &&
        response.headers.has("location")
      ) {
        const location = response.headers.get("location")!;
        const nextUrl = new URL(location, currentUrl);
        // Drain + close the redirect body so we never leak a socket.
        await response.body?.cancel();
        currentUrl = nextUrl;
        continue;
      }
```

`redirect: "manual"` plus a hand-written loop is the whole point. With
`redirect: "follow"`, `fetch` would chase a `Location: http://169.254.169.254/`
without ever calling `validateUrl` again — a complete bypass behind one HTTP
redirect.

**7. Response size and time limits**

```ts
const { timeoutMs = 15_000, maxBytes = 2 * 1024 * 1024 } = options;
// ...
if (contentLength && Number(contentLength) > maxBytes) {
  await response.body?.cancel();
  return { ok: false, error: `Response too large: ${contentLength} bytes (max ${maxBytes})` };
}
// …
while (true) {
  const { done, value } = await reader.read();
  if (done) break;
  total += value.length;
  if (total > maxBytes) {
    await reader.cancel();
    return { ok: false, error: `Response exceeded ${maxBytes} bytes after reading ${total} bytes` };
  }
  body += decoder.decode(value, { stream: true });
}
```

Both the `content-length` header **and** the actual streamed bytes are counted,
because `content-length` is attacker-controlled and can be absent or a lie. The
15 s timeout bounds how long one audit can tie up a connection.

### A second, independent SSRF surface: the BYOK base URL

A user can supply a custom base URL for an OpenAI-compatible provider. That is
another way to make the server fetch an attacker-named address:

```ts
// apps/api/src/services/keys/provider-keys.ts
const RESERVED_HOST_SUFFIXES = [
  "localhost",
  ".localhost",
  ".local",
  ".internal",
  ".lan",
  ".home.arpa",
];

function isPrivateHost(host: string): boolean {
  const normalized = host.toLowerCase().replace(/\.$/, "");
  if (normalized === "::1") return true;
  if (normalized.startsWith("fc") || normalized.startsWith("fd")) return true; // fc00::/7
  if (normalized.startsWith("fe80")) return true; // fe80::/10 link-local
  if (isIP(normalized) === 4) {
    const [a, b] = normalized.split(".").map(Number);
    return (
      a === 0 || // 0.0.0.0/8
      a === 10 || // 10.0.0.0/8
      a === 127 || // loopback
      (a === 100 && b >= 64 && b <= 127) || // 100.64.0.0/10 CGNAT
      (a === 169 && b === 254) || // 169.254.0.0/16 link-local / cloud metadata
      (a === 172 && b >= 16 && b <= 31) || // 172.16.0.0/12
      (a === 192 && b === 168) // 192.168.0.0/16
    );
  }
  return RESERVED_HOST_SUFFIXES.some((suffix) => normalized === suffix || normalized.endsWith(suffix));
}
```

```ts
function assertSafeBaseUrl(raw: string | undefined): string | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    throw new AppError(400, "invalid_base_url", "baseUrl must be a valid http(s) URL");
  }
  if (url.username || url.password) {
    throw new AppError(400, "invalid_base_url", "baseUrl must not contain credentials");
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") {
    throw new AppError(400, "invalid_base_url", "baseUrl must be http(s)");
  }
  if (process.env.NODE_ENV === "production" && url.protocol === "http:") {
    throw new AppError(400, "invalid_base_url", "baseUrl must use https in production");
  }
  if (isPrivateHost(url.hostname)) {
    throw new AppError(
      400,
      "base_url_forbidden",
      "Custom base URLs to private, loopback, or link-local hosts are not allowed",
    );
  }
  return trimmed.replace(/\/+$/, "");
}
```

| Check | Attack it stops |
|---|---|
| `url.username \|\| url.password` | `http://admin:secret@internal-host/` — credentials in the authority |
| protocol allowlist | `file://`, `gopher://` |
| **HTTPS required in production** | Passive interception of a provider key in transit |
| `isPrivateHost` | Direct IP literals, IPv6 literals, and internal `.local` / `.internal` / `.lan` / `.home.arpa` names |

Note the honest difference: this path checks the **hostname string**, not DNS. It
catches `http://127.0.0.1:6379` and `http://redis/` by name, but it does not
resolve. A public hostname that resolves to a private IP would pass. The schema
comment states the intent:

> Server-side only used for the "same protocol" OpenAI-compatible adapters —
> never a raw custom URL (SSRF-safe by design).

The `.internal` / `.lan` / `.home.arpa` suffix list exists precisely because
**Docker service names resolve inside the compose network** — `redis` alone
would slip past a literal-IP check.

### The complete SSRF inventory

| Surface | Guard | DNS-resolved? | Redirect-checked? |
|---|---|---|---|
| `POST /api/seo/audit` → `auditPage` → `safeFetch` | full `ssrf.ts` | **yes** | **yes, 5 hops** |
| `POST /api/seo/compare` → `compareSites` → `safeFetch` | same | yes | yes |
| `POST /api/provider-keys` with `baseUrl` | `assertSafeBaseUrl` | **no** | n/a (no fetch here) |
| Agent tools that fetch URLs | `validateUrl()` first, per `ssrf.ts` header comment | yes | yes |

---

## Secrets management

### Required vs optional

`apps/api/src/config/env.ts` is a Zod schema over `process.env`, and the split
is deliberate. From the module header:

> Optional services (Stripe, Resend, Sentry, R2) are genuinely optional so
> local dev only needs DB + Redis + auth vars.

| Required — boot fails without them | Optional — the feature degrades |
|---|---|
| `DATABASE_URL` | `OPENAI_API_KEY` (embeddings fall back to local hash embeddings) |
| `REDIS_URL` | `GROQ_API_KEY`, `GEMINI_API_KEY`, `DEEPSEEK_API_KEY`, `KIMI_API_KEY`, `XAI_API_KEY`, `OPENROUTER_API_KEY`, `ANTHROPIC_API_KEY`, `OPENCODE_API_KEY` |
| `BETTER_AUTH_SECRET` (min 16 chars) | `GOOGLE_CLIENT_ID` / `GOOGLE_CLIENT_SECRET` (email/password still works) |
| `BETTER_AUTH_URL` (must be a URL) | `STRIPE_SECRET_KEY`, `DODO_PAYMENTS_*` (billing routes return `503 billing_not_configured`) |
| **`PROVIDER_KEYS_KEK`** (64 hex chars) | `RESEND_API_KEY` (email service logs a no-op) |
| `WEB_URL`, `API_URL` (URLs) | `SENTRY_DSN` (no-op), `POSTHOG_API_KEY` (no-op) |
| `CORS_ORIGINS` | `R2_*` (file storage), `ELEVENLABS_*`, `ADMIN_EMAILS`, `COOKIE_DOMAIN` |

`ADMIN_EMAILS` and `COOKIE_DOMAIN` being optional is interesting — both fall
back to a working default (`DEFAULT_ADMIN_EMAILS`, and derived-from-`WEB_URL`
respectively), so a missing value cannot lock you out.

### The fail-fast behaviour

```ts
export function parseEnv(raw: Record<string, string | undefined>): Env {
  const result = envSchema.safeParse(raw);
  if (!result.success) {
    const issues = result.error.issues
      .map((issue) => `  - ${issue.path.join(".")}: ${issue.message}`)
      .join("\n");
    throw new Error(
      `Invalid environment configuration:\n${issues}\n` +
        `Copy apps/api/.env.example to apps/api/.env and fill in the values.`,
    );
  }
  return result.data;
}
```

Every missing variable is listed at once, with the path, the reason, and what
to do. `getEnv()` memoises the result so validation happens once per process.

**Why this matters operationally:** the alternative is a container that starts
happily and 500s on first use of an unconfigured feature. This one never serves
a request without a validated environment.

### Never in git

`docs/SECURITY.md`:

> **Never commit `.env`, `.vercel.env`, or any secret.** A leaked key is a
> security incident — rotate it, then follow the checklist below.

`BETTER_AUTH_SECRET` is only ever validated by length, never echoed:

```ts
BETTER_AUTH_SECRET: z.string().min(16, "must be at least 16 chars (use `openssl rand -hex 32`)"),
```

The error message tells you how to generate one and never reveals a value.

### On the VPS: one file, mode 600

From `infra/README.md`:

```bash
cd ~/apps/layerflow
cp apps/api/.env.example .env      # then fill it in
chmod 600 .env
```

> The templates live per-app (`apps/api/.env.example`, `apps/web/.env.example`);
> compose reads the single root `.env` through `env_file` and shares it with both
> the web and api containers.

| Fact | Why |
|---|---|
| **One `.env` at the repo root** | Both containers `env_file: .env`. The ⚠️-marked values cannot drift, which is the bug that caused constant 401s before the single-origin change. |
| **`chmod 600`** | Owner read/write only. It holds `DATABASE_URL`, `BETTER_AUTH_SECRET` and `PROVIDER_KEYS_KEK`. |
| **Not in the image** | `Dockerfile` copies `package.json`, `node_modules`, `dist`, `drizzle`, `src` — never `.env`. Secrets arrive at runtime, not build time. |
| **The box is shared** | `infra/README.md`: *"⚠️ This box is shared."* — so file permissions are a real boundary, not ceremony. |

### GitHub Actions secrets

Three, for deploying (`docs/DEPLOYMENT.md`):

| Secret | Value |
|---|---|
| `VPS_HOST` | `72.60.99.68` |
| `VPS_USER` | `rohit` |
| `VPS_SSH_KEY` | the PRIVATE key of the deploy key |

> Generate a **deploy key**, not your personal key

A dedicated key means revoking CI access does not revoke your own. The commit
history shows the deliberate narrowing:

> ci: build images in CI, deploy to VPS by pull
> **There is no auto-deploy workflow.** Push, wait for green, then run `pnpm deploy:vps`.

And `.github/workflows/ci.yml` opens with:

> No repository secrets are required. Backend tests run against in-memory

So the CI test suite needs no secrets at all, and the image build uses only
`secrets.GITHUB_TOKEN` (GHCR push), which is scoped to the repository by
construction.

---

## Security headers

### At the API, from Hono

```ts
// apps/api/src/app.ts
// Baseline security headers on every response (API-appropriate subset).
app.use(
  secureHeaders({
    // No cross-origin isolation needs; the API serves JSON + SSE only.
    crossOriginResourcePolicy: "cross-origin",
    crossOriginOpenerPolicy: false,
    xFrameOptions: "DENY",
    strictTransportSecurity:
      env.NODE_ENV === "production" ? "max-age=31536000; includeSubDomains" : false,
  }),
);
```

Hono's defaults (from `hono/dist/middleware/secure-headers/secure-headers.js`)
are a superset of what an API needs, and three are overridden:

| Header | Default | Here | Why |
|---|---|---|---|
| `X-Content-Type-Options: nosniff` | on | on | Stop MIME sniffing: a response served as `text/plain` cannot be coerced into executing as HTML. |
| `X-Frame-Options: DENY` | `SAMEORIGIN` | `DENY` | This API must never be framed — clickjacking a "Delete this key" button is the risk. Stricter than default because an API never needs to be framed at all. |
| `Strict-Transport-Security` | `max-age=15552000` | `max-age=31536000; includeSubDomains` | One year, and every subdomain. Only in production, because an HSTS header served over plain HTTP is meaningless. |
| `Cross-Origin-Resource-Policy` | `same-origin` | `cross-origin` | The API is fetched cross-origin by the web app. `same-origin` would block those reads. |
| `Cross-Origin-Opener-Policy` | `same-origin` | **disabled** | The comment explains it: *"No cross-origin isolation needs; the API serves JSON + SSE only."* COOP breaks `window.opener` and is a popup-management feature, irrelevant for a JSON API — so it is turned off rather than left misleading. |
| `Referrer-Policy: no-referrer` | on | on (default) | The API is not a page with links. |

### At the edge, from Caddy

`infra/Caddyfile.layerflow`:

```caddy
layerflow.dev {
	# …
	header {
		X-Content-Type-Options nosniff
		Referrer-Policy strict-origin-when-cross-origin
		-Server
	}
```

```caddy
api.layerflow.dev {
	encode zstd gzip

	reverse_proxy 127.0.0.1:3100 {
		flush_interval -1
	}

	header {
		X-Content-Type-Options nosniff
		-Server
	}
}
```

| Directive | What it does | Why here |
|---|---|---|
| `X-Content-Type-Options nosniff` | no MIME sniffing | The one header that prevents "upload a `.html`, the browser runs it" |
| `Referrer-Policy strict-origin-when-cross-origin` | send the **origin only** on cross-origin requests, full URL on same-origin | A balance. `no-referrer` (the API's setting) breaks analytics; `unsafe-url` leaks full paths, which on this product include `/api/jobs/<jobId>`. Sending only the scheme+host externally is the useful middle. |
| `-Server` | **remove** the `Server` header | It is free reconnaissance. There is no benefit to advertising Caddy's version. |

And the third layer — Next.js, for the HTML:

```js
// apps/web/next.config.mjs
const securityHeaders = [
  { key: "X-Frame-Options", value: "DENY" },
  { key: "X-Content-Type-Options", value: "nosniff" },
  { key: "Referrer-Policy", value: "strict-origin-when-cross-origin" },
  { key: "X-DNS-Prefetch-Control", value: "off" },
  { key: "Permissions-Policy", value: "camera=(), microphone=(), geolocation=()" },
];

const nextConfig = {
  reactStrictMode: true,
  poweredByHeader: false,
  async headers() {
    return [{ source: "/:path*", headers: securityHeaders }];
  },
```

`poweredByHeader: false` is the Next.js equivalent of `-Server`.
`Permissions-Policy` disables three device APIs the product has no use for.

Three layers is not redundancy — each covers responses the others do not
produce. Caddy cannot set headers on a response the browser gets from
`localhost`, Hono cannot set them on the 502 Caddy itself generates, and Next
covers the HTML pages that neither proxies.

---

## HSTS — and why the Caddyfile has it commented out

```caddy
	# HSTS. Only meaningful once TLS is confirmed working, which is why it is
	# not on the first line of the file — enable it after `caddy validate`
	# passes and the certificate actually issues.
	# header Strict-Transport-Security "max-age=31536000; includeSubDomains"
```

### What HSTS does

After a browser sees `Strict-Transport-Security`, it will **refuse to make a
plain HTTP request to that host** for `max-age` seconds. It upgrades to HTTPS
before the request leaves. No redirect, no network round trip, no window for a
network attacker to strip the `Location` header.

### Why it is dangerous to turn on carelessly

HSTS is **not** revocable within its `max-age`. Two failure modes:

| Failure | Consequence |
|---|---|
| Certificate never issues, but the header was served | The domain is **bricked**. Every visitor gets an interstitial they cannot click through, for a year. |
| `includeSubDomains` on a shared parent | Every subdomain becomes HTTPS-only. If any of them has no certificate, **all** of them break. |

That is exactly this deployment's situation. `infra/README.md`:

> `www.layerflow.dev` still points at Vercel

`docs/STATUS.md` confirms it under known gaps. If `includeSubDomains` were
enabled while `www.layerflow.dev` resolves elsewhere, the browser would refuse
HTTP for it — and with a one-year `max-age` the operator would be waiting a year
to fix it in users' browsers.

Hence the placement: **fourth line, commented, with the condition attached.**

> enable it after `caddy validate` passes and the certificate actually issues

The sequencing is: get the config right → validate → confirm the cert → *then*
uncomment. A `max-age=31536000` typo is a year of downtime.

### The API already sends it

```ts
strictTransportSecurity:
  env.NODE_ENV === "production" ? "max-age=31536000; includeSubDomains" : false,
```

So `https://api.layerflow.dev/health` already carries HSTS today. The Caddy
directive is about the **apex** `layerflow.dev`, which is the host with the
subdomain problem.

---

## Rate limiting and brute-force protection

### Credential endpoints — 20/min per IP

```ts
// apps/api/src/app.ts
// Better Auth owns everything under /api/auth/* (Google OAuth callback, session...).
// Throttle credential endpoints per-IP; everything else (GET session etc.) is free.
app.use("/api/auth/*", async (c, next) => {
  if (c.req.method === "POST") return authRateLimit(20)(c, next);
  return next();
});
```

**Only POST.** `GET /api/auth/get-session` is called on every page load and must
not be throttled; `POST` is sign-in, sign-up and OAuth — the guessable-password
surface.

```ts
// apps/api/src/middleware/auth-rate-limit.ts
/**
 * Per-IP throttle for credential endpoints (sign-in / sign-up / OAuth).
 * Better Auth does not ship a default rate limiter, so without this a single
 * IP can brute-force passwords indefinitely or open signup in bulk.
 */
export function authRateLimit(requestsPerMinute = 20): MiddlewareHandler<AppEnv> {
  return async (c, next) => {
    // Trust the right-most IP from X-Forwarded-For (the one appended by the
    // last trusted proxy) rather than the left-most (client-spoofable).
    const forwarded = c.req.header("x-forwarded-for");
    const parts = forwarded?.split(",").map((p) => p.trim()).filter(Boolean) ?? [];
    const ip = parts.length > 0
      ? parts[parts.length - 1]
      : c.req.header("x-real-ip") || "unknown";
    const minute = Math.floor(Date.now() / 60_000);
    const key = `ratelimit:auth:${ip}:${minute}`;
```

**The right-most IP is the security-relevant detail.** `X-Forwarded-For` is
appended by each proxy: `client, proxy1, proxy2`. The left-most is whatever the
client sent — trivially spoofable, so keying on it lets an attacker reset their
own limit with a random header. The right-most is the last trusted proxy's
addition. Behind Caddy with no upstream proxy in front of it, the right-most is
the real client address.

### Fails closed, because brute-force protection is critical

```ts
    } catch (err) {
      if (err instanceof AppError) throw err;
      // Fail-closed in production: brute-force/credential-stuffing protection
      // is critical; an outage must not silently disable auth rate limiting.
      if (getRedisDownMode() === "deny") {
        logger.error({ err: err instanceof Error ? err.message : err }, "redis down — fail-closed auth rate limit");
        throw new AppError(503, "rate_limiter_unavailable", "Auth rate limiter unavailable (Redis down)");
      }
      // Fail open in dev/test — session + SameSite cookie protections still apply.
    }
```

Compare with the same comment in `middleware/rate-limit.ts`:

> Fail-closed in production when Redis is down: block the request so an outage
> cannot silently bypass all rate limits. In dev/test the default is "allow" so
> local CI without Redis still exercises the code path.

And the resolver:

```ts
export function getRedisDownMode(): "allow" | "deny" {
  const env = getEnv();
  if (env.REDIS_DOWN_MODE) return env.REDIS_DOWN_MODE;
  return env.NODE_ENV === "production" ? "deny" : "allow";
}
```

**Fail-closed is the right default here and it is worth understanding why.** If
Redis is unreachable and the limiter fails open, then during that outage the API
has *no* rate limiting at all — and the attacker chooses when to cause the
outage. A `503` is an availability cost paid by everyone for a few minutes. The
alternative is an authentication cost paid by the victim for as long as the
attacker likes.

### The full rate-limit picture

| Surface | Limit | Key | From |
|---|---|---|---|
| Auth credential POSTs | 20/min | client IP | `auth-rate-limit.ts` |
| Authenticated `/api/*` | 600/min | `userId` | `auth.ts` |
| `/v1/*` gateway | 60/min | `apiKeyId` → `workspaceId` | `gateway/router.ts` |
| `/api/jobs/*` | 120/min | workspace | `routes/jobs/jobs.ts` |
| `/api/jobs/:id/start` | 5/min | workspace | `routes/jobs/orchestration.ts` |
| Approval decisions | 30/min | workspace | `routes/jobs/approvals.ts` |
| `/api/seo/*` | 20/min | workspace | `routes/business/business.ts` |
| Waitlist (public) | 10/min | IP | `routes/waitlist/waitlist.ts` |

The algorithm — fixed window, `INCR` + conditional `EXPIRE` — is in
[03 — API design](03-api-design.md).

### The runaway-loop kill switch

A rate limit bounds *volume*. It cannot catch a **perfectly well-behaved**
caller stuck in a retry loop. That is a different attack:

```ts
// apps/api/src/gateway/kill-switch.ts
/**
 * Runaway-loop kill switch.
 *
 * A buggy while-loop (or a stuck agent) tends to fire the exact same request
 * over and over — the one signature that is NOT legit parallel work. When the
 * gateway sees more than `RUNAWAY_MAX_IDENTICAL` identical (model + messages)
 * requests inside `RUNAWAY_WINDOW_SECONDS`, it auto-pauses the API key for a
 * cooldown and alerts the workspace owner. Cache hits never count, because a
 * fully-cached loop costs nothing — only provider-bound (money-burning) calls
 * are counted.
 *
 * Redis is best-effort both ways: if the block-check or counter is unavailable
 * the request is allowed rather than failing closed, keeping the gateway up
 * during a Redis blip (this is a leak-guard, not a spend limit — budgets stay
 * fail-closed via `enforce.ts`).
 */
```

| Threshold | Default |
|---|---|
| `RUNAWAY_MAX_IDENTICAL` | 5 |
| `RUNAWAY_WINDOW_SECONDS` | 60 |
| `RUNAWAY_COOLDOWN_SECONDS` | 300 |

The fingerprint is a SHA-256 of the exact request:

```ts
export function requestSignature(model: string, messages: unknown[]): string {
  return createHash("sha256")
    .update(JSON.stringify({ model, messages }))
    .digest("hex")
    .slice(0, 16);
}
```

And note the **deliberate asymmetry**: the kill switch fails *open*, budgets fail
*closed*. The reasoning is in the comment — a runaway loop is a leak guard, and
an outage must not take the gateway down; a budget is a spending decision, and an
outage must not let money through unmeasured. Different threats, different
failure modes.

### Budgets fail closed, always

```ts
// apps/api/src/config/env.ts
/**
 * Budget-enforcement fail-open for /v1/chat/completions.
 * "deny" (recommended): LayerFlow's own failures surface as 503 so the
 * caller sees the outage but nothing passes through unmeasured.
 * "allow": when budget enforcement is UNREACHABLE (Redis down / 503
 * budget_unavailable, not a real 402 budget_exceeded), the request still
 * passes through to the provider unmeasured and is marked x-lf-fail-open.
 * A genuine budget_exceeded (402) ALWAYS blocks regardless of this flag.
 */
GATEWAY_FAIL_OPEN: z.enum(["deny", "allow"]).default("deny"),
```

And the enforcement point:

```ts
// apps/api/src/gateway/router.ts
    const hardBlock =
      err instanceof AppError &&
      (err.code === "budget_exceeded" || err.code === "job_budget_exceeded");
    if (hardBlock) {
      // …
      throw err;
    }
    // Fail-open is OPT-IN and only covers LayerFlow's own availability
    // (Redis down / 503 budget_unavailable). A real 402 budget_exceeded
    // always blocks regardless. Pass through unmeasured, marked.
    if (getEnv().GATEWAY_FAIL_OPEN === "allow") {
      reservation = null;
      c.header("x-lf-fail-open", "1");
    } else {
      throw err;
    }
```

**The 402 always blocks, regardless of the flag.** That distinction is the
whole point, and there is a regression test for it:

```ts
// apps/api/src/test/security-hardening.test.ts
it.runIf(redisUp)("still blocks a real budget_exceeded with GATEWAY_FAIL_OPEN=allow", async () => {
```

A fail-open flag that could also fail open *money* would be a hole; this one
cannot.

---

## Error leakage

### The rule

**Never return a stack trace, an internal message, a SQL error, or a provider
response body to the client.** They tell an attacker your framework, your
database, your provider, your schema, and often your file paths.

### The implementation

```ts
/** Global error handler — every error becomes { error: { code, message } }. */
export function handleError(err: Error, c: Context) {
  const requestId = c.get("requestId") as string | undefined;

  if (err instanceof AppError) {
    return c.json(errorBody(err.code, err.message), err.status);
  }
  if (err instanceof ZodError) {
    const message = err.issues
      .map((i) => `${i.path.join(".") || "body"}: ${i.message}`)
      .join("; ");
    return c.json(errorBody("validation_error", message), 400);
  }
  if (err instanceof HTTPException) {
    return c.json(errorBody("http_error", err.message), err.status as ContentfulStatusCode);
  }

  logger.error({ err, requestId, path: c.req.path }, "unhandled error");
  captureException(err, { requestId, path: c.req.path, method: c.req.method });
  return c.json(errorBody("internal_error", "Something went wrong"), 500);
}
```

The last four lines are the whole defence:

1. The real error goes to the **logger** (structured, with `requestId`).
2. It goes to **Sentry**, with `requestId`, path and method for correlation.
3. The client gets `"Something went wrong"` and nothing else.

`requestId` is assigned on every request and echoed back:

```ts
// apps/api/src/middleware/request-id.ts
/** Assigns a request ID, echoes it in x-request-id, and logs each request. */
export const requestId: MiddlewareHandler<AppEnv> = async (c, next) => {
  const id = c.req.header("x-request-id") ?? randomUUID();
  c.set("requestId", id);
  c.header("x-request-id", id);
  // …
};
```

So a user who reports "it said something went wrong" can hand you the
`x-request-id`, and that is enough to find the real error. **The client does not
need to be able to see it, and the support conversation still works.** That is
what makes the generic message acceptable.

### The first three cases are deliberate

| Case | Why the message is safe to send |
|---|---|
| `AppError` | Written by us, for the client. `throw new AppError(404, "job_not_found", ...)` — the message is copy. |
| `ZodError` | Describes the request the caller just sent. Field names and constraints are not secrets. |
| `HTTPException` | Raised by Hono middleware — `404`, `413`, `504`. Framework messages, no internals. |

### Sentry gets scrubbed before it leaves the box

```ts
// apps/api/src/observability/sentry.ts
/** Header names whose values must never reach Sentry. */
const SENSITIVE_HEADERS = new Set([
  "authorization",
  "cookie",
  "set-cookie",
  "x-api-key",
  "x-goog-api-key",
  "anthropic-api-key",
]);

/** Env/field names whose values must never reach Sentry. */
const SENSITIVE_FIELD_PATTERN =
  /(api[-_]?key|apikey|secret|token|password|cookie|authorization|ciphertext|dsn|kek)/i;

/** Value shapes that look like credentials regardless of the field name. */
const SENSITIVE_VALUE_PATTERN =
  /\b(sk-[A-Za-z0-9_-]{8,}|gsk_[A-Za-z0-9_-]{8,}|lf_live_[A-Za-z0-9_-]{8,}|re_[A-Za-z0-9_-]{8,}|xai-[A-Za-z0-9_-]{8,}|AIza[A-Za-z0-9_-]{10,}|Bearer\s+[A-Za-z0-9._-]{8,})/g;
```

Three layers, because names alone are not enough:

| Layer | Catches |
|---|---|
| `SENSITIVE_HEADERS` | `authorization: Bearer …`, `cookie`, `set-cookie` — by header name |
| `SENSITIVE_FIELD_PATTERN` | Any key matching `api_key`, `secret`, `token`, `ciphertext`, `kek`, … regardless of nesting |
| `SENSITIVE_VALUE_PATTERN` | Credential-*shaped* strings in a field called something innocuous — `sk-…`, `lf_live_…`, `AIza…`, `Bearer …` |

And applied to every event, breadcrumb and transaction:

```ts
Sentry.init({
  dsn: env.SENTRY_DSN,
  environment: env.NODE_ENV,
  tracesSampleRate,
  // Never send PII (IPs, cookies, auth headers) by default.
  sendDefaultPii: false,
  // Prompts / provider payloads must not leave the box.
  maxValueLength: 1_000,
  beforeSend(event) { return scrubEvent(event); },
  beforeSendTransaction(event) { return scrubEvent(event); },
  beforeBreadcrumb(breadcrumb) { /* … */ },
});
```

`sendDefaultPii: false` and `maxValueLength: 1_000` are both deliberate
minimisation: the third-party error tracker does not need your users' prompts.
`scrubEvent` additionally **deletes** request bodies outright:

```ts
if (event.request) {
  // Request bodies can contain prompts and provider payloads — drop entirely.
  delete event.request.data;
```

That matters because this product's request bodies *are* user content.

### Secrets do not reach the database either

```ts
// apps/api/src/test/security-hardening.test.ts
/**
 * Phase 4.6 security hardening:
 *  - BYOK vault KEK rotation (re-encrypt rows, audit one system event)
 *  - security audit log on key lifecycle + vault access
 *  - key scrubber proof: a direct-mode (x-lf-provider-key) secret never
 *    lands in gateway_logs / usage_ledger / provider_keys / audit_logs
 */
```

The test asserts it directly:

```ts
const where = eq(gatewayLogs.workspaceId, session.workspaceId);
const logRows = await db.query.gatewayLogs.findMany({ where });
expect(logRows.length).toBeGreaterThan(0);
expect(JSON.stringify(logRows)).not.toContain(victim);

const ledgerRows = await db.query.usageLedger.findMany({ /* … */ });
expect(JSON.stringify(ledgerRows)).not.toContain(victim);

const vaultRows = await db.query.providerKeys.findMany({ /* … */ });
expect(JSON.stringify(vaultRows)).not.toContain(victim);

const auditRows = await listAuditLogs({ workspaceId: session.workspaceId });
expect(JSON.stringify(auditRows)).not.toContain(victim);
```

A negative assertion over four tables — a leak guard is only real if something
checks it.

The schema agrees:

```ts
/** Request log for /v1/* traffic (sampled/truncated — never full secrets). */
export const gatewayLogs = pgTable("gateway_logs", {
```

---

## CSRF

### The attack

`evil.example.com` serves a page with:

```html
<form action="https://layerflow.dev/api/jobs/job_abc/claim" method="POST">
  <input name="x" value="y">
</form>
<script>document.forms[0].submit()</script>
```

The browser sends the user's session cookie to `layerflow.dev` because cookies
are attached automatically. The server cannot tell this apart from a request the
user intended.

### Why single-origin makes this mostly disappear

```caddy
# The web app serves everything; /api/* is proxied so the browser only ever
# talks to one origin. Cookies stay first-party and SameSite stops being a
# cross-site question.
```

If the API is a *different origin* (`api.layerflow.dev`), it must be
credentialed by `fetch` with `credentials: "include"`, which is what makes CORS
relevant and CSRF hard. Because it is the **same origin**, the browser treats
every request as same-site, and `SameSite` does the rest.

### `SameSite: Lax` — the actual defence

```ts
defaultCookieAttributes: {
  httpOnly: true,
  secure: isProduction,
  // Same-site subdomains (layerflow.dev / api.layerflow.dev) work with Lax;
  // Lax also blocks the session cookie on cross-site POSTs (CSRF hardening).
  sameSite: "lax",
  path: "/",
},
```

| Mode | Sent on cross-site… | Verdict |
|---|---|---|
| `Strict` | nothing, ever | Breaks OAuth callbacks (Google redirects to you cross-site, no cookie, no session) |
| **`Lax`** | top-level GET navigation only | **Correct here.** Every mutating request is POST/PUT/PATCH/DELETE, and Lax does not send cookies on those |
| `None` | everything | Defeats the control entirely; requires `Secure` |

`Lax` is the deliberate middle: it survives the OAuth redirect (a top-level GET
from `accounts.google.com`) while refusing to attach the session to a
cross-site POST, which is where every state-changing operation lives.

This is why **every mutating route in this API uses POST, PUT, PATCH or
DELETE** and none of them use GET. If `GET /api/jobs/:id/delete` existed, `Lax`
would not protect it — a top-level navigation *is* a cross-site GET.

### The defence in depth: `trustedOrigins`

`SameSite` is browser-enforced. A non-browser client, a misconfigured client, or
a future cookie-policy change removes it. So the auth endpoints additionally
check the `Origin` header against an explicit allowlist:

```ts
trustedOrigins: async (request) => {
  const base = buildTrustedOrigins(env);
  if (env.NODE_ENV === "production") return base;
  // … dev-only private-LAN allowance …
  return base;
},
```

No wildcards, deduplicated, derived from `CORS_ORIGINS` + `WEB_URL` + `API_URL`.

And CORS on every route:

```ts
app.use("*", cors({
  origin: (origin) => {
    if (!origin) return corsOrigins[0] ?? "*";
    if (corsOrigins.includes(origin)) return origin;
    if (env.NODE_ENV !== "production") { /* private-LAN allowance */ }
    return null;
  },
  allowHeaders: ["Content-Type", "Authorization"],
  allowMethods: ["GET", "POST", "PATCH", "PUT", "DELETE", "OPTIONS"],
  exposeHeaders: ["Content-Length", "x-request-id"],
  maxAge: 600,
  credentials: true,
}));
```

`return null` for a non-matching origin means **no CORS headers at all** — the
browser blocks the response. Note the allowlist is checked with `includes`, so
an attacker origin gets nothing. `credentials: true` is what makes the session
cookie travel; without `SameSite` protection it would make CSRF trivial, which is
why `SameSite: "lax"` is not optional here.

### What is *not* here — honestly

| Control | Status |
|---|---|
| Same-origin architecture | Yes — Next mounts Hono in-process; Caddy routes everything to Next |
| `SameSite: "lax"` on the session cookie | Yes |
| `Origin` allowlist (`trustedOrigins`) | Yes, for auth endpoints |
| Strict CORS with no wildcards | Yes, on all routes |
| CSRF **token** (double-submit or synchroniser) | **Not implemented** — relying on SameSite + same-origin |
| `Sec-Fetch-Site` checking | Not implemented |

SameSite + same-origin is a complete defence against classic form-based CSRF
against this API, and adding a token would be defence in depth rather than a
gap closure. The one thing worth remembering: **it depends on every
state-changing operation being a non-GET method.** Keep it that way.

---

## What `docs/SECURITY.md` already records

The brief asked what the existing document says was found and fixed. Reading it
honestly, **`docs/SECURITY.md` is not a changelog of fixed vulnerabilities.** It
is a current-state policy document: the model, how secrets are handled, what
headers are set, how rate limits fail, the audit log, and an incident checklist.
It contains no list of past findings.

What it *does* record:

### Sections, and what they say

| Section | Content |
|---|---|
| **Model** | Auth is Google OAuth via Better Auth with httpOnly session cookies; authorization is workspace-scoped with `X-LF-Workspace` verified server-side and foreign ids ignored; machine access uses `lf_live_…` keys stored as HMAC-SHA256 hashes, shown once |
| **Secrets** | A table: `PROVIDER_KEYS_KEK` (64 hex, AES-256-GCM, **back it up**, rotation via `POST /api/admin/security/rotate-provider-keys`), BYOK keys (`iv \|\| authTag \|\| ciphertext`, fresh IV per write), `BETTER_AUTH_SECRET` (`openssl rand -hex 32`), API keys (HMAC-SHA256 + `timingSafeEqual`), Dodo webhook (`webhook-id` + `webhook-signature` + `webhook-timestamp`) |
| | *"**Never commit `.env`, `.vercel.env`, or any secret.** A leaked key is a security incident — rotate it, then follow the checklist below."* |
| **Transport & headers** | HSTS `max-age=31536000; includeSubDomains`, `X-Frame-Options: DENY`, cross-origin policy headers, from `apps/api/src/app.ts`; CORS restricted to trusted origins; 120 s deadline; 1 MB JSON / 25 MB file body limits |
| **Rate limiting** | Auth POSTs 20/min per IP; authenticated `/api/*` 600/min per user; spend-heavy routes stricter; *"Rate limits fail **open**; budgets fail **closed**"* |
| **Data integrity** | Redis-backed counters with a Postgres reconciliation pass, so a Redis loss cannot silently zero billable usage; webhook processing is idempotent |
| **Dependency / supply chain** | `npm ci` in CI, Go module sums verified |
| **Audit log** | Append-only `audit_logs` covering `provider_key.created` / `revoked` / `decrypted` and `provider_keys.vault_rotated`; reads by workspace or `GET /api/admin/security/audit`; *"Audit writes are best-effort by design so a failed audit row can never break the request it describes."* |
| **Fail-open vs fail-closed** | Budgets fail closed by default (`GATEWAY_FAIL_OPEN=deny`); fail-open is opt-in and converts only availability errors, marked `x-lf-fail-open: 1`; *"A real **`budget_exceeded` (402) always blocks**, regardless of the flag"* |
| **Incident checklist** | Six steps: assume compromise → rotate immediately → scan git history → rotate the Dodo webhook secret → verify `/health/ready` and the smoke script → post-mortem with a regression test |
| **Reporting** | *"Report suspected vulnerabilities privately to the maintainers via GitHub issues (disable public disclosure until triaged)."* |

### One inaccuracy, stated plainly

`docs/SECURITY.md` says:

> **Rate limits fail open**; budgets fail closed (never spend past a cap
> without a decision).

**The code says otherwise for the auth limiter.** `middleware/auth-rate-limit.ts`
fails **closed** in production, and says so:

```ts
// Fail-closed in production: brute-force/credential-stuffing protection
// is critical; an outage must not silently disable auth rate limiting.
if (getRedisDownMode() === "deny") {
  throw new AppError(503, "rate_limiter_unavailable", "Auth rate limiter unavailable (Redis down)");
}
```

`middleware/rate-limit.ts` does fail open in dev/test and closed in production
via the same `getRedisDownMode()` helper, so the general statement holds for the
generic limiter — but the document does not distinguish the auth limiter, which
carries the stronger comment and the stronger intent. **The code is right and
the document is imprecise.**

### What the code records as found and fixed

Since `docs/SECURITY.md` does not track history, the record lives in the source.
These are the issues the codebase's own comments identify as previously found
and fixed. They are worth reading, because each one documents a bug that shipped.

| Issue | Where | What happened |
|---|---|---|
| **Privilege escalation via an empty permission set** | `services/jobs/permissions.ts` | *"Treating it as unrestricted was a live privilege escalation: a blueprint step defined as a tool-less approver, child of a restricted root, resolved to unrestricted and could run a shell."* |
| **Approval loop: regenerating unseen output** | `services/jobs/approvals.ts` | *"Sending it back to `pending` re-runs it, which regenerates a draft the person has not seen, opens the gate again, and loops forever."* |
| **`[]` vs `null` conflation** | `services/jobs/permissions.ts` | *"`[]` used to be both 'unrestricted' and 'this step may do nothing', and a caller checking `length === 0` had to pick one meaning and got whichever it picked wrong."* |
| **Approval gate being decorative** | `routes/jobs/approvals.ts` | *"a job that stopped to ask a question has to be able to start again… Leaving it to a second 'start' click would mean a draft gets signed off and then sits on a shelf, and the next step never runs — the failure mode that made the approval gate decorative in the first place."* |
| **Cookie domain silently rejected after a hosting migration** | `auth/config.ts` | *"a cookie Domain the browser would reject … makes every Set-Cookie silently dropped, so users are logged out on the very next request after a successful sign-in."* |
| **Root-auth leaking onto sibling routes** | `routes/business/business.ts` | *"a bare `.use()` on a router applies to every request that enters it. Mounting a root-authed router at the API root silently put `requireAuth` in front of every other endpoint — unauthenticated routes like the MCP health check started returning 401."* |
| **`GET /api/jobs/active` swallowed by `:jobId`** | `routes/jobs/jobs.ts` | Hono matches in registration order; the comment marks the ordering as load-bearing |
| **Google 400s from a placeholder client id** | `auth/index.ts` | *"Using 'not_configured' as fallback caused 400 errors from Google's OAuth server."* |
| **Two same-named permission exports** | `services/jobs/orchestrator.ts` | *"importing the wrong one silently drops the approval gate, so this alias is deliberate."* |
| **Ordering by `createdAt` when rows share a millisecond** | `services/jobs/jobs.ts` | *"participants added in the same millisecond share a timestamp and the pipeline came back shuffled."* |
| **Worker healthcheck permanently red** | `Dockerfile`, `infra/compose.vps.yml` | Probes 8787; the worker listens on 9091. Disabled rather than left lying. |

Each of these has a regression test or a pure helper:

| Issue | Regression guard |
|---|---|
| Escalation via empty set | `services/jobs/permissions.ts` rules 1–3, each with a comment |
| Cookie domain | `apps/api/src/auth/config.test.ts` — 8 cases including the stale-`COOKIE_DOMAIN` case |
| Fail-open bypassing a real 402 | `test/security-hardening.test.ts` — `"still blocks a real budget_exceeded with GATEWAY_FAIL_OPEN=allow"` |
| Direct-mode key leaking to storage | `test/security-hardening.test.ts` — negative assertion across 4 tables |
| Tenant isolation | `test/tenant-isolation.test.ts` + `scripts/smoke-product.ts` |
| Session TTL constants | `auth/config.test.ts` — asserts 30 days / 1 day / 5 min |

---

## Known gaps, stated honestly

Things that are **not** defended, so you do not assume they are:

| Gap | Status |
|---|---|
| **No Postgres row-level security** | Tenant isolation is entirely the application's `WHERE` clause. A forgotten filter is a cross-tenant leak with a `200`. |
| **No CSP on the web app** | `apps/web/next.config.mjs` sets 5 headers; `Content-Security-Policy` is not among them. The API does not serve HTML so it is not needed there. |
| **No CSRF token** | Relying on `SameSite: "lax"` + single origin. Adequate today; depends on no mutating `GET` ever being added. |
| **SSRF: DNS result not pinned** | `safeFetch` resolves once and rejects any private answer, but `fetch` does its own lookup. DNS rebinding is narrowed, not closed. |
| **SSRF: BYOK `baseUrl` not DNS-resolved** | `assertSafeBaseUrl` checks the hostname string and literal IPs, not DNS. A public name resolving to a private IP would pass. |
| **Admin is an email allowlist** | `ADMIN_EMAILS` env var, defaulting to one address. Not a role table, not revocable per-user. |
| **No per-key rate limit on the gateway** | 60/min is per `apiKeyId`, but a single key with many requests under it is bounded only by the budget. |
| **No audit log for authentication events** | Sign-in, sign-up and failed auth are not in `audit_logs`; they are only rate-limited. |
| **Worker failure is not alerted beyond Sentry** | A permanently failing job needs a Sentry alert rule; there is no shared notification. |
| **`email_events` dedupe is not transactional with sending** | A crash between "claimed" and "sent" can drop an alert. Re-running heals it on the next schedule. |

---

## Adding something security-sensitive — the checklist

1. **Validate at the boundary** with a Zod schema from `packages/contracts`. Every
   bound (`.max()`, `.int()`, `.enum()`) is a decision, not a formality.
2. **Scope by `workspaceId`** on every query — `SELECT`, `UPDATE` and `DELETE`.
   Return `404`, not `403`, for other tenants' rows.
3. **Do not concatenate SQL.** Use Drizzle, or `sql` tagged templates for the
   cases the builder cannot express. `sql.raw` does not exist in this codebase
   and should stay that way.
4. **Never fetch a user-supplied URL directly.** Use `safeFetch`. If you add a new
   outbound-fetch surface, it needs the same treatment.
5. **Never log or store a secret.** Provider keys go through `encryptSecret`;
   gateway keys through `hashApiKey`. Audit the lifecycle, not the value.
6. **Throw `AppError`, not `Error`.** An unrecognised error becomes a generic 500
   — safe, but useless for the caller.
7. **Add a rate limit** proportional to what the endpoint costs.
8. **Add a negative test.** "The other user gets a 404", "the key does not
   appear in this table". A security control with no assertion is a hope.
9. **Add a `// ... is deliberately X` comment** explaining the reasoning. Every
   non-obvious security decision in this repo has one. The next person will not
   derive it.

---

## A summary to remember

| Topic | The point |
|---|---|
| Threat model | what we hold · who attacks · which control stops which |
| Validate everything | every route parses with Zod before the service; services re-parse for caller-independence |
| Bounds in schemas | `.max()` stops unbounded growth; `.int()` stops ledger drift; `.max()` on money is a cap |
| Body limits | 1 MB JSON / 25 MB files, applied before the body is read |
| `timeout(120_000)` | bounds time-to-first-byte; SSE streams after |
| SQL injection | parameterised queries make it impossible — user input never becomes syntax |
| Drizzle default | the expression tree *cannot* emit an unparameterised value |
| Raw SQL is parameterised too | `` sql`…${value}` `` is a tagged template, not concatenation |
| `sql.raw` | **zero occurrences** in this codebase |
| No RLS | the database will not catch a missing `workspaceId` filter |
| Redis Lua | `KEYS`/`ARGV` are separate from the script text; `tonumber()` coerces |
| BYOK encryption | AES-256-GCM, `iv \|\| authTag \|\| ciphertext`, fresh 12-byte IV per call |
| GCM auth tag | tampering throws instead of returning garbage |
| Nonce reuse | catastrophic under GCM; `randomBytes(12)` removes the class of bug |
| Encryption vs hashing | encrypt a secret you must **send**; hash one you only **recognise** |
| API keys | HMAC-SHA256 only; the raw key is shown once and never stored |
| `timingSafeEqual` | constant-time compare; `===` leaks match length by timing |
| KEK | 64 hex chars, from the environment, never the database |
| KEK must match everywhere | a mismatch makes every BYOK key undecryptable |
| Rotation | decrypt → re-encrypt → audit; plaintext never leaves memory |
| Vault access is audited | `provider_key.decrypted` is the one that answers "who read my key?" |
| SSRF: protocol allowlist | blocks `file://`, `gopher://` |
| SSRF: private IPs | 10/8, 172.16/12, 192.168/16, 127/8, **169.254/16 (metadata)**, 0/8 |
| SSRF: IPv6 | including `::ffff:127.0.0.1`, which an IPv4-only check misses |
| SSRF: DNS rebinding | resolve with `all: true`; reject if **any** answer is private |
| SSRF: redirects | `redirect: "manual"` + validate every hop, max 5 |
| SSRF: size and time | `content-length` **and** streamed bytes counted; 15 s / 2 MB |
| SSRF: not pinned | fetch does its own DNS lookup — narrowed, not closed |
| BYOK `baseUrl` | hostname checked, not DNS-resolved; `.internal`/`.lan` blocked by name |
| Env: required vs optional | optional services degrade; the API never boots unvalidated |
| Fail fast | every missing var listed at once, with the fix |
| `.env` mode 600 | one file, both containers, `chmod 600`, never in the image |
| GitHub secrets | 3, deploy key not personal; CI tests need none |
| `X-Content-Type-Options: nosniff` | stops MIME sniffing |
| `X-Frame-Options: DENY` | stricter than Hono's default; an API never needs framing |
| `Referrer-Policy` | `strict-origin-when-cross-origin` at the edge, `no-referrer` on the API |
| `-Server` | no version reconnaissance |
| `COOP` disabled | the API serves JSON + SSE only — it would break nothing but mislead |
| HSTS | not revocable within `max-age`; a broken cert bricks the domain |
| Caddy HSTS commented | enable only after `caddy validate` passes and the cert issues |
| `includeSubDomains` | every subdomain becomes HTTPS-only; `www` still points at Vercel |
| API HSTS is live | `max-age=31536000; includeSubDomains`, production only |
| Auth limit: 20/min per IP | right-most `X-Forwarded-For` — the left-most is spoofable |
| POST-only throttling | `GET /api/auth/get-session` runs on every page load |
| Fail-closed on Redis down | an outage must not silently disable brute-force protection |
| `REDIS_DOWN_MODE` | production → `deny`; dev/test → `allow` so CI works |
| Kill switch vs budgets | kill switch fails **open** (leak guard); budgets fail **closed** (money) |
| `GATEWAY_FAIL_OPEN=allow` | converts availability errors only — a real 402 **always** blocks |
| Error leakage | 500 is `"Something went wrong"`; the real error goes to the logger and Sentry |
| `x-request-id` | the support conversation works without exposing internals |
| Sentry scrubbing | header names, field-name pattern, **and** credential-shaped values |
| `sendDefaultPii: false` | third-party error tracking must not receive user prompts |
| `test/security-hardening.test.ts` | negative assertions — a leak guard nobody checks is a hope |
| CSRF | same-origin + `SameSite: "lax"`; no token, and it depends on no mutating GET |
| `SECURITY.md` | a current-state policy doc, **not** a changelog of fixed findings |
| The real history | in source comments — escalation, approval loop, cookie domain, auth leak |
| `SECURITY.md` says rate limits fail open | the auth limiter fails **closed**; the code is right |
| Big gaps | no RLS, no CSP, no CSRF token, no auth-event audit log |

---

**Back to the chapter:** [03 — API design](03-api-design.md) ·
[05 — Background jobs](05-background-jobs.md) ·
[06 — Auth and tenancy](06-auth-and-tenancy.md)

Full operational policy: [`docs/SECURITY.md`](../../../docs/SECURITY.md) ·
Runtime: [01 — Node and HTTP](01-node-and-http.md) ·
Framework: [02 — Hono](02-hono.md)
