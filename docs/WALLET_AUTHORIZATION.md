# Wallet Authorization for Sensitive Actions

This document describes how AnonChat protects critical group operations with
cryptographic wallet authorization beyond standard session authentication.

## Overview

Sensitive actions require the caller to prove wallet ownership by signing a
one-time server-issued nonce. The server verifies the Ed25519 signature before
executing the action.

```mermaid
sequenceDiagram
    participant Client
    participant API as API Route
    participant Auth as wallet-authorization
    participant DB as Supabase

    Client->>API: POST /api/auth/nonce { walletAddress }
    API-->>Client: { nonce, issuedAt, expiresAt }
    Client->>Client: signMessage(nonce) via Stellar wallet
    Client->>API: Sensitive action { walletAddress, signature, ... }
    API->>Auth: verifyWalletAuthorization()
    Auth->>Auth: consumeChallenge() + verifyWalletSignature()
    alt valid signature
        API->>DB: Execute protected action
        API-->>Client: 200 success
    else invalid/missing signature
        API-->>Client: 400/401 error
    end
```

## Protected Actions

| Action | Endpoint | Method | Owner Only |
|--------|----------|--------|------------|
| Delete group | `/api/groups/[id]` | `DELETE` | Yes |
| Transfer ownership | `/api/groups/[id]/transfer-ownership` | `POST` | Yes |
| Regenerate invite code | `/api/groups/[id]/invite` | `POST` | Yes |

## Request Flow

### 1. Request a nonce

```http
POST /api/auth/nonce
Content-Type: application/json

{ "walletAddress": "G..." }
```

Response:

```json
{
  "nonce": "anonchat:v2:1710000000000:1710000300000:3f1c2a9e-8b7d-4c3e-9a1f-2b6d8e4c7a10",
  "issuedAt": "2024-03-09T16:00:00.000Z",
  "expiresAt": "2024-03-09T16:05:00.000Z"
}
```

