# Message edit history

When you edit one of your messages, AnonChat keeps the previous text. You can open a read-only list of every version of your own edited messages. Other members only see an "Edited" label.

## What the migration stores

`scripts/026_message_revisions.sql` adds:

- **`public.message_revisions`**: one row per replaced text.
  - `message_id`: the message. Rows are deleted with the message (`on delete cascade`).
  - `version`: 1 for the original text, 2 for the next one, and so on. `(message_id, version)` is unique.
  - `content`: the text that was replaced, stored as it was (HTML-escaped, like `messages.content`).
  - `version_created_at`: when that text became the message's content.
  - `replaced_at`: when it was replaced.
- **`messages.revision_count`**: how many revisions are stored. The chat uses it to decide whether to offer the history.
- **A `BEFORE UPDATE` trigger on `messages`** (`capture_message_revision`). When `content` changes, it saves the old text and increases `revision_count` in the same transaction. When `content` does not change, it keeps `revision_count` as it was, so a client cannot fake the counter.
- **A `BEFORE INSERT` trigger on `messages`** (`reset_message_revision_count`). It starts every new message at `revision_count = 0`, whatever the client sends.

`PUT /api/messages` is unchanged: the trigger covers it and any other edit path.

Messages edited before the migration have no stored versions. The dialog says so.

## Who can see it

- Only the **author** of a message can read its revisions (RLS `select` policy on `message_revisions`).
- Nobody can insert, update, delete or truncate revisions directly: clients only have `SELECT`. The trigger is the only writer.
- The API also requires the author to still be an active member of the room.

## API

`GET /api/messages/{messageId}/revisions`

| Status | When |
|---|---|
| 200 | Your own message, and you are an active member of its room |
| 401 | Not signed in |
| 403 | Someone else's message, or you are not (or no longer) a member of the room |
| 404 | The message does not exist or has expired |
| 500 | Database error: `{ "error": "Failed to load message history" }` |

A 200 response has `Cache-Control: no-store` and this shape. `revisions` is ordered oldest first and does not include the current text:

```json
{
  "messageId": "…",
  "current": { "content": "…", "editedAt": "ISO or null", "createdAt": "ISO" },
  "revisions": [
    { "version": 1, "content": "…", "createdAt": "ISO", "replacedAt": "ISO" }
  ]
}
```

## In the chat

- Edited messages show "Edited" next to the time. Hover it to see when.
- On your own messages with stored revisions, open the history from the "History" button in the message toolbar, or from "View edit history" in the message's context menu.
- The dialog lists every version oldest first and marks the current one. It is a bottom sheet on mobile and a centered dialog on larger screens.

## Applying the migration

1. Open the Supabase SQL editor for the project.
2. Paste and run `scripts/026_message_revisions.sql`. It can be run more than once.
3. Check it:

   ```sql
   select count(*) from public.message_revisions;           -- table exists
   select revision_count from public.messages limit 1;      -- column exists
   select tgname from pg_trigger
   where tgname in ('capture_message_revision', 'reset_message_revision_count');
   ```
