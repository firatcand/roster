-- #383 (AC-2, AC-7): close the semantic write path.
--
-- 1. Every table where a semantic write is actually RECORDED gains an immutable
--    structured-record citation column: entities, facts, events, and
--    entity_merges (005:3-11 is where a merge lands, 008:144 inserts it).
-- 2. One BEFORE INSERT trigger, brain.require_structured_record_citation(),
--    refuses a NULL or non-`structured-record` citation for EVERY ordinary DML
--    writer including the owner. It is deliberately insert-only:
--    brain.refresh_canonical's UPDATE over the predecessor closure (008:71-73)
--    runs on every merge and touches legacy rows whose citation is NULL, so a
--    CHECK — which is re-evaluated on any UPDATE — would break every merge on an
--    upgraded Brain.
-- 3. Three cited SECURITY DEFINER brokers replace the runtime role's raw INSERT
--    on entities/facts/events and the uncited 3-arg merge broker.
-- 4. entities/facts/events/entity_merges are registered runtime-protected, which
--    makes applyGrants withhold INSERT structurally and permanently, and the
--    upgrade window is closed for EVERY registered role in one DO block.
--
-- brain.edges is deliberately untouched: `roster brain link` stays uncited and
-- edge citation ships in #397, which registers edges here and adds a fifth
-- `…_require_citation` trigger following this exact template.
--
-- Deliberately NOT in this migration (each line is a superseded design, listed
-- so a reviewer can diff intent): no brain.structured_record_versions projection
-- table, no maintenance trigger on brain.source_versions, no backfill statement,
-- no source_kind immutability trigger (brain.guard_logical_source_update at
-- 011:328-347 already makes it immutable), and no NOT VALID CHECK constraints
-- (making the columns NOT NULL is #363's, after #384 backfills lineage).

-- --- citation columns ---------------------------------------------------------

-- brain.source_versions.source_version_id is that table's primary key (011:57),
-- and its rows are immutable and undeletable (source_versions_immutable /
-- source_versions_no_truncate, 011:448-454) — which is exactly what "cite an
-- IMMUTABLE structured-record source version" means. The FK adds referential
-- permanence on top; it is never the diagnostic path (see RBC02 below).
ALTER TABLE brain.entities ADD COLUMN source_version_id text
  REFERENCES brain.source_versions(source_version_id);
ALTER TABLE brain.facts ADD COLUMN source_version_id text
  REFERENCES brain.source_versions(source_version_id);
ALTER TABLE brain.events ADD COLUMN source_version_id text
  REFERENCES brain.source_versions(source_version_id);
ALTER TABLE brain.entity_merges ADD COLUMN source_version_id text
  REFERENCES brain.source_versions(source_version_id);

-- --- the citation gate ---------------------------------------------------------

CREATE OR REPLACE FUNCTION brain.require_structured_record_citation()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, brain, pg_temp
AS $fn$
DECLARE
  v_kind text;
BEGIN
  -- Three DISTINCT stable SQLSTATEs, applying 013's RBE01..RBE04 broker
  -- precedent to citations: a shared 23514 made 'missing', 'unknown-version' and
  -- 'not-structured-record' indistinguishable to the TypeScript layer. Existence
  -- is decided HERE, never left to fall through to the FK: under READ COMMITTED
  -- a concurrently committed wrong-kind version could otherwise arrive between
  -- the trigger's check and the FK's and evade the kind check.
  IF NEW.source_version_id IS NULL THEN
    RAISE EXCEPTION '%.% requires an immutable structured-record citation',
      TG_TABLE_SCHEMA, TG_TABLE_NAME USING ERRCODE = 'RBC01';
  END IF;
  SELECT s.source_kind INTO v_kind
    FROM brain.source_versions v
    JOIN brain.logical_sources s ON s.source_id = v.source_id
   WHERE v.source_version_id = NEW.source_version_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'citation % is not a known source version',
      NEW.source_version_id USING ERRCODE = 'RBC02';
  END IF;
  IF v_kind <> 'structured-record' THEN
    RAISE EXCEPTION 'citation % is not a structured-record source version',
      NEW.source_version_id USING ERRCODE = 'RBC03';
  END IF;
  RETURN NEW;
END;
$fn$;

REVOKE EXECUTE ON FUNCTION brain.require_structured_record_citation() FROM PUBLIC;

CREATE TRIGGER entities_require_citation
  BEFORE INSERT ON brain.entities
  FOR EACH ROW EXECUTE FUNCTION brain.require_structured_record_citation();

CREATE TRIGGER facts_require_citation
  BEFORE INSERT ON brain.facts
  FOR EACH ROW EXECUTE FUNCTION brain.require_structured_record_citation();

CREATE TRIGGER events_require_citation
  BEFORE INSERT ON brain.events
  FOR EACH ROW EXECUTE FUNCTION brain.require_structured_record_citation();

CREATE TRIGGER entity_merges_require_citation
  BEFORE INSERT ON brain.entity_merges
  FOR EACH ROW EXECUTE FUNCTION brain.require_structured_record_citation();

-- --- cited brokers -------------------------------------------------------------

-- The broker guard repeats the trigger's three-way discrimination with the same
-- SELECT … INTO + NOT FOUND shape: the trigger is the invariant, the guard is the
-- earlier diagnostic in the same taxonomy.

CREATE FUNCTION brain.save_entity_cited(
  p_kind text,
  p_slug text,
  p_title text,
  p_fields jsonb,
  p_source text,
  p_confidence numeric,
  p_actor text,
  p_source_version_id text
)
RETURNS TABLE (entity_id bigint, created boolean, fact_ids bigint[])
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, brain, pg_temp
AS $fn$
DECLARE
  v_kind text;
  v_entity_id bigint;
  v_created boolean := false;
  v_fact_ids bigint[] := ARRAY[]::bigint[];
  v_field jsonb;
  v_fact_id bigint;
BEGIN
  IF p_source_version_id IS NULL THEN
    RAISE EXCEPTION 'citation is required' USING ERRCODE = 'RBC01';
  END IF;
  SELECT s.source_kind INTO v_kind
    FROM brain.source_versions v
    JOIN brain.logical_sources s ON s.source_id = v.source_id
   WHERE v.source_version_id = p_source_version_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'citation % is not a known source version', p_source_version_id
      USING ERRCODE = 'RBC02';
  END IF;
  IF v_kind <> 'structured-record' THEN
    RAISE EXCEPTION 'citation % is not a structured-record source version', p_source_version_id
      USING ERRCODE = 'RBC03';
  END IF;

  IF p_kind IS NULL OR p_slug IS NULL THEN
    RAISE EXCEPTION 'save requires both a kind and a slug';
  END IF;
  IF p_fields IS NULL OR jsonb_typeof(p_fields) <> 'array' THEN
    RAISE EXCEPTION 'save requires a JSON array of fields';
  END IF;

  -- ON CONFLICT DO NOTHING + re-SELECT reproduces the shipped resolveOrCreateEntity
  -- semantics exactly (save.ts:33-49): a concurrent creator wins and this call
  -- reports created = false against the winner's id.
  INSERT INTO brain.entities (kind, slug, title, source_version_id)
       VALUES (p_kind, p_slug, p_title, p_source_version_id)
  ON CONFLICT (kind, slug) DO NOTHING
    RETURNING id INTO v_entity_id;
  IF v_entity_id IS NULL THEN
    SELECT e.id INTO v_entity_id
      FROM brain.entities e
     WHERE e.kind = p_kind AND e.slug = p_slug;
    IF v_entity_id IS NULL THEN
      RAISE EXCEPTION 'entity %/% not found after upsert', p_kind, p_slug;
    END IF;
  ELSE
    v_created := true;
  END IF;

  -- jsonb array order is preserved, so the returned fact ids stay in field order.
  FOR v_field IN SELECT value FROM jsonb_array_elements(p_fields) LOOP
    INSERT INTO brain.facts (entity_id, key, value, source, confidence, actor, source_version_id)
         VALUES (
           v_entity_id,
           v_field->>'key',
           COALESCE(v_field->'value', 'null'::jsonb),
           p_source,
           p_confidence,
           p_actor,
           p_source_version_id
         )
      RETURNING id INTO v_fact_id;
    v_fact_ids := v_fact_ids || v_fact_id;
  END LOOP;

  RETURN QUERY SELECT v_entity_id, v_created, v_fact_ids;
END;
$fn$;

REVOKE EXECUTE ON FUNCTION brain.save_entity_cited(text, text, text, jsonb, text, numeric, text, text) FROM PUBLIC;

CREATE FUNCTION brain.append_event_cited(
  p_entity_id bigint,
  p_kind text,
  p_payload jsonb,
  p_actor text,
  p_source_version_id text
)
RETURNS bigint
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, brain, pg_temp
AS $fn$
DECLARE
  v_kind text;
  v_event_id bigint;
BEGIN
  IF p_source_version_id IS NULL THEN
    RAISE EXCEPTION 'citation is required' USING ERRCODE = 'RBC01';
  END IF;
  SELECT s.source_kind INTO v_kind
    FROM brain.source_versions v
    JOIN brain.logical_sources s ON s.source_id = v.source_id
   WHERE v.source_version_id = p_source_version_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'citation % is not a known source version', p_source_version_id
      USING ERRCODE = 'RBC02';
  END IF;
  IF v_kind <> 'structured-record' THEN
    RAISE EXCEPTION 'citation % is not a structured-record source version', p_source_version_id
      USING ERRCODE = 'RBC03';
  END IF;

  IF p_kind IS NULL THEN
    RAISE EXCEPTION 'an event requires a kind';
  END IF;

  INSERT INTO brain.events (entity_id, kind, payload, actor, source_version_id)
       VALUES (p_entity_id, p_kind, COALESCE(p_payload, 'null'::jsonb), p_actor, p_source_version_id)
    RETURNING id INTO v_event_id;
  RETURN v_event_id;
END;
$fn$;

REVOKE EXECUTE ON FUNCTION brain.append_event_cited(bigint, text, jsonb, text, text) FROM PUBLIC;

-- 008:88-166's body verbatim plus the citation guard and the citation column on
-- the entity_merges INSERT: the advisory lock, the same-kind check, the recursive
-- cycle guard, the alias inserts, and the refresh_canonical call are unchanged.
CREATE FUNCTION brain.merge_entities_cited(
  p_from bigint,
  p_into bigint,
  p_actor text,
  p_source_version_id text
)
RETURNS TABLE (merge_id bigint, aliases_added integer, canonical_id bigint)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, brain, pg_temp
AS $fn$
DECLARE
  v_kind text;
  v_reaches boolean;
  v_merge_id bigint;
  v_aliases integer := 0;
  v_from_kind text;
  v_into_kind text;
  v_from_slug text;
  v_from_title text;
BEGIN
  IF p_source_version_id IS NULL THEN
    RAISE EXCEPTION 'citation is required' USING ERRCODE = 'RBC01';
  END IF;
  SELECT s.source_kind INTO v_kind
    FROM brain.source_versions v
    JOIN brain.logical_sources s ON s.source_id = v.source_id
   WHERE v.source_version_id = p_source_version_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'citation % is not a known source version', p_source_version_id
      USING ERRCODE = 'RBC02';
  END IF;
  IF v_kind <> 'structured-record' THEN
    RAISE EXCEPTION 'citation % is not a structured-record source version', p_source_version_id
      USING ERRCODE = 'RBC03';
  END IF;

  IF p_from IS NULL OR p_into IS NULL THEN
    RAISE EXCEPTION 'merge requires both entity ids';
  END IF;
  IF p_from = p_into THEN
    RAISE EXCEPTION 'cannot merge an entity into itself';
  END IF;

  SELECT kind INTO v_from_kind FROM brain.entities WHERE id = p_from;
  SELECT kind INTO v_into_kind FROM brain.entities WHERE id = p_into;
  IF v_from_kind IS NULL OR v_into_kind IS NULL THEN
    RAISE EXCEPTION 'merge target entity not found';
  END IF;
  IF v_from_kind <> v_into_kind THEN
    RAISE EXCEPTION 'cannot merge entities of different kinds (% vs %)', v_from_kind, v_into_kind;
  END IF;

  PERFORM pg_advisory_xact_lock(8135140);

  WITH RECURSIVE chain AS (
    SELECT p_into AS node, 0 AS depth
    UNION ALL
    SELECT m.into_id, c.depth + 1
      FROM chain c
      JOIN LATERAL (
        SELECT into_id FROM brain.entity_merges
         WHERE from_id = c.node ORDER BY id DESC LIMIT 1
      ) m ON true
     WHERE c.depth < 10000
  )
  SELECT bool_or(node = p_from) INTO v_reaches FROM chain;
  IF v_reaches THEN
    RAISE EXCEPTION 'merge would create a cycle';
  END IF;

  INSERT INTO brain.entity_merges (from_id, into_id, actor, source_version_id)
       VALUES (p_from, p_into, p_actor, p_source_version_id)
    RETURNING id INTO v_merge_id;

  SELECT slug, title INTO v_from_slug, v_from_title
    FROM brain.entities WHERE id = p_from;

  IF v_from_slug IS NOT NULL AND length(v_from_slug) > 0 THEN
    INSERT INTO brain.entity_aliases (entity_id, alias, source, actor)
         VALUES (p_into, v_from_slug, 'merge', p_actor);
    v_aliases := v_aliases + 1;
  END IF;
  IF v_from_title IS NOT NULL AND length(v_from_title) > 0 THEN
    INSERT INTO brain.entity_aliases (entity_id, alias, source, actor)
         VALUES (p_into, v_from_title, 'merge', p_actor);
    v_aliases := v_aliases + 1;
  END IF;

  PERFORM brain.refresh_canonical(p_from);

  RETURN QUERY SELECT v_merge_id, v_aliases, brain.canonical_id(p_from);
END;
$fn$;

REVOKE EXECUTE ON FUNCTION brain.merge_entities_cited(bigint, bigint, text, text) FROM PUBLIC;

-- The uncited 3-arg broker is REMOVED, not merely ungranted: applyGrants's
-- to_regprocedure guard (roles.ts:309-316) then no-ops and the grant is replaced
-- by the 4-arg one.
DROP FUNCTION brain.merge_entities(bigint, bigint, text);

-- --- withhold raw semantic INSERT ---------------------------------------------

-- applyGrants grants SELECT BEFORE the protected-table `continue` (roles.ts:366-371),
-- so a registered table keeps SELECT and loses INSERT automatically, forever —
-- runtime_protected_tables rows are immutable and undeletable (011:420-426).
INSERT INTO brain_meta.runtime_protected_tables (table_name) VALUES
  ('entities'),
  ('facts'),
  ('events'),
  ('entity_merges');

-- applyGrants only ever touches the ONE role it is handed, so close the upgrade
-- window for EVERY registered role atomically with this migration (the 008:189-203
-- pattern, including its JOIN pg_roles so a stale registry row for a since-dropped
-- role cannot abort the upgrade). brain.create_table is the DDL broker whose role
-- grant #383 PR A deleted; this reaches the Brains that never re-init.
-- brain.entities_set_canonical() is 008's BEFORE INSERT trigger function and is
-- the one brain routine that never received a PUBLIC revoke. PostgreSQL checks
-- EXECUTE on a trigger function at CREATE TRIGGER time, never at fire time, so
-- revoking it changes no behaviour — it only stops every role with USAGE on the
-- schema (including stale, unregistered ones) from calling it directly, which is
-- what makes "no brain function is PUBLIC-executable" a uniform, doctor-checkable
-- invariant rather than one with a grandfathered exception.
REVOKE EXECUTE ON FUNCTION brain.entities_set_canonical() FROM PUBLIC;

DO $$
DECLARE r text;
BEGIN
  EXECUTE 'REVOKE INSERT ON brain.entities, brain.facts, brain.events FROM PUBLIC';
  EXECUTE 'REVOKE EXECUTE ON FUNCTION brain.create_table(text, jsonb) FROM PUBLIC';
  FOR r IN SELECT rr.rolname FROM brain_meta.runtime_roles rr
             JOIN pg_roles pr ON pr.rolname = rr.rolname LOOP
    EXECUTE format('REVOKE INSERT ON brain.entities, brain.facts, brain.events FROM %I', r);
    EXECUTE format('REVOKE EXECUTE ON FUNCTION brain.create_table(text, jsonb) FROM %I', r);
  END LOOP;
END $$;
