-- HAW-70 correction: the overflow headroom guard was not safe under concurrent
-- same-scope writers.
--
-- THE DEFECT, which is an exact-contract boundary and not a normal-scale
-- concern. `20261130190300`'s guard counts the scope's pending appends and
-- refuses when `source_revision` leaves no room for them. Two concurrent
-- transactions appending to the SAME scope each see only their own append --
-- the other's is uncommitted and invisible -- so at revision MAX-1 both count
-- one, both find exactly one unit of room, both pass, and both commit. The
-- effective revision is then MAX+1 and overflows when the view is read or the
-- fold runs. Sequential witnesses cannot see this.
--
-- THE FIX IS A RESERVE, NOT A LOCK. Serialising the guard would mean taking a
-- per-scope lock inside a source statement, which is exactly the authority/
-- source lock inversion the whole append design exists to avoid: a transaction
-- holding that lock while reaching for another source row reintroduces the
-- multi-statement cycle. Instead the guard refuses while 2^20 units of
-- headroom remain. The number of same-scope appends that can be in flight at
-- once is bounded by the number of concurrent transactions, which is orders of
-- magnitude below that, so an under-count by the invisible-append race cannot
-- reach the boundary.
--
-- This is STRICTLY MORE conservative than before: every revision the previous
-- guard refused is still refused, and the refusal now begins earlier. The
-- detection point does not move -- it is still the SOURCE transaction, still
-- 22003 -- so the existing overflow controls keep meaning what they say.
--
-- No live data is repaired, no counter is reset, and no cadence changes.
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '15s';

-- The reserve, as a function so the witness asserts against the same value the
-- guard uses rather than a transcription of it.
CREATE FUNCTION public.tenant_health_fold_headroom_reserve()
RETURNS bigint
LANGUAGE sql
IMMUTABLE
SET search_path = pg_catalog
AS $$ SELECT 1048576::bigint $$;

CREATE OR REPLACE FUNCTION public.tenant_health_assert_fold_headroom()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog
SET row_security = off
AS $$
BEGIN
  IF EXISTS (
    SELECT 1
      FROM (SELECT DISTINCT organization_id, customer_tenant_id FROM appended_rows) AS appended
      JOIN public.tenant_health_source_authorities AS authority
        ON authority.organization_id = appended.organization_id
       AND authority.customer_tenant_id = appended.customer_tenant_id
     WHERE authority.source_revision > 9223372036854775807::bigint
       - public.tenant_health_fold_headroom_reserve()
       - (SELECT count(*) FROM public.tenant_health_source_invalidations AS pending
           WHERE pending.organization_id = appended.organization_id
             AND pending.customer_tenant_id = appended.customer_tenant_id)
  ) THEN
    -- The same error and SQLSTATE as the row-updating bodies raised, so the
    -- existing overflow controls are unchanged by this correction.
    RAISE EXCEPTION 'TENANT_HEALTH_SOURCE_REVISION_OVERFLOW' USING ERRCODE = '22003';
  END IF;
  RETURN NULL;
END;
$$;

REVOKE ALL ON FUNCTION public.tenant_health_fold_headroom_reserve() FROM PUBLIC;
REVOKE ALL ON FUNCTION public.tenant_health_assert_fold_headroom() FROM PUBLIC;
DO $$
DECLARE
  guarded text[] := ARRAY[
    'public.tenant_health_fold_headroom_reserve()',
    'public.tenant_health_assert_fold_headroom()'];
  target text;
  role_name text;
BEGIN
  FOREACH target IN ARRAY guarded LOOP
    FOREACH role_name IN ARRAY ARRAY['anon', 'authenticated'] LOOP
      IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = role_name) THEN
        EXECUTE format('REVOKE ALL ON FUNCTION %s FROM %I', target, role_name);
      END IF;
    END LOOP;
  END LOOP;
END $$;
COMMIT;
