BEGIN;

-- 安装之后的核对：有一条不对就报错，命令服务不能启动。每条说明写清楚哪里不对。
-- 单独执行这个文件也行，不改任何数据：试读试写都在里层事务里做完再退掉。

-- 协作包放在 public 里的表和视图。按名字认，不按前缀：联合部署的库里别的应用也可能有 admin_ 开头的表
CREATE OR REPLACE FUNCTION media_private.workbench_relations()
RETURNS text[] LANGUAGE sql IMMUTABLE SET search_path = '' AS $$
  SELECT ARRAY['admin_audit', 'admin_audit_events', 'admin_candidates', 'admin_changes', 'admin_comments', 'admin_commits',
    'admin_invitations', 'admin_members', 'admin_notifications', 'admin_prs', 'admin_receipts', 'admin_reviews',
    'admin_schemas', 'admin_task_comparisons', 'admin_tasks', 'admin_threads', 'admin_workspace_versions',
    'admin_workspaces', 'rx_team_refs']::text[];
$$;
REVOKE ALL ON FUNCTION media_private.workbench_relations() FROM PUBLIC, anon, authenticated, service_role;

-- 光看定义和授权就能查出来的部分。命令服务每次启动都用自己的角色先查一遍，有问题就不启动；
-- 它没有属主的口令，也不该有，所以这个函数以属主身份执行，只把问题说明交给它。
-- 放在 admin_private：命令服务的角色本来就能用这个模式，不必再放开 media_private。
CREATE OR REPLACE FUNCTION admin_private.media_startup_problems()
RETURNS SETOF text LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = '' AS $$
BEGIN
  -- 一、媒体改过的权限函数还是媒体版本。重放平台 SQL 会把它们换回默认
  RETURN QUERY
    SELECT f.signature || ' 不是媒体版本' FROM (VALUES
      ('admin_private.host_admits_caller()', 'auth.uid() IS NULL OR media_private.console_access()'),
      ('admin_private.caller_verified()', 'admin_private.host_admits_caller()'),
      ('public.rx_caller_can_edit(text,text,jsonb)', 'media_private.owns_workspace('),
      ('public.rx_enable_sync_for_branch(jsonb)', 'media_private.account_enabled()'),
      ('public.rx_change_broadcast()', 'COALESCE(inserted.bucket, ''user:'' || auth.uid()::text)'),
      ('media_private.console_role()', 'rx_team.members')
    ) AS f(signature, marker)
    WHERE NOT EXISTS (SELECT 1 FROM pg_catalog.pg_proc p WHERE p.oid = pg_catalog.to_regprocedure(f.signature)
      AND pg_catalog.strpos(p.prosrc, f.marker) > 0);
  -- 这几个函数在两种部署里各有一版。联合部署漏跑 media-sso.sql 时会停在关闭的默认版本，这里说明缺了哪个
  RETURN QUERY
    SELECT f.signature || ' 不是这种部署的版本' FROM (VALUES
      ('media_private.console_access()', 'media_private.account_enabled()', 'media_private.sso_permission('),
      ('media_private.console_accounts()', 'auth.users', 'media_private.sso_media_user('),
      ('media_private.console_admits(uuid)', 'media_private.sso_binding', 'media_private.sso_media_user('),
      ('media_private.console_administrator(uuid)', 'media_admin_memberships', 'media_private.sso_media_user('),
      ('public.media_admin_authorized(uuid)', 'media_admin_memberships', 'media_private.workbench')
    ) AS f(signature, standalone, joint)
    WHERE NOT EXISTS (SELECT 1 FROM pg_catalog.pg_proc p WHERE p.oid = pg_catalog.to_regprocedure(f.signature)
      AND pg_catalog.strpos(p.prosrc, CASE WHEN pg_catalog.to_regclass('media_private.sso_binding') IS NULL
        THEN f.standalone ELSE f.joint END) > 0);
  -- 授权函数用协作包的：平台默认只给个人分区，成员读不到工作台
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_proc p WHERE p.oid = pg_catalog.to_regprocedure('public.rx_caller_grants()')
      AND pg_catalog.strpos(p.prosrc, 'admin_private.host_admits_caller()') > 0) THEN
    RETURN NEXT 'public.rx_caller_grants() 不是协作包的版本，成员读不到工作台';
  END IF;
  -- 协作包靠这条注释认出自己装在产品的库里。认不出时，邮箱没验证的账号会拿不到个人分区，作品和草稿同步不了
  IF pg_catalog.obj_description(pg_catalog.to_regnamespace('admin_private')::oid, 'pg_namespace')
      IS DISTINCT FROM 'aiao admin collaboration: installed in host mode' THEN
    RETURN NEXT 'admin_private 的注释被改了，邮箱没验证的账号会同步不了作品和草稿';
  END IF;
  RETURN QUERY
    SELECT 'rx_caller_grants() 没有对 ' || r.role || ' 开放，云同步会失败'
    FROM pg_catalog.unnest(ARRAY['anon', 'authenticated']) AS r(role)
    WHERE NOT pg_catalog.has_function_privilege(r.role, 'public.rx_caller_grants()', 'EXECUTE');

  -- 二、触发器都在，对普通会话生效
  RETURN QUERY
    SELECT '触发器 ' || t.name || ' 不在或没有生效' FROM (VALUES
      ('media_members_guard', 'rx_team.members', 'media_private.guard_member_write()'),
      ('media_invitations_guard', 'rx_team.invitations', 'media_private.guard_invitation_write()'),
      ('media_members_sync', 'rx_team.members', 'media_private.sync_member()'),
      ('media_publish_on_merge', 'rx_team.trunk_commits', 'media_private.publish_on_merge()')
    ) AS t(name, relation, function)
    WHERE NOT EXISTS (SELECT 1 FROM pg_catalog.pg_trigger g WHERE g.tgname = t.name
      AND g.tgrelid = pg_catalog.to_regclass(t.relation) AND g.tgfoid = pg_catalog.to_regprocedure(t.function)
      AND g.tgenabled IN ('O', 'A'));

  -- 三、协作包的示例迁移没有装上：它们只放行购物车的写入，装上以后用户端的推送全部被拒。0.1.0 起协作包不带它们，旧包还带着。
  -- 看它们建在 admin_private 里的东西：public 里那几张表的名字，别的应用也会用
  RETURN QUERY
    SELECT '装上了协作包的示例迁移：' || o.name FROM (VALUES
      ('public.published_catalog_items', pg_catalog.to_regprocedure('admin_private.publish_catalog_item()')::oid),
      ('public.admin_orders', pg_catalog.to_regclass('admin_private.order_receipts')::oid),
      ('public.storefront_cart_items', pg_catalog.to_regclass('admin_private.cart_keys')::oid),
      ('public.storefront_my_orders', pg_catalog.to_regclass('admin_private.checkout_limits')::oid)
    ) AS o(name, own) WHERE o.own IS NOT NULL
    UNION ALL
    SELECT '同步日志上有协作包的触发器：' || g.tgname FROM pg_catalog.pg_trigger g
    WHERE g.tgrelid = 'public.rx_change'::regclass AND NOT g.tgisinternal AND g.tgname LIKE 'admin\_%';

  -- 四、客户端碰不到团队的表；只读视图也只能读。给整个 public 授权的平台 SQL 重放一次就会打开它们
  RETURN QUERY
    SELECT c.role || ' 能访问 rx_team' FROM pg_catalog.unnest(ARRAY['anon', 'authenticated', 'service_role']) AS c(role)
    WHERE pg_catalog.has_schema_privilege(c.role, 'rx_team', 'USAGE')
    UNION ALL
    SELECT r.role || ' 对 ' || n.nspname || '.' || c.relname || ' 有多余的权限'
    FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
      CROSS JOIN pg_catalog.unnest(ARRAY['anon', 'authenticated']) AS r(role)
    WHERE c.relkind IN ('r', 'v', 'm', 'p') AND (
      n.nspname IN ('rx_team', 'admin_private') OR n.nspname = 'public' AND c.relname = ANY (media_private.workbench_relations())
    ) AND (
      pg_catalog.has_table_privilege(r.role, c.oid, 'INSERT, UPDATE, DELETE, TRUNCATE')
      OR pg_catalog.has_any_column_privilege(r.role, c.oid, 'INSERT, UPDATE')
      OR (r.role = 'anon' OR n.nspname <> 'public') AND pg_catalog.has_any_column_privilege(r.role, c.oid, 'SELECT')
    );

  -- 五、命令服务的角色只有协作包给的那些权限。多出来的逐项指出
  RETURN QUERY
    WITH allowed(role, object, privileges) AS (VALUES
      ('admin_collaboration', 'admin_private', 'USAGE'),
      ('admin_collaboration', 'admin_private.broadcast(text, text, jsonb)', 'EXECUTE'),
      ('admin_collaboration', 'admin_private.candidate_meta', 'INSERT,SELECT'),
      ('admin_collaboration', 'admin_private.comments', 'INSERT,SELECT,UPDATE'),
      ('admin_collaboration', 'admin_private.media_startup_problems()', 'EXECUTE'),
      ('admin_collaboration', 'admin_private.member_usage', 'INSERT,SELECT,UPDATE'),
      ('admin_collaboration', 'admin_private.memberships', 'SELECT'),
      ('admin_collaboration', 'admin_private.notifications', 'INSERT,SELECT,UPDATE'),
      ('admin_collaboration', 'admin_private.operations', 'DELETE,INSERT,SELECT,UPDATE(at)'),
      ('admin_collaboration', 'admin_private.pull_meta', 'INSERT,SELECT,UPDATE(candidate_id),UPDATE(revision),UPDATE(subscribers)'),
      ('admin_collaboration', 'admin_private.review_meta', 'INSERT,SELECT'),
      ('admin_collaboration', 'admin_private.schema_meta', 'SELECT'),
      ('admin_collaboration', 'admin_private.task_comparisons', 'INSERT,SELECT'),
      ('admin_collaboration', 'admin_private.task_states', 'INSERT,SELECT,UPDATE(archived_at),UPDATE(changed_at),UPDATE(changed_by),'
        || 'UPDATE(deleted_at),UPDATE(name),UPDATE(owner_id),UPDATE(past_owners),UPDATE(revision),UPDATE(transfer_at),'
        || 'UPDATE(transfer_by),UPDATE(transfer_to),UPDATE(version_authors)'),
      ('admin_collaboration', 'admin_private.tasks', 'INSERT,SELECT'),
      ('admin_collaboration', 'admin_private.threads', 'INSERT,SELECT,UPDATE'),
      -- 没有 bootstrap_key：它能重新初始化工作台
      ('admin_collaboration', 'admin_private.workspaces',
        'SELECT(app_id),SELECT(initial_admin_id),SELECT(name),SELECT(quota_storage),SELECT(quota_versions),SELECT(team_id)'),
      ('admin_collaboration', 'public.admin_audit', 'INSERT'),
      ('admin_collaboration', 'public.admin_changes', 'INSERT'),
      ('admin_collaboration', 'public.admin_workspace_versions',
        'SELECT,UPDATE(audit_count),UPDATE(mainline_versions),UPDATE(revision),UPDATE(storage_bytes)'),
      ('rx_team_commands', 'rx_team', 'USAGE'),
      ('rx_team_commands', 'rx_team.commit_event(text, text)', 'EXECUTE'),
      ('rx_team_commands', 'rx_team.commit_writer(text, text)', 'EXECUTE'),
      ('rx_team_commands', 'rx_team.pull_event(text, text[], text[])', 'EXECUTE'),
      ('rx_team_commands', 'rx_team.pull_lock(text)', 'EXECUTE'),
      ('rx_team_commands', 'rx_team.pull_members(text, text[])', 'EXECUTE'),
      ('rx_team_commands', 'public.rx_team_broadcast(text, text, jsonb)', 'EXECUTE'),
      ('rx_team_commands', 'rx_team.audit', 'INSERT,SELECT'),
      ('rx_team_commands', 'rx_team.candidates', 'INSERT,SELECT'),
      ('rx_team_commands', 'rx_team.commit_changes', 'INSERT,SELECT'),
      ('rx_team_commands', 'rx_team.commit_operations', 'DELETE,INSERT,SELECT,UPDATE'),
      ('rx_team_commands', 'rx_team.commits', 'INSERT,SELECT'),
      ('rx_team_commands', 'rx_team.pull_operations', 'DELETE,INSERT,SELECT,UPDATE'),
      ('rx_team_commands', 'rx_team.pulls', 'INSERT,SELECT,UPDATE'),
      ('rx_team_commands', 'rx_team.records', 'DELETE,INSERT,SELECT,UPDATE'),
      ('rx_team_commands', 'rx_team.refs', 'INSERT,SELECT,UPDATE'),
      ('rx_team_commands', 'rx_team.reviews', 'INSERT,SELECT'),
      ('rx_team_commands', 'rx_team.schema_versions', 'INSERT,SELECT'),
      ('rx_team_commands', 'rx_team.trunk_commits', 'INSERT,SELECT'),
      ('rx_team_commands', 'rx_team.workbenches', 'INSERT,SELECT,UPDATE')
    ), granted AS (
      SELECT n.nspname::text AS object, n.nspacl AS acl, NULL::text AS col FROM pg_catalog.pg_namespace n
      UNION ALL
      SELECT n.nspname || '.' || c.relname, c.relacl, NULL
        FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
      UNION ALL
      SELECT n.nspname || '.' || c.relname, a.attacl, a.attname
        FROM pg_catalog.pg_attribute a JOIN pg_catalog.pg_class c ON c.oid = a.attrelid
          JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace WHERE a.attacl IS NOT NULL
      UNION ALL
      SELECT n.nspname || '.' || p.proname || '(' || pg_catalog.oidvectortypes(p.proargtypes) || ')', p.proacl, NULL
        FROM pg_catalog.pg_proc p JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace
    )
    SELECT r.rolname || ' 多了一项权限：' || g.object || ' ' || x.privilege
    FROM granted g CROSS JOIN LATERAL pg_catalog.aclexplode(g.acl) a
      JOIN pg_catalog.pg_roles r ON r.oid = a.grantee AND r.rolname IN ('admin_collaboration', 'rx_team_commands')
      CROSS JOIN LATERAL (SELECT a.privilege_type || coalesce('(' || g.col || ')', '')
        || CASE WHEN a.is_grantable THEN '（可转授）' ELSE '' END) AS x(privilege)
    WHERE NOT EXISTS (SELECT 1 FROM allowed w WHERE w.role = r.rolname AND w.object = g.object
      AND x.privilege = ANY (pg_catalog.string_to_array(w.privileges, ',')));
  RETURN QUERY
    SELECT m.rolname || ' 多加入了角色 ' || g.rolname
    FROM pg_catalog.pg_auth_members a JOIN pg_catalog.pg_roles m ON m.oid = a.member JOIN pg_catalog.pg_roles g ON g.oid = a.roleid
    WHERE m.rolname IN ('admin_collaboration', 'rx_team_commands')
      AND (m.rolname, g.rolname) <> ('admin_collaboration', 'rx_team_commands')
    UNION ALL
    SELECT r.rolname || ' 带有管理数据库或绕过行级安全的属性' FROM pg_catalog.pg_roles r
    WHERE r.rolname IN ('admin_collaboration', 'rx_team_commands')
      AND (r.rolsuper OR r.rolcreaterole OR r.rolcreatedb OR r.rolreplication OR r.rolbypassrls);
  -- 授给所有人的权限不在上面的清单里，单看产品自己的对象
  RETURN QUERY
    SELECT 'admin_collaboration 能访问 ' || n.nspname || '.' || c.relname
    FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
    WHERE c.relkind IN ('r', 'v', 'm', 'p') AND (n.nspname = 'media_private' OR n.nspname = 'public' AND c.relname LIKE 'media\_%')
      AND pg_catalog.has_any_column_privilege('admin_collaboration', c.oid, 'SELECT, INSERT, UPDATE')
    UNION ALL
    SELECT 'admin_collaboration 能执行 ' || p.oid::regprocedure::text
    FROM pg_catalog.pg_proc p JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname = 'public' AND p.proname ~ '^(media_|apply_media_|release_media_|rollback_media_)'
      AND pg_catalog.has_function_privilege('admin_collaboration', p.oid, 'EXECUTE');

  -- 六、安装、启用和发布用的函数只有属主能执行
  RETURN QUERY
    SELECT r.role || ' 能执行 ' || p.oid::regprocedure::text
    FROM pg_catalog.pg_proc p CROSS JOIN pg_catalog.unnest(ARRAY['anon', 'authenticated', 'service_role', 'admin_collaboration']) AS r(role)
    WHERE p.pronamespace = 'media_private'::regnamespace
      AND p.proname ~ '^(workbench_|publish_|sync_|set_administrator$|deploy_administrator$|console_|trunk_|public_template$|provider_)'
      AND pg_catalog.has_function_privilege(r.role, p.oid, 'EXECUTE');
  -- 供应商密钥和存着密钥的备份，只有属主读得到，也不对外同步
  RETURN QUERY
    SELECT r.role || ' 能访问 media_private.' || t.name
    FROM pg_catalog.unnest(ARRAY['provider_credentials', 'platform_configuration_backup']) AS t(name)
      CROSS JOIN pg_catalog.unnest(ARRAY['anon', 'authenticated', 'service_role', 'admin_collaboration']) AS r(role)
    WHERE pg_catalog.has_table_privilege(r.role, 'media_private.' || t.name, 'SELECT, INSERT, UPDATE, DELETE, TRUNCATE')
      OR pg_catalog.has_any_column_privilege(r.role, 'media_private.' || t.name, 'SELECT, INSERT, UPDATE')
    UNION ALL
    SELECT 'media_private.' || p.tablename || ' 在同步的发布里：' || p.pubname
    FROM pg_catalog.pg_publication_tables p
    WHERE p.schemaname = 'media_private' AND p.tablename IN ('provider_credentials', 'platform_configuration_backup');

  IF NOT EXISTS (SELECT 1 FROM media_private.workbench) THEN
    RETURN;
  END IF;

  -- 七、停写的函数和表，登录用户和服务角色都写不进去
  RETURN QUERY
    SELECT r.role || ' 还能执行 ' || f.signature
    FROM (VALUES
      ('public.media_admin_content_self(text,text,text,bigint,uuid,jsonb)', ARRAY['anon', 'authenticated']),
      ('public.release_media_template_commit(uuid)', ARRAY['anon', 'authenticated']),
      -- 上面两个只认登录账号，服务角色有执行权也过不了管理员检查
      ('public.media_admin_content(uuid,text,text,text,bigint,uuid,jsonb)', ARRAY['anon', 'authenticated', 'service_role']),
      ('public.media_trusted_membership(uuid,boolean,bigint,uuid)', ARRAY['anon', 'authenticated', 'service_role'])
    ) AS f(signature, roles) CROSS JOIN LATERAL pg_catalog.unnest(f.roles) AS r(role)
    WHERE pg_catalog.has_function_privilege(r.role, f.signature, 'EXECUTE')
    UNION ALL
    SELECT r.role || ' 还能写 ' || t.name
    FROM pg_catalog.unnest(ARRAY['public.media_public_content', 'public.media_content_drafts', 'public.media_admin_memberships']) AS t(name)
      CROSS JOIN pg_catalog.unnest(ARRAY['anon', 'authenticated', 'service_role']) AS r(role)
    WHERE pg_catalog.has_table_privilege(r.role, t.name, 'INSERT, UPDATE, DELETE, TRUNCATE')
      OR pg_catalog.has_any_column_privilege(r.role, t.name, 'INSERT, UPDATE');
  IF NOT EXISTS (SELECT 1 FROM media_private.workbench w WHERE 'platform-configuration' = ANY (w.kinds)) THEN
    RETURN;
  END IF;
  RETURN QUERY
    SELECT r.role || ' 还能执行 ' || f.signature
    FROM (VALUES
      ('public.media_admin_platform_configuration_self_write(bigint,uuid,jsonb,jsonb)', ARRAY['anon', 'authenticated']),
      ('public.media_admin_platform_configuration_self_write(bigint,uuid,jsonb)', ARRAY['anon', 'authenticated']),
      ('public.media_admin_platform_configuration(uuid,bigint,uuid,jsonb,jsonb)', ARRAY['anon', 'authenticated', 'service_role'])
    ) AS f(signature, roles) CROSS JOIN LATERAL pg_catalog.unnest(f.roles) AS r(role)
    WHERE pg_catalog.has_function_privilege(r.role, f.signature, 'EXECUTE')
    UNION ALL
    SELECT r.role || ' 还能写 public.media_platform_configuration'
    FROM pg_catalog.unnest(ARRAY['anon', 'authenticated', 'service_role']) AS r(role)
    WHERE pg_catalog.has_table_privilege(r.role, 'public.media_platform_configuration', 'INSERT, UPDATE, DELETE, TRUNCATE')
      OR pg_catalog.has_any_column_privilege(r.role, 'public.media_platform_configuration', 'INSERT, UPDATE');
