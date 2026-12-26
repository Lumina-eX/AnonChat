# Message reporting and review API

Reports are scoped to a room/group. Requests require an authenticated Supabase
session. A reporter must have an active `room_members` entry and the message
must belong to the requested group and still be available under both ephemeral
and retention expiry rules.

## Submit a report

`POST /api/groups/{groupId}/reports`

```json
{
  "message_id": "00000000-0000-4000-8000-000000000001",
  "reason": "This message contains targeted harassment."
}
```

The trimmed reason must be 10–1,000 Unicode characters. An inaccessible,
missing, expired, or cross-group message returns `404` so the endpoint does not
reveal whether another group's message exists. Invalid input returns `400`.
An active duplicate report by the same user for the same message returns
`409`. The database partial unique index enforces this under concurrent
submissions. A new report may be submitted after an earlier one is resolved or
dismissed.

A successful request returns `201` with the report ID, group ID, message ID,
reason, and `open` status. The reporter's user ID is stored privately but is
not included in the response.

## List reports

`GET /api/groups/{groupId}/reports?status=open&limit=50&offset=0`

Only group owners and moderators may list reports. `status` is optional and
must be `open`, `in_review`, `resolved`, or `dismissed`. `limit` defaults to 50
and is capped at 100. Reports are ordered newest first with an ID tie-breaker.

The response contains report reason/status/timestamps, available message
content and creation time, and status history (`from_status`, `to_status`,
`created_at`). It omits the reporter and reviewer user IDs. If a message has
been deleted, has expired, or is not visible under the message-access policy,
its UUID remains on the report and `message` is `null`; message content is
never copied into report storage and cannot outlive message retention.

## Change report status

`PATCH /api/groups/{groupId}/reports/{reportId}`

```json
{ "status": "in_review" }
```

Only group owners and moderators may change status. Supported transitions are:

| Current status | Allowed next status |
| --- | --- |
| `open` | `in_review`, `dismissed` |
| `in_review` | `resolved`, `dismissed` |
| `resolved` | none |
| `dismissed` | none |

Invalid input returns `400`; a disallowed or stale transition returns `409`.
The transition is locked and checked in a database function, which updates the
report and appends an audit event atomically. Each event stores the reviewer
user ID, previous/next status, and timestamp. The API omits reviewer identity
from responses.

## Deletion and privacy

Message deletion does not delete the report: its message UUID and reason remain
for moderation history, but no message content is retained. The list endpoint
returns `message: null` when the message is deleted or no longer available due
to expiry. Deleting a group cascades to its reports and status events. Deleting
a reporter's account anonymizes the reporter reference; deleting a reviewer's
account anonymizes the corresponding audit actor.

Report and status-event tables use row-level security. Only group owners and
moderators can read them; active group members can submit reports through the
authenticated database function. Direct report inserts and updates are
disabled. Status changes must go through the audited transition function. The
report reason is user-provided text; it is returned to its submitter and
visible to authorized reviewers.
