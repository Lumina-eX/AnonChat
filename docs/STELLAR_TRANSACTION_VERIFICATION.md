# Stellar transaction verification

The server verifies transactions against the configured Horizon endpoint before
marking group metadata anchors or audit events verified. A transaction hash by
itself is never accepted as proof.

## Verification API

`POST /api/stellar/transactions/verify` requires an authenticated user who can
read the referenced group action. Request a metadata anchor with:

```json
{
  "transactionHash": "<64-character-hex-hash>",
  "groupId": "<group-id>"
}
```

For an audit event, include its persisted event ID:

```json
{
  "transactionHash": "<64-character-hex-hash>",
  "groupId": "<group-id>",
  "groupActionEventId": "<event-uuid>"
}
```

The server loads the expected metadata hash or audit-event record from the
database. Clients cannot supply a trusted memo or transaction-operation result.
Successful verification returns HTTP `200`; a transaction not yet indexed by
Horizon returns `202`; a retryable Horizon failure returns `503`; and a
definitive transaction/action mismatch returns `422`.

The response distinguishes `successful`, `failed`, `pending`, `unverifiable`,
and `invalid`. It includes the configured network, ledger and close time,
transaction success, retryability, and individual validation checks. Horizon
response bodies and signing secrets are not returned.

## Validation

The service checks the Horizon root's `network_passphrase` against
`STELLAR_NETWORK` before accepting transaction data. This prevents a Testnet
transaction from satisfying a Mainnet check, and vice versa. It then verifies
the requested hash, successful result, ledger inclusion, and the expected
server-signed operation: one native XLM self-payment of `0.0000001`.

New metadata-anchor memos commit to the group ID and stored metadata hash.
Audit-event memos commit to the group ID, event ID, and persisted event
metadata hash. The verifier derives these memo values server-side and compares
them with the on-chain text memo. Legacy group-only memos are not sufficient
to verify an action-specific anchor.

## Retry and audit recovery

Verification performs up to three Horizon attempts with bounded exponential
backoff and jitter for timeouts, rate limits, and transient server/network
errors. A missing transaction is `pending`; temporary retrieval failures and
network/configuration mismatches are `unverifiable`, never successful.

After correcting a temporary Horizon or configuration problem, repeat the same
verification request with the same transaction and action. The service uses a
stable key for the network/hash/action, increments its attempt count, and
updates the latest result atomically. The append-only event table records each
distinct outcome only once; repeating an identical result does not add a
duplicate event. The submission endpoint leaves unverified transactions in
`confirming` and returns HTTP `202` rather than transitioning them to
`confirmed`.

Verification snapshots and outcome events are written using the Supabase
`service_role`; authenticated users have read access only under the existing
group verification policy. Apply
[`scripts/026_stellar_transaction_audit_verification.sql`](../scripts/026_stellar_transaction_audit_verification.sql)
after the Stellar transaction verification, group audit, and retry migrations.
