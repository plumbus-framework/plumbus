-- @plumbus/auth (first release after 0.3.2): fair eviction for the login-transaction cap.
-- Additive and nullable: existing rows (NULL bucket) each count as their own bucket.
ALTER TABLE auth_login_transactions ADD COLUMN IF NOT EXISTS client_bucket text;

CREATE INDEX IF NOT EXISTS auth_login_transactions_client_bucket_created_idx
  ON auth_login_transactions (client_bucket, created_at);
