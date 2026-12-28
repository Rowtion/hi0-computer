-- Hi0 Artifacts Public Share Edge Metadata (Cloudflare D1)
-- Run via: cf d1 migrations apply hi0-share-meta --remote

CREATE TABLE IF NOT EXISTS shared_artifacts (
  slug TEXT PRIMARY KEY NOT NULL,
  artifact_id TEXT NOT NULL,
  owner_hash TEXT NOT NULL,
  title TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  current_version INTEGER NOT NULL DEFAULT 1,
  libs_version TEXT NOT NULL DEFAULT 'v1',
  file_count INTEGER NOT NULL DEFAULT 1,
  total_bytes INTEGER NOT NULL DEFAULT 0,
  has_reference INTEGER NOT NULL DEFAULT 0,
  has_thumb INTEGER NOT NULL DEFAULT 0,
  visibility TEXT NOT NULL DEFAULT 'unlisted',
  abuse_state TEXT NOT NULL DEFAULT 'active',
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_shared_artifacts_owner
  ON shared_artifacts (owner_hash, updated_at DESC);

CREATE INDEX IF NOT EXISTS idx_shared_artifacts_artifact_owner
  ON shared_artifacts (artifact_id, owner_hash);

CREATE TABLE IF NOT EXISTS share_rate_limits (
  owner_hash TEXT NOT NULL,
  day_bucket TEXT NOT NULL,
  publish_count INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (owner_hash, day_bucket)
);

CREATE TABLE IF NOT EXISTS share_reports (
  id TEXT PRIMARY KEY NOT NULL,
  slug TEXT NOT NULL,
  reason TEXT NOT NULL,
  reporter_ip_hash TEXT NOT NULL,
  created_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_share_reports_slug
  ON share_reports (slug, created_at DESC);
