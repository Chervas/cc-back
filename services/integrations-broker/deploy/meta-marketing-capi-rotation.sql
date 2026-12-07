BEGIN IMMEDIATE;

CREATE TABLE IF NOT EXISTS meta_marketing_capi_rotations (
  source_version_digest TEXT PRIMARY KEY,
  candidate_version_id TEXT NOT NULL UNIQUE,
  state TEXT NOT NULL CHECK (state IN ('requested', 'staged')),
  requested_at INTEGER NOT NULL,
  staged_at INTEGER,
  expires_at INTEGER
) STRICT;

COMMIT;
