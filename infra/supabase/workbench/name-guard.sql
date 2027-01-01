-- 协作工作台要独占这几个名字：rx_team、admin_private、rx_caller_grants() 和协作包放在 public 里的表、视图、函数。
-- 数据库里已经有别的应用在用时不安装。只看得到数据库里的使用；别的应用的浏览器直接调用要由平台侧确认（MEDIA-US-009 AC20）。
DO $name_guard$
DECLARE
  -- 协作包放在 public 里的全部名字：前 19 个是表和视图，其余是函数。由测试与它的 install-baseline-host.json 比对
  c_names constant text[] := ARRAY['admin_audit', 'admin_audit_events', 'admin_candidates', 'admin_changes', 'admin_comments', 'admin_commits',
    'admin_invitations', 'admin_members', 'admin_notifications', 'admin_prs', 'admin_receipts', 'admin_reviews', 'admin_schemas',
    'admin_task_comparisons', 'admin_tasks', 'admin_threads', 'admin_workspace_versions', 'admin_workspaces', 'rx_team_refs',
    'admin_audit_page', 'admin_branch_overview', 'admin_commit_change_counts', 'admin_commit_changes', 'admin_commit_history',
    'admin_commit_lineage', 'admin_commit_path_page', 'admin_invitation_preview', 'admin_notice_page', 'admin_pr_page',
    'admin_review_inbox', 'admin_shared_records', 'admin_task_page', 'rx_team_broadcast', 'rx_team_commit_page',
    'rx_team_invitation_accept', 'rx_team_invitation_decline', 'rx_team_invitation_preview', 'rx_team_invitation_revoke',
    'rx_team_invitations', 'rx_team_invite', 'rx_team_leave', 'rx_team_members', 'rx_team_set_permissions'];
  -- 协作包安装的第一步就写这条注释，装到一半失败以后重跑也认得出是自己的
  v_ours boolean := pg_catalog.obj_description(pg_catalog.to_regnamespace('admin_private')::oid, 'pg_namespace')
    IS NOT DISTINCT FROM 'aiao admin collaboration: installed in host mode';
  v_grants text := (
    SELECT p.prosrc FROM pg_catalog.pg_proc p WHERE p.oid = pg_catalog.to_regprocedure('public.rx_caller_grants()')
  );
  v_conflicts text;
BEGIN
  SELECT pg_catalog.string_agg(c.name, E'\n  - ' ORDER BY c.name) INTO v_conflicts FROM (
    SELECT '模式 ' || n.nspname AS name FROM pg_catalog.pg_namespace n
      WHERE NOT v_ours AND n.nspname IN ('rx_team', 'admin_private')
    UNION ALL
    SELECT 'public.' || o.name FROM (
        SELECT c.relname::text FROM pg_catalog.pg_class c
          WHERE c.relnamespace = 'public'::regnamespace AND c.relkind IN ('r', 'p', 'v', 'm', 'f')
        UNION
        SELECT p.proname::text FROM pg_catalog.pg_proc p WHERE p.pronamespace = 'public'::regnamespace
      ) o(name)
      WHERE NOT v_ours AND o.name = ANY (c_names)
    UNION ALL
    -- 协作包自己不会留下叫这个名字的表，装过以后也要查
    SELECT 'public.' || c.relname || '（协作包装到一半会停下）' FROM pg_catalog.pg_class c
      WHERE c.relnamespace = 'public'::regnamespace AND c.relname = 'shared_records' AND c.relkind IN ('r', 'p')
    UNION ALL
    -- 客户端能执行的 rx_team_ 函数也一样
    SELECT '函数 ' || p.oid::regprocedure::text || '（客户端能执行，协作包装到一半会停下）' FROM pg_catalog.pg_proc p
      WHERE p.pronamespace = 'public'::regnamespace AND pg_catalog.left(p.proname, 8) = 'rx_team_' AND p.proname <> ALL (c_names)
        AND (pg_catalog.has_function_privilege('anon', p.oid, 'EXECUTE')
          OR pg_catalog.has_function_privilege('authenticated', p.oid, 'EXECUTE'))
    UNION ALL
    SELECT 'public.rx_caller_grants() 不是平台默认，也不是协作包的版本'
      WHERE v_grants IS NOT NULL AND pg_catalog.strpos(v_grants, 'admin_private.host_admits_caller()') = 0
        AND pg_catalog.btrim(pg_catalog.regexp_replace(v_grants, '\s+', ' ', 'g')) <>
          'SELECT ''user:'' || auth.uid()::text, ARRAY[''read'', ''edit'']::text[] WHERE auth.uid() IS NOT NULL'
    UNION ALL
    SELECT '函数 ' || p.oid::regprocedure::text
      FROM pg_catalog.pg_proc p JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace
      WHERE n.nspname NOT IN ('pg_catalog', 'information_schema', 'rx_team', 'admin_private', 'media_private')
        AND NOT (n.nspname = 'public' AND (p.proname ~ '^(rx|media)_' OR p.proname = ANY (c_names)))
        -- SQL 标准写法（BEGIN ATOMIC）的函数体不在 prosrc 里
        AND pg_catalog.concat_ws(' ', p.prosrc, pg_catalog.pg_get_function_sqlbody(p.oid)) ~ '\m(rx_caller_grants|rx_caller_scopes|rx_team)\M'
    UNION ALL
    SELECT '策略 ' || p.policyname || ' on ' || p.schemaname || '.' || p.tablename FROM pg_catalog.pg_policies p
      WHERE p.schemaname NOT IN ('rx_team', 'admin_private', 'media_private')
        -- 看策略挂在哪张表上，不看策略叫什么：平台的策略名别的应用也会用
        AND NOT (p.schemaname = 'public' AND (p.tablename ~ '^(rx|media)_' OR p.tablename = ANY (c_names)))
        -- 协作包自己的两条
        AND NOT (p.schemaname = 'realtime' AND p.policyname IN ('rx_team_receive', 'rx_team_presence'))
        AND pg_catalog.concat_ws(' ', p.qual, p.with_check) ~ '\m(rx_caller_grants|rx_caller_scopes|rx_team)\M'
    UNION ALL
    SELECT '视图 ' || c.oid::regclass::text
      FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
      WHERE c.relkind IN ('v', 'm')
        AND n.nspname NOT IN ('pg_catalog', 'information_schema', 'rx_team', 'admin_private', 'media_private')
        AND NOT (n.nspname = 'public' AND (c.relname ~ '^(rx|media)_' OR c.relname = ANY (c_names)))
        AND pg_catalog.pg_get_viewdef(c.oid) ~ '\m(rx_caller_grants|rx_caller_scopes|rx_team)\M'
  ) c;
  IF v_conflicts IS NOT NULL THEN
    RAISE EXCEPTION '数据库里已经有别的应用在用工作台的名字，不安装：%', E'\n  - ' || v_conflicts USING ERRCODE = '55000';
  END IF;
