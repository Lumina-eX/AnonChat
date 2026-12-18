# Group Invitation Analytics API

Aggregate invitation statistics for a group. Requires migration `scripts/025_invitation_analytics.sql` and `SUPABASE_SERVICE_ROLE_KEY` in the server environment.

## Request

`GET /api/groups/{groupId}/invite/analytics`

The caller must be signed in and be the group owner, a multisig co-owner or a moderator.

| Query parameter | Default | Maximum | Meaning |
| --- | --- | --- | --- |
| `days` | 30 | 90 | Length of the time range, ending now |
| `page` | 1 | 100000 | Page of the `codes` list |
| `limit` | 50 | 100 | Codes per page |

Invalid values use the default. Values above the maximum are lowered to it.

## Response

```json
{
  "groupId": "room_123",
  "timeRange": {
    "from": "2026-11-18T00:00:00.000Z",
    "to": "2026-12-18T00:00:00.000Z",
    "days": 30
  },
  "statistics": {
    "totalAttempts": 4,
    "successfulJoins": 3,
    "rejectedAttempts": 1,
    "failedAttempts": 0,
    "conversionRate": 0.75
  },
  "codes": [
    {
      "inviteRef": "9f2c4e1ab03d7781",
      "status": "active",
      "createdAt": "2026-12-01T00:00:00+00:00",
      "totalAttempts": 4,
      "successfulJoins": 3,
      "rejectedAttempts": 1,
      "failedAttempts": 0,
      "conversionRate": 0.75
    }
  ],
  "pagination": { "page": 1, "limit": 50, "total": 1, "hasMore": false }
}
```

- `statistics` covers every code in the range, whichever page is requested.
- `conversionRate` is `successfulJoins / totalAttempts`, from 0 to 1. It is 0 when there are no attempts.
- `codes` lists codes with at least one attempt in the range, most used first.
- `inviteRef` identifies a code without revealing it, because an invite code grants access to the group. It is the first 16 hex characters of the code's SHA-256 digest.
- `status` is the code's current state: `active`, `inactive` (replaced by a newer code), `expired`, `exhausted` (usage limit reached) or `deleted`. `createdAt` is `null` for deleted codes.

| Error status | Meaning |
| --- | --- |
| 401 | Not signed in |
| 403 | Not an owner or moderator. Uses the standard group role response. |
| 404 | Group not found |
| 500 | The statistics could not be loaded |

## What is counted

`POST /api/groups/join` and `POST /api/rooms/join` record these outcomes when an invite code is used:

| Situation | Outcome |
| --- | --- |
| User joins the group | `joined` |
| Code is expired, inactive or has reached its usage limit | `rejected` |
| Server or database error | `failed` |
| Code never existed or was deleted | Not recorded, because it belongs to no group |
| User is already a member | Not recorded |
| Joining by group ID, without a code | Not recorded |

Events recorded before a code was deleted stay in the statistics. Deleting a group deletes its events.

Recording is best effort. If it fails, the error is logged and the join continues, so counts can be slightly low after an outage.

## Idempotency

Clients can send an `Idempotency-Key` header with either join request. Use a new random value for each attempt and repeat it on retries. Keys are scoped to the user and the code.

- Repeated events with the same key count once.
- If a failed or rejected attempt succeeds on retry, it becomes one successful join.
- A recorded join never changes back to a failure.

Without the header, attempts by the same user with the same code in one five-minute clock window count once. A retry that crosses a window boundary can count twice, so clients that retry should send the header.

The header only affects analytics. It does not replay the original join response.

## Privacy and retention

Each raw event stores five fields:

| Field | Purpose |
| --- | --- |
| `event_key` | SHA-256 digest of the user ID, code and idempotency key. Used only to remove duplicates. |
| `room_id` | Group the event belongs to |
| `invite_ref` | One-way reference for per-code totals |
| `outcome` | `joined`, `rejected` or `failed` |
| `occurred_at` | Time-range filtering and retention |

User IDs, wallet addresses, IP addresses, user agents, message content and raw invite codes are not stored in these events. `event_key` is pseudonymous rather than anonymous: someone who already has the database, the user ID and the code could recompute a key made without the header.

Raw events are kept for **90 days**, then deleted by the `/api/ephemeral/cron` job. No long-term summary is kept, so statistics never go back further than 90 days. Database backups expire on their own schedule.

Clients cannot read or write the events table. Only the server's `service_role` can.