`nonce` is the exact string to sign. Challenges are single-use and expire
after `WALLET_CHALLENGE_TTL_SECONDS` (5 minutes by default). See
[Challenge format and lifetime](#challenge-format-and-lifetime).

### 2. Sign the nonce

Use the connected Stellar wallet to sign the nonce string exactly as received. The signature must be
hex-encoded Ed25519 (as returned by the Stellar Wallets Kit).

### 3. Call the protected endpoint

Include `walletAddress` and `signature` in the JSON body alongside any
action-specific fields.

**Delete group:**

```http
DELETE /api/groups/{groupId}
Content-Type: application/json

{
  "walletAddress": "G...",
  "signature": "abc123..."
}
```

**Transfer ownership:**

```http
POST /api/groups/{groupId}/transfer-ownership

{
  "walletAddress": "G...",
  "signature": "abc123...",
  "newOwnerWalletAddress": "G..."
}
```

**Regenerate invite code:**

```http
POST /api/groups/{groupId}/invite

{
  "walletAddress": "G...",
  "signature": "abc123...",
  "expires_in": 86400,
  "max_uses": 10
}
```

## Middleware

Reusable verification lives in `lib/auth/wallet-authorization.ts`:

```typescript
import { verifyWalletAuthorization } from "@/lib/auth/wallet-authorization";

const auth = await verifyWalletAuthorization(
  { walletAddress, signature },
  "my_action_name",
);
if (!auth.ok) return auth.response;

// auth.walletAddress and auth.nonce are available
```

### Standardized error responses

Challenge and signature failures return `{ "error": "...", "code": "..." }`
with a stable `code` (see [Error codes](#error-codes)).

| Condition | Status | Code | Error message |
|-----------|--------|------|---------------|
| Invalid wallet address | 400 | — | Validation message from `validateWalletAddressWithMessage` |
| Missing signature | 400 | — | `signature is required` |
| No active challenge | 401 | `CHALLENGE_NOT_FOUND` | `Nonce not found or expired. Request a new nonce first.` |
| Other challenge failure | 401 | `CHALLENGE_EXPIRED`, `CHALLENGE_FUTURE_DATED`, `CHALLENGE_ALREADY_USED`, `CHALLENGE_INVALID` | Same messages as `/api/auth/wallet-login` |
| Invalid signature | 401 | `SIGNATURE_INVALID` | `Signature verification failed. Wallet ownership could not be proved.` |
| Wallet mismatch | 403 | `Wallet address does not match authenticated user` |
| Not group owner | 403 | Action-specific forbidden message |

Failed attempts are recorded in the audit trail with the code as the reason,
for example `CHALLENGE_EXPIRED: Challenge expired. Request a new nonce.`.

### Audit logging

After a successful sensitive action, call `auditLog()` from
`lib/auth/signed-message-middleware.ts`:

```typescript
import { auditLog } from "@/lib/auth/signed-message-middleware";

auditLog("delete_group", walletAddress, { groupId });
```

## Adding new protected endpoints

1. Authenticate the user via Supabase session (`supabase.auth.getUser()`).
2. Parse `walletAddress` and `signature` from the request body.
3. Call `verifyWalletAuthorization()` with a descriptive action name.
4. Resolve the caller's wallet with `resolveWalletFromUser()` and verify it
   matches the signed wallet via `ensureWalletMatchesUser()`.
5. Enforce authorization rules (e.g. group owner check).
6. Perform the action and call `auditLog()`.

## Testing

Run unit tests:

```bash
pnpm run test:wallet-auth
```

Run API smoke tests (requires dev server):

```bash
pnpm dev
pnpm run test:sensitive-actions
```

## Challenge format and lifetime

The challenge (returned as `nonce`) is the exact string the wallet signs:

```
anonchat:v2:<issuedAtMs>:<expiresAtMs>:<uuid>
```

- `issuedAtMs` and `expiresAtMs` are milliseconds since the Unix epoch,
  generated by the server. Because they are inside the signed string, the
  signature covers them and a client cannot stretch a challenge's lifetime.
- `v2` identifies the format; any other format is rejected.
- The server keeps one active challenge per wallet, stored as JSON
  (`{ challenge, issuedAt, expiresAt, used }`) in Redis under
  `nonce:<walletAddress>`, or in memory when `REDIS_URL` is not set.
  Requesting a new challenge replaces the previous one.
- Validation only uses this stored record. Times sent by the client are never
  read.

### Configuration

Set these in the server environment:

| Variable | Default | Allowed | Meaning |
|----------|---------|---------|---------|
| `WALLET_CHALLENGE_TTL_SECONDS` | `300` | `60`–`900` | Challenge lifetime |
| `WALLET_CHALLENGE_CLOCK_SKEW_SECONDS` | `30` | `0`–`120` | Tolerated clock difference |

```bash
# WALLET_CHALLENGE_TTL_SECONDS=300
# WALLET_CHALLENGE_CLOCK_SKEW_SECONDS=30
```

Values must be whole numbers. An unset or empty variable uses the default. A
non-numeric, decimal, negative or out-of-range value makes challenge issuance
and consumption throw an error naming the variable (the nonce endpoint answers
`500 Failed to generate nonce` and logs the detail); an unsafe value is never
used silently.

In Redis the key lives for TTL + clock skew + 60 seconds, so for a while after
use a replay is reported as `CHALLENGE_ALREADY_USED` rather than
`CHALLENGE_NOT_FOUND`.

### Validation rules

With `now` the server time and `skew` the clock tolerance, checks run in this
order:

1. No stored record → `CHALLENGE_NOT_FOUND`.
2. Record already marked used → `CHALLENGE_ALREADY_USED`.
3. Text is not `v2`, or its timestamps differ from the stored ones →
   `CHALLENGE_INVALID`.
4. `issuedAt > now + skew` → `CHALLENGE_FUTURE_DATED`.
5. `now > expiresAt + skew` → `CHALLENGE_EXPIRED`.

Both limits are inclusive: a challenge is still accepted exactly at
`expiresAt + skew`. Every consumption marks the record used, so an expired or
future-dated challenge cannot be retried either.

### Atomic one-time use

- **Redis:** a single Lua script (`EVAL`) reads the record and, if it is not
  used, rewrites it with `used: true` keeping its expiry (`KEEPTTL`), then
  returns the previous value. It runs as one step inside Redis, so two
  concurrent requests with the same challenge yield at most one session.
  `KEEPTTL` requires Redis 6.0 or newer.
- **In memory:** the record is read and marked in the same tick, with no
  `await` in between.

The routes that still call `consumeNonce()` (room deletion,
`/api/auth/verify-ownership`) get the same atomic consumption and checks:
`consumeNonce()` wraps `consumeChallenge()` and returns `null` on any failure.

### Error codes

`POST /api/auth/wallet-login` answers 401 with `{ error, code }`:

| Code | Message |
|------|---------|
| `CHALLENGE_NOT_FOUND` | `Nonce not found or expired. Request a new nonce.` |
| `CHALLENGE_EXPIRED` | `Challenge expired. Request a new nonce.` |
| `CHALLENGE_FUTURE_DATED` | `Challenge is not valid yet. Check your clock and request a new nonce.` |
| `CHALLENGE_ALREADY_USED` | `Challenge already used. Request a new nonce.` |
| `CHALLENGE_INVALID` | `Invalid challenge. Request a new nonce.` |
| `SIGNATURE_INVALID` | `Signature verification failed. Wallet ownership not proved.` |

The signature is always verified against the stored challenge.

### Migration

Wallets need no change: they sign the returned `nonce` string as-is, whatever
its format. A challenge issued before the deploy (old `anonchat:<ms>:<uuid>`
format) is rejected with `CHALLENGE_INVALID`; the client requests a new nonce
and signs again.

## Security notes

- Challenges are stored in Redis (or in-memory fallback) and consumed
  atomically on use to prevent replay attacks.
- Signatures are verified with `@stellar/stellar-sdk` Ed25519 verification.
- Session auth alone is insufficient for sensitive actions; wallet signature is
  always required.
- The signed wallet must match the authenticated user's profile wallet address.
