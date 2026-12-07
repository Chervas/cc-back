BEGIN IMMEDIATE;

CREATE TABLE IF NOT EXISTS meta_marketing_capi_switches (
  sequence INTEGER PRIMARY KEY,
  destination_digest TEXT NOT NULL,
  authority_digest TEXT NOT NULL,
  previous_version_id TEXT NOT NULL,
  candidate_version_id TEXT NOT NULL UNIQUE,
  grant_digest TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('switching', 'active', 'confirmed', 'revoking', 'retired')),
  switched_at INTEGER,
  receipt_request_id TEXT,
  retired_at INTEGER,
  UNIQUE (destination_digest, previous_version_id)
) STRICT;

COMMIT;
