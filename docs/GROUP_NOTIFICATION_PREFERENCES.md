# Per-Group Notification Preferences

Notification mute preferences are stored per authenticated user and group in
`group_notification_preferences`. A missing row means notifications are on;
`muted_until = NULL` means muted indefinitely, and a timestamp means muted
until that instant. Expired timestamps are treated as unmuted by both the
notification service and chat UI. Muting never hides a group or its messages.

The group settings panel supports 1-hour, 8-hour, 24-hour, and indefinite mutes,
as well as unmuting. Changes are saved through
`PATCH /api/groups/{id}/notification-preferences`; the response updates the
sidebar immediately. `GET` on the same route loads the saved preference.
Preference reads and writes are scoped to the authenticated user, and private
group access is checked before changing settings.

The central in-app notification service checks the recipient's preference
before persisting or dispatching a group notification. A failed preference
lookup fails closed rather than delivering a possibly muted notification.
This applies to the application's persisted in-app and WebSocket notifications.
It also suppresses the direct group-removal notification while preserving the
membership operation itself.
Browser push notifications are not supported and are not simulated.

Apply the database migration `scripts/026_group_notification_preferences.sql`
before deploying the API and UI changes.