END
$name_guard$;

-- 联合部署里媒体还要独占 public 里的同步表和 rx:changes 频道：迁移 003、031 和 media-sso.sql 只让媒体的账号用，
-- 别的应用也在用的话，它的用户会读不到变更、收不到通知。独立部署的数据库只有媒体自己，不查。
-- 平台自己的函数（platform_registry 里的和 public.platform_*）会读同步表做监控和恢复，不算占用；工作台的名字上面那段已经查过。
DO $sync_guard$
DECLARE
  c_synced constant text[] := ARRAY['media_sync_records', 'media_prompt_templates', 'media_provider_policies', 'media_platform_models'];
  c_tables constant text[] := ARRAY['rx_backend', 'rx_branch', 'rx_branch_owner', 'rx_change', 'rx_change_before_rebuild',
    'rx_change_history', 'rx_change_pending', 'rx_push_client', 'rx_push_receipt', 'rx_sync_entity'];
  -- 同步 SQL 装进 public 的全部函数，升级会换回媒体的写法。这三份名单由测试和装好的库比对
  c_functions constant text[] := ARRAY['rx_assert_push_integrity', 'rx_assert_snapshot_filter_columns', 'rx_backend_id', 'rx_batch_delete',
    'rx_batch_update', 'rx_batch_update_rows', 'rx_batch_upsert', 'rx_branch_snapshots', 'rx_bucket_snapshot_point', 'rx_caller_buckets',
    'rx_caller_can_edit', 'rx_caller_can_edit_default', 'rx_caller_grants', 'rx_caller_scopes', 'rx_change_broadcast',
    'rx_change_fingerprint', 'rx_change_serialize_append', 'rx_check_rls', 'rx_claim_branch', 'rx_compare_pushed_rows', 'rx_edit_time',
    'rx_enable_sync_for_branch', 'rx_enable_sync_for_table', 'rx_entity_history', 'rx_entity_sync_info', 'rx_entity_sync_infos',
    'rx_excluded_rows', 'rx_execute_batch_update', 'rx_existing_ids', 'rx_finish_push', 'rx_hidden_columns', 'rx_id_array_type',
    'rx_index_columns', 'rx_insert_branch_changes', 'rx_is_follow_up_change', 'rx_jsonb_matches_filter', 'rx_jsonb_matches_rule',
    'rx_jsonb_pick', 'rx_kept_change_logs', 'rx_known_changes', 'rx_known_row', 'rx_log_change_trigger', 'rx_log_row_change', 'rx_mark_utc',
    'rx_merge_pending_changes', 'rx_mutations', 'rx_mutations_apply_group', 'rx_mutations_apply_groups', 'rx_mutations_deferred_columns',
    'rx_mutations_depends_on', 'rx_mutations_fill_deferred', 'rx_mutations_reconcile', 'rx_mutations_replay_group', 'rx_old_values_differ',
    'rx_order_by_needs', 'rx_order_pending_changes', 'rx_pending_change_counts', 'rx_pull_bucket_changes', 'rx_pull_bucket_snapshot',
    'rx_pull_changes', 'rx_push_owner', 'rx_push_requests', 'rx_record_change_history', 'rx_removed_in_push', 'rx_rotate_backend_id',
    'rx_selectable_columns', 'rx_selectable_row_expression', 'rx_server_protocol', 'rx_server_version', 'rx_strip_bucket_change_payload',
    'rx_sync_exchange', 'rx_synced_entity', 'rx_text_numbers', 'rx_time_columns', 'rx_unique_values', 'rx_unsent_groups',
    'rx_update_timestamp_trigger', 'rx_utc_time', 'rx_walk_needs', 'rx_wanted_row', 'rx_write_changes'];
  -- 0.1.0 去掉的函数。升级之前先查一遍名字，那时它还在旧库里，不能当成别的应用
  c_retired constant text[] := ARRAY['rx_insert_changes'];
  -- 同步 SQL、媒体和工作台自己在同步表、实时消息上的策略
  -- rx_change_read_own_void 是平台 0.1.0 的退回脚本建的：退回以后要装得上旧版，再升级也先查这里
  c_policies constant text[] := ARRAY['media_config_changes', 'media_config_changes_scope', 'media_main_branch', 'media_owned_changes',
    'media_sso_realtime', 'media_sso_session', 'media_sync_record_scope', 'rx_backend_read', 'rx_branch_read', 'rx_change_read_by_bucket',
    'rx_change_read_own_void', 'rx_changes_receive', 'rx_team_presence', 'rx_team_receive'];
  -- rx_caller_grants 归上面那段查。频道只算 rx:changes 和它下面的，名字只是开头相同的是别人的
  c_usage constant text := '\m(' || pg_catalog.array_to_string(c_tables || c_retired || pg_catalog.array_remove(c_functions, 'rx_caller_grants'), '|')
    || ')\M|(?<![[:alnum:]_:-])rx:changes(?![[:alnum:]_-])';
  v_conflicts text;
