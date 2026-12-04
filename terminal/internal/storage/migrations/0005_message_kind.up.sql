-- 0005_message_kind.sql — marked messages.
--
-- kind is '' for ordinary messages, 'summary' for a context-compaction
-- summary (the model's history restarts from the latest one) and 'notice'
-- for status lines shown to the user but never sent to the model.

ALTER TABLE messages ADD COLUMN kind TEXT NOT NULL DEFAULT '';