END;
$$;
REVOKE ALL ON FUNCTION admin_private.media_startup_problems() FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION admin_private.media_startup_problems() TO admin_collaboration;

-- 全部核对，只有属主能执行：后半部分要换成别的账号试读试写。
CREATE OR REPLACE FUNCTION media_private.workbench_problems()
RETURNS SETOF text LANGUAGE plpgsql SET search_path = '' AS $$
DECLARE
  -- 协作包的读取函数，各写一次参数有效的调用：$1 是团队，$2 是应用，读不了时返回 NULL。由测试与它的 install-baseline-host.json 比对
  c_reads constant text[] := ARRAY['admin_audit_page($1, $2, NULL, 1)', 'admin_branch_overview($1, $2, NULL)',
    'admin_commit_change_counts($1, $2, NULL)', 'admin_commit_changes($1, $2, NULL)', 'admin_commit_history($1, $2, NULL, NULL, 1)',
    'admin_commit_lineage($1, $2, NULL)', 'admin_commit_path_page($1, $2, NULL, NULL, 1)', 'admin_notice_page($1, $2, NULL, 1)',
    'admin_pr_page($1, $2, NULL, 1)', 'admin_review_inbox($1, $2)', 'admin_shared_records($1, $2)',
    'admin_task_page($1, $2, '''', NULL, 1)'];
  v_workbench media_private.workbench;
  v_active boolean;
  v_merged boolean;
  v_team text;
  v_app text;
  v_probe uuid;
  v_record record;
  -- 换成别的角色以后就调不了那个函数了，先取出来
  v_relations text[] := media_private.workbench_relations();
  v_relation text;
  v_read text;
  v_readable boolean;
  v_visible text[] := '{}';
  v_scopes text[];
  v_count bigint;
BEGIN
  SELECT * INTO v_workbench FROM media_private.workbench;
  v_active := FOUND;
  v_team := coalesce(v_workbench.team_id, (SELECT min(t.team_id) FROM rx_team.teams t), 'none');
  v_app := coalesce(v_workbench.app_id, 'none');
  v_merged := v_active AND EXISTS (SELECT 1 FROM rx_team.trunk_commits t WHERE t.team_id = v_workbench.team_id
    AND t.app_id = v_workbench.app_id AND t.mainline_seq IS NOT NULL);

  RETURN QUERY SELECT p FROM admin_private.media_startup_problems() AS p;

  -- 八、邮箱没验证的账号（用一个不存在的来试）也有个人分区，而且只有它
  v_probe := pg_catalog.gen_random_uuid();
  PERFORM pg_catalog.set_config('request.jwt.claim.sub', v_probe::text, true);
  v_scopes := ARRAY(SELECT g.scope FROM public.rx_caller_grants() g);
  PERFORM pg_catalog.set_config('request.jwt.claim.sub', '', true);
  -- 准入函数放行没有登录账号的调用，访客要由「账号存在、邮箱已验证」这一条拦住
  IF admin_private.caller_verified() OR EXISTS (SELECT 1 FROM public.rx_caller_grants()) THEN
    RETURN NEXT '访客被当成了已验证的账号';
  END IF;
  IF v_scopes IS DISTINCT FROM ARRAY['user:' || v_probe] THEN
    RETURN NEXT '邮箱没验证的账号拿到的授权不对：' || pg_catalog.array_to_string(v_scopes, ', ');
  END IF;

  -- 不是成员的账号同样只有个人分区，读不到工作台，调团队函数被拒。
  -- 挑一个真实的已验证账号来试；一个都没有时用不存在的账号
  v_probe := coalesce((
    SELECT u.id FROM auth.users u WHERE u.email_confirmed_at IS NOT NULL
      AND NOT EXISTS (SELECT 1 FROM rx_team.members m WHERE m.user_id = u.id::text AND m.active) LIMIT 1
  ), pg_catalog.gen_random_uuid());
  BEGIN
    PERFORM pg_catalog.set_config('request.jwt.claim.sub', v_probe::text, true),
      pg_catalog.set_config('request.jwt.claims', pg_catalog.jsonb_build_object('sub', v_probe, 'role', 'authenticated')::text, true);
    SET LOCAL ROLE authenticated;
    v_scopes := ARRAY(SELECT g.scope FROM public.rx_caller_grants() g);
    FOR v_relation IN
      SELECT c.relname FROM pg_catalog.pg_class c WHERE c.relnamespace = 'public'::regnamespace AND c.relkind IN ('r', 'v')
        AND c.relname = ANY (v_relations) AND pg_catalog.has_table_privilege(c.oid, 'SELECT') ORDER BY 1
    LOOP
      EXECUTE pg_catalog.format('SELECT count(*) FROM (SELECT 1 FROM public.%I LIMIT 1) t', v_relation) INTO v_count;
      IF v_count > 0 THEN
        v_visible := v_visible || ('public.' || v_relation);
      END IF;
    END LOOP;
    -- 读取函数和上面的视图不是同一个判定：视图用 caller_can_read()，函数各自问 can_read()，要分别试。
    -- 有没有数据不影响结果，能读就不是 NULL
    FOREACH v_read IN ARRAY c_reads LOOP
      EXECUTE 'SELECT public.' || v_read || ' IS NOT NULL' INTO v_readable USING v_team, v_app;
      IF v_readable THEN
        v_visible := v_visible || ('public.' || pg_catalog.split_part(v_read, '(', 1) || '()');
      END IF;
    END LOOP;
    IF EXISTS (SELECT 1 FROM public.rx_team_members(v_team)) THEN
      v_visible := v_visible || 'public.rx_team_members()'::text;
    END IF;
    BEGIN
      PERFORM public.rx_team_set_permissions(v_team, v_probe::text, ARRAY['read'], 0);
      v_visible := v_visible || 'public.rx_team_set_permissions()'::text;
    EXCEPTION WHEN insufficient_privilege THEN
      NULL;
    END;
    RAISE EXCEPTION USING ERRCODE = 'MW000';
  EXCEPTION WHEN SQLSTATE 'MW000' THEN
    NULL;
  END;
  IF v_scopes IS DISTINCT FROM ARRAY['user:' || v_probe] THEN
    RETURN NEXT '不是成员的账号拿到的授权不对：' || pg_catalog.array_to_string(v_scopes, ', ');
  END IF;
  RETURN QUERY SELECT '不是成员的账号能用 ' || v.name FROM pg_catalog.unnest(v_visible) AS v(name);

  -- 九、普通账号照常推送自己的记录。拿一条现有的记录原样推一次；还没有人同步过时不试。
  -- 联合部署也不试：这里造的令牌平台不认，一定被拒，由部署验收拿真的令牌查
  SELECT r.id, w.owner_id INTO v_record
    FROM public.media_sync_records r JOIN public.media_workspaces w ON w.id = r."workspaceId"
    WHERE pg_catalog.to_regclass('media_private.sso_binding') IS NULL
      AND NOT EXISTS (SELECT 1 FROM public.media_accounts a WHERE a.user_id = w.owner_id AND a.disabled)
      AND NOT EXISTS (SELECT 1 FROM rx_team.members m WHERE m.user_id = w.owner_id::text AND m.active)
    LIMIT 1;
  IF FOUND THEN
    v_count := NULL;
    BEGIN
      PERFORM pg_catalog.set_config('request.jwt.claim.sub', v_record.owner_id::text, true),
        pg_catalog.set_config('request.jwt.claims',
          pg_catalog.jsonb_build_object('sub', v_record.owner_id, 'role', 'authenticated')::text, true);
      SET LOCAL ROLE authenticated;
      UPDATE public.media_sync_records SET "baseRevision" = revision, revision = revision + 1 WHERE id = v_record.id;
      GET DIAGNOSTICS v_count = ROW_COUNT;
      RAISE EXCEPTION USING ERRCODE = 'MW000';
    EXCEPTION
      WHEN SQLSTATE 'MW000' THEN
        NULL;
      WHEN insufficient_privilege THEN
        v_count := 0;
      -- 其余的错误来自这个账号自己的数据，比如用量已满，和权限无关
      WHEN OTHERS THEN
        NULL;
    END;
    IF v_count = 0 THEN
      RETURN NEXT '普通账号推送自己的记录被拒';
    END IF;
  END IF;

  IF NOT v_active THEN
    RETURN;
  END IF;

  -- 十、管理员与成员一致，公开目录与主干一致
  RETURN QUERY
    SELECT '管理员与成员角色不一致：' || coalesce(o.user_id::text, m.user_id)
    FROM (SELECT * FROM rx_team.members WHERE team_id = v_workbench.team_id AND can_read AND 'manage' = ANY (permissions)
        AND EXISTS (SELECT 1 FROM auth.users u WHERE u.id::text = user_id)) m
      FULL JOIN (SELECT * FROM public.media_admin_memberships WHERE enabled) o ON o.user_id::text = m.user_id
    WHERE o.user_id IS NULL OR m.user_id IS NULL;
  IF v_merged THEN
    RETURN QUERY
      SELECT '公开目录与主干不一致：' || coalesce(t.key, p.key)
      FROM (SELECT * FROM media_private.trunk_templates(v_workbench.team_id, v_workbench.app_id) WHERE payload IS NOT NULL) t
        FULL JOIN (SELECT * FROM public.media_public_content WHERE kind = 'template') p ON p.key = t.key
      WHERE media_private.payload_digest(p.payload) IS DISTINCT FROM t.digest;
    RETURN QUERY
      SELECT '供应商连接 ' || c.connection_id || ' 已经不在主干上，密钥还留着' FROM media_private.provider_credentials c
      WHERE NOT EXISTS (SELECT 1 FROM rx_team.records r
        WHERE r.namespace = 'media' AND r.entity = 'ProviderConnection' AND r.entity_id = c.connection_id);
  END IF;

  -- 供应商地址不合格的连接，内部条目在用的和没人用的也列出来：等到公开时才发现，合并会被拒
  RETURN QUERY SELECT a.message FROM media_private.provider_address_problems(v_workbench.team_id, v_workbench.app_id) a;

  -- 十一、能力发布启用以后有备份能回去，平台配置就是主干上配好密钥的那些，先后也相同
  IF 'platform-configuration' = ANY (v_workbench.kinds) <> EXISTS (SELECT 1 FROM media_private.platform_configuration_backup) THEN
    RETURN NEXT '能力发布的开关和启用前的备份对不上';
  END IF;
  IF 'platform-configuration' = ANY (v_workbench.kinds) THEN
    RETURN QUERY
      WITH expected AS (
        SELECT e.kind, coalesce(pg_catalog.jsonb_agg(e.entry || pg_catalog.jsonb_build_object('baseUrl', c.base_url, 'apiKey', c.api_key)
          ORDER BY e.place), '[]') AS items
        FROM media_private.trunk_entries(v_workbench.team_id, v_workbench.app_id) e
          JOIN media_private.provider_credentials c ON c.connection_id = e.connection_id
        WHERE e.code IS NULL GROUP BY e.kind
      ), published(kind, label, items) AS (
        SELECT v.* FROM (SELECT 1) one LEFT JOIN public.media_platform_configuration p ON p.id = 'default' CROSS JOIN LATERAL (VALUES
          ('image-model', '图片模型', coalesce(p.models, '[]')),
          ('media-capability', '音视频能力', (SELECT coalesce(pg_catalog.jsonb_agg(t.item - 'providerInstanceId' - 'providerRevision'
            ORDER BY t.n), '[]') FROM pg_catalog.jsonb_array_elements(coalesce(p.capabilities, '[]')) WITH ORDINALITY t(item, n)))
        ) v
      )
      SELECT '平台配置里的' || p.label || '与主干不一致' FROM published p LEFT JOIN expected e USING (kind)
      WHERE p.items <> coalesce(e.items, '[]');
  END IF;
END;
$$;
REVOKE ALL ON FUNCTION media_private.workbench_problems() FROM PUBLIC, anon, authenticated, service_role;

COMMIT;

DO $$
DECLARE
  v_problems text := (SELECT pg_catalog.string_agg(p, E'\n  - ') FROM media_private.workbench_problems() AS p);
BEGIN
  IF v_problems IS NOT NULL THEN
    RAISE EXCEPTION E'工作台没有通过安装核对，不要启动命令服务：\n  - %', v_problems USING ERRCODE = '55000';
  END IF;
END;
$$;