BEGIN
  IF pg_catalog.to_regclass('platform_registry.apps') IS NULL THEN
    RETURN;
  END IF;
  SELECT pg_catalog.string_agg(c.name, E'\n  - ' ORDER BY c.name) INTO v_conflicts FROM (
    SELECT '表 ' || r.oid::regclass::text || '（登记了同步）' AS name
      FROM pg_catalog.pg_trigger t JOIN pg_catalog.pg_class r ON r.oid = t.tgrelid
      WHERE t.tgparentid = 0 AND t.tgfoid = pg_catalog.to_regprocedure('public.rx_log_change_trigger()')
        AND NOT (r.relnamespace = 'public'::regnamespace AND r.relname = ANY (c_synced))
    UNION ALL
    SELECT '触发器 ' || t.tgname || ' on ' || r.oid::regclass::text
      FROM pg_catalog.pg_trigger t JOIN pg_catalog.pg_class r ON r.oid = t.tgrelid JOIN pg_catalog.pg_proc p ON p.oid = t.tgfoid
      WHERE NOT t.tgisinternal AND r.relnamespace = 'public'::regnamespace AND r.relname = ANY (c_tables)
        -- 媒体自己核对推送的触发器，函数在 media_private 里
        AND NOT (p.pronamespace = 'public'::regnamespace AND p.proname = ANY (c_functions || 'update_updated_at_column'::text))
        AND p.pronamespace IS DISTINCT FROM pg_catalog.to_regnamespace('media_private')::oid
    UNION ALL
    SELECT '策略 ' || p.policyname || ' on ' || p.schemaname || '.' || p.tablename FROM pg_catalog.pg_policies p
      WHERE (p.schemaname = 'public' AND p.tablename = ANY (c_tables) OR pg_catalog.concat_ws(' ', p.qual, p.with_check) ~ c_usage)
        AND NOT (p.policyname = ANY (c_policies)
          AND (p.schemaname = 'public' AND p.tablename = ANY (c_tables) OR p.schemaname = 'realtime' AND p.tablename = 'messages'))
    UNION ALL
    SELECT '函数 ' || p.oid::regprocedure::text
      FROM pg_catalog.pg_proc p JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace
      WHERE n.nspname !~ '^pg_' AND n.nspname NOT IN ('information_schema', 'rx_team', 'admin_private', 'media_private')
        AND n.nspname <> 'platform_registry'
        AND NOT (n.nspname = 'public' AND (p.proname ~ '^(platform|rx_team)_' OR p.proname = ANY (c_functions || c_retired)))
        AND pg_catalog.concat_ws(' ', p.prosrc, pg_catalog.pg_get_function_sqlbody(p.oid)) ~ c_usage
    UNION ALL
    SELECT '视图 ' || c.oid::regclass::text
      FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
      WHERE c.relkind IN ('v', 'm') AND n.nspname !~ '^pg_'
        AND n.nspname NOT IN ('information_schema', 'rx_team', 'admin_private', 'media_private')
        AND NOT (n.nspname = 'public' AND c.relname = 'rx_team_refs')
        AND pg_catalog.pg_get_viewdef(c.oid) ~ c_usage
  ) c;
  IF v_conflicts IS NOT NULL THEN
    RAISE EXCEPTION '数据库里已经有别的应用在用媒体的同步表或变更频道，不安装：%', E'\n  - ' || v_conflicts USING ERRCODE = '55000';
  END IF;
END
$sync_guard$;
