-- Build without blocking message writes, then remove the now-redundant
-- room/time index. Run this file outside a transaction (CONCURRENTLY requires it).
CREATE INDEX CONCURRENTLY IF NOT EXISTS messages_room_created_at_id_history_idx
  ON public.messages (room_id, created_at DESC, id DESC);

DROP INDEX CONCURRENTLY IF EXISTS public.messages_room_id_created_at_idx;

-- Roll back by recreating the previous index before dropping this one:
-- CREATE INDEX CONCURRENTLY messages_room_id_created_at_idx
--   ON public.messages (room_id, created_at DESC);
-- DROP INDEX CONCURRENTLY messages_room_created_at_id_history_idx;
