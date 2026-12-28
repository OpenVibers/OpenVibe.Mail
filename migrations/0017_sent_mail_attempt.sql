-- phase: expand
-- A keyed agent reply (mail.agent.reply with idempotency_key) is claimed before anything is dispatched for it.
-- `attempt` names the one request holding that claim, so only that request can settle a refusal; a request whose
-- claim went stale and was taken over can no longer release its successor's claim. `uncertain` marks a reply the
-- transport took but never confirmed (a lost acknowledgment, or a request that died while dispatching): it may have
-- gone out, so a retry with the same key never sends it again. Rows without a key leave both at their defaults.
ALTER TABLE mail_sent_mail ADD COLUMN IF NOT EXISTS attempt text;
ALTER TABLE mail_sent_mail ADD COLUMN IF NOT EXISTS uncertain boolean NOT NULL DEFAULT false;
