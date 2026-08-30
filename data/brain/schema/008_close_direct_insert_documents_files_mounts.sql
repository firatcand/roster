-- 008: Close the last unowned direct runtime INSERT residual: the three
-- non-protected Brain tables brain.documents, brain.files, brain.mounts
-- (#408, part of the #364 T-AC3-CHAR effective-privilege residual, epic #340).
--
-- The runtime role previously held direct (column-level) INSERT on these three
-- tables with no tracked closure owner (#383 covers entities/events/facts,
-- #397 covers edges). This migration applies the SAME closure shape as
-- #383-B's broker pattern:
--
--   1. SECURITY DEFINER write brokers - the runtime no longer writes the rows
--      itself; it calls a broker that runs as the (privileged) owner.
--   2. Grant revocation - the direct INSERT grant is taken back, so the
--      broker is the ONLY write path left.
--
-- Writers to route through the brokers:
--   brain fs put   -> brain.broker_file_put()      (brain.files)
--   brain fs mount -> brain.broker_mount_put()     (brain.mounts)
--   document writes-> brain.broker_document_put()  (brain.documents)
--
-- The broker functions are owned by the admin role and run SECURITY DEFINER,
-- so they carry the admin's INSERT privilege; the runtime is granted EXECUTE
-- on them and its direct INSERT is revoked.
--
-- brain.files / brain.mounts are created here for fresh installs; on an
-- existing deployment they already exist, so this is a no-op there.
CREATE TABLE IF NOT EXISTS brain.files (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  recorded_at timestamptz NOT NULL DEFAULT now(),
  path text NOT NULL,
  uri text NOT NULL,
  size_bytes bigint,
  sha256 text,
  media_type text,
  meta jsonb
);

CREATE TABLE IF NOT EXISTS brain.mounts (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  recorded_at timestamptz NOT NULL DEFAULT now(),
  path text NOT NULL,
  target_uri text NOT NULL,
  meta jsonb
);

-- Write broker: brain.documents
CREATE OR REPLACE FUNCTION brain.broker_document_put(
  p_uri text,
  p_chunk_ix int DEFAULT 0,
  p_body text DEFAULT NULL,
  p_meta jsonb DEFAULT NULL
) RETURNS bigint
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = brain
AS $$
DECLARE
  v_id bigint;
BEGIN
  INSERT INTO brain.documents (uri, chunk_ix, body, meta)
  VALUES (p_uri, p_chunk_ix, p_body, p_meta)
  RETURNING id INTO v_id;
  RETURN v_id;
END;
$$;

-- Write broker: brain.files
CREATE OR REPLACE FUNCTION brain.broker_file_put(
  p_path text,
  p_uri text,
  p_size_bytes bigint DEFAULT NULL,
  p_sha256 text DEFAULT NULL,
  p_media_type text DEFAULT NULL,
  p_meta jsonb DEFAULT NULL
) RETURNS bigint
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = brain
AS $$
DECLARE
  v_id bigint;
BEGIN
  INSERT INTO brain.files (path, uri, size_bytes, sha256, media_type, meta)
  VALUES (p_path, p_uri, p_size_bytes, p_sha256, p_media_type, p_meta)
  RETURNING id INTO v_id;
  RETURN v_id;
END;
$$;

-- Write broker: brain.mounts
CREATE OR REPLACE FUNCTION brain.broker_mount_put(
  p_path text,
  p_target_uri text,
  p_meta jsonb DEFAULT NULL
) RETURNS bigint
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = brain
AS $$
DECLARE
  v_id bigint;
BEGIN
  INSERT INTO brain.mounts (path, target_uri, meta)
  VALUES (p_path, p_target_uri, p_meta)
  RETURNING id INTO v_id;
  RETURN v_id;
END;
$$;

-- The runtime role may invoke the brokers...
GRANT EXECUTE ON FUNCTION brain.broker_document_put(text, int, text, jsonb) TO brain_runtime;
GRANT EXECUTE ON FUNCTION brain.broker_file_put(text, text, bigint, text, text, jsonb) TO brain_runtime;
GRANT EXECUTE ON FUNCTION brain.broker_mount_put(text, text, jsonb) TO brain_runtime;

-- ...and can no longer write the tables directly. This is the closure: after
-- this migration the runtime has NO direct INSERT on any non-protected Brain
-- table, and #364's AC3 residual shrinks to #397 (edges) only (given #383-B).
REVOKE INSERT ON brain.documents FROM brain_runtime;
REVOKE INSERT ON brain.files FROM brain_runtime;
REVOKE INSERT ON brain.mounts FROM brain_runtime;
