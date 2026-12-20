-- MEDIA-US-303/305。只读，不调用业务函数。以实际日志表区分 030 改名前后的库。
-- mixed 或 missing 时不猜测目标表，停止升级并核对基线。
WITH logs AS (
  SELECT to_regclass('public.rxdb_change') AS legacy_log, to_regclass('public.rx_change') AS current_log
), detected AS (
  SELECT CASE WHEN legacy_log IS NOT NULL AND current_log IS NOT NULL THEN 'mixed'
              WHEN legacy_log IS NOT NULL THEN 'legacy'
              WHEN current_log IS NOT NULL THEN 'current'
              ELSE 'missing' END AS layout,
         CASE WHEN current_log IS NULL AND legacy_log IS NOT NULL THEN 'rxdb_'
              WHEN legacy_log IS NULL AND current_log IS NOT NULL THEN 'rx_' END AS prefix
  FROM logs
), objects AS (
  SELECT layout, prefix,
         CASE WHEN layout IN ('legacy','current') THEN to_regclass('public.' || prefix || 'change') END AS log_table,
         CASE WHEN layout IN ('legacy','current') THEN to_regprocedure('public.' || prefix || 'backend_id()') END AS identity_rpc
  FROM detected
)
SELECT
  obj_description(to_regnamespace('media_private'), 'pg_namespace') AS app_schema,
  layout,
  to_regclass('public.media_sync_records') AS sync_records,
  to_regclass('public.media_file_records') AS file_records,
  log_table::text AS change_log,
  to_regclass('public.' || prefix || 'backend') AS identity_table,
  identity_rpc::text AS identity_rpc,
  has_function_privilege('authenticated', identity_rpc::oid, 'EXECUTE') AS can_execute,
  to_regprocedure('public.' || prefix || 'caller_buckets()') AS buckets_rpc,
  (SELECT relrowsecurity FROM pg_class WHERE oid = log_table) AS log_rls,
  ARRAY(
    SELECT attname FROM pg_attribute
    WHERE attrelid = log_table AND attnum > 0 AND NOT attisdropped ORDER BY attnum
  ) AS log_columns,
  ARRAY(
    SELECT polname FROM pg_policy WHERE polrelid = log_table ORDER BY polname
  ) AS log_policies,
  ARRAY(
    SELECT tgname FROM pg_trigger WHERE tgrelid = log_table AND NOT tgisinternal ORDER BY tgname
  ) AS log_triggers,
  ARRAY(
    SELECT p.oid::regprocedure::text FROM pg_proc p
    WHERE p.pronamespace = 'public'::regnamespace
      AND p.proname = ANY (ARRAY(
        SELECT prefix || suffix FROM unnest(ARRAY[
          'server_version', 'rotate_backend_id', 'pull_changes', 'mutations',
          'caller_buckets', 'caller_grants', 'entity_sync_info', 'entity_sync_infos',
          'pending_change_counts', 'bucket_snapshot_point', 'pull_bucket_snapshot',
          'pull_bucket_changes'
        ]) AS names(suffix)
      )) ORDER BY 1
  ) AS sync_functions
FROM objects;
