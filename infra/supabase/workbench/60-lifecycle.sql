BEGIN;

-- 启用、停用和清空工作台。都只能用数据库属主执行，普通角色没有执行权。
-- 「启用」就是 media_private.workbench 里有那一行：发布、停写和成员同步都看它。

-- 启用时旧管理员表里已启用的都要加为成员，邮箱没验证的加不了。初始化命令在建工作区之前也先查一遍，
-- 免得留下一个启用不了的工作区。
-- 联合部署里没有平台权限的账号今天就不是管理员：不加为成员，也不挡住启用。
CREATE OR REPLACE FUNCTION media_private.workbench_check_administrators()
RETURNS void LANGUAGE plpgsql SET search_path = '' AS $$
DECLARE
  v_blocked text := (
    SELECT pg_catalog.string_agg(u.id::text, ', ')
    FROM public.media_admin_memberships o JOIN auth.users u ON u.id = o.user_id
    WHERE o.enabled AND media_private.console_admits(u.id)
      AND (u.email_confirmed_at IS NULL OR coalesce(pg_catalog.btrim(u.email), '') = '')
  );
BEGIN
  IF v_blocked IS NOT NULL THEN
    RAISE EXCEPTION '这些管理员账号的邮箱没验证，不能加为成员，先处理好再启用：%', v_blocked USING ERRCODE = '23514';
  END IF;
END;
$$;

-- 初始化命令在协作包建好工作区以后调用；登记了新的数据模式以后再调一次，换成新的清单。
-- 名称、首名管理员和清单都从协作包自己的表里读，不会和它对不上。返回 true 表示这一次才启用。
CREATE OR REPLACE FUNCTION media_private.workbench_activate(p_team_id text, p_app_id text, p_environment text)
RETURNS boolean LANGUAGE plpgsql SET search_path = '' AS $$
DECLARE
  v_current media_private.workbench;
  v_source record;
  v_environment text;
  v_first boolean;
BEGIN
  PERFORM 1 FROM rx_team.teams t WHERE t.team_id = p_team_id FOR NO KEY UPDATE;
  SELECT w.name, w.bootstrap_key, w.initial_admin_id, b.schema_version, s.manifest INTO v_source
    FROM admin_private.workspaces w
      JOIN rx_team.workbenches b ON b.team_id = w.team_id AND b.app_id = w.app_id
      JOIN admin_private.schema_meta s ON s.team_id = w.team_id AND s.app_id = w.app_id AND s.version = b.schema_version
    WHERE w.team_id = p_team_id AND w.app_id = p_app_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION '工作台 %/% 还没有建好，先运行初始化', p_team_id, p_app_id USING ERRCODE = '55000';
  END IF;
  SELECT * INTO v_current FROM media_private.workbench;
  IF v_current.singleton AND (v_current.team_id, v_current.app_id) IS DISTINCT FROM (p_team_id, p_app_id) THEN
    RAISE EXCEPTION '已经启用了工作台 %/%（%），先回退或清空它', v_current.team_id, v_current.app_id, v_current.environment
      USING ERRCODE = '55000';
  END IF;
  INSERT INTO media_private.workbench_environments VALUES (p_team_id, p_app_id, p_environment) ON CONFLICT DO NOTHING;
  v_first := FOUND;
  SELECT e.environment INTO v_environment FROM media_private.workbench_environments e
    WHERE e.team_id = p_team_id AND e.app_id = p_app_id;
  IF v_environment <> p_environment THEN
    RAISE EXCEPTION '工作台 %/% 第一次启用时的环境是 %，不能改成 %', p_team_id, p_app_id, v_environment, p_environment
      USING ERRCODE = '55000';
  END IF;
  INSERT INTO media_private.workbench (team_id, app_id, name, bootstrap_key, initial_admin_id, environment, schema_version, manifest)
    VALUES (p_team_id, p_app_id, v_source.name, v_source.bootstrap_key, v_source.initial_admin_id::uuid, p_environment,
      v_source.schema_version, v_source.manifest)
    ON CONFLICT (singleton) DO UPDATE SET name = excluded.name, schema_version = excluded.schema_version,
      manifest = excluded.manifest;
  IF v_current.singleton THEN
    PERFORM media_private.workbench_apply();
    RETURN false;
  END IF;
  IF v_first AND NOT media_private.member_account_usable(v_source.initial_admin_id) THEN
    RAISE EXCEPTION '账号 % 的邮箱没验证、已停用，或在平台上没有媒体的管理权限，不能当管理员', v_source.initial_admin_id
      USING ERRCODE = '23514';
  END IF;

  -- 启用之前以旧管理员表为准：已启用、部署也认的都加为成员
  PERFORM media_private.workbench_check_administrators();
  PERFORM media_private.deploy_administrator(p_team_id, o.user_id::text, 'activate')
    FROM public.media_admin_memberships o JOIN auth.users u ON u.id = o.user_id
    WHERE o.enabled AND media_private.console_admits(u.id);
  -- 回退期间被撤掉的管理员，重新启用时不能又变回来。首次初始化时点名的那一位除外
  UPDATE rx_team.members m SET permissions = pg_catalog.array_remove(m.permissions, 'manage'), generation = m.generation + 1
    FROM public.media_admin_memberships o
    WHERE m.team_id = p_team_id AND m.active AND 'manage' = ANY (m.permissions)
      AND o.user_id::text = m.user_id AND NOT o.enabled
      AND NOT (v_first AND m.user_id = v_source.initial_admin_id);
  PERFORM media_private.workbench_apply();
  RETURN true;
END;
$$;

-- 让数据库跟上已启用的工作台：管理员对账，公开目录与主干对齐，最后停写。没启用时什么都不做。
-- 安装命令每次都调它，公开目录和主干不一致时重跑安装就能修好。
CREATE OR REPLACE FUNCTION media_private.workbench_apply()
RETURNS jsonb LANGUAGE plpgsql SET search_path = '' AS $$
DECLARE
  v_published jsonb;
BEGIN
  PERFORM media_private.sync_administrators();
  v_published := media_private.publish_workbench();
  PERFORM media_private.workbench_stop_write();
  RETURN v_published;
END;
$$;

-- 停用：发布和成员同步从此什么都不做，旧页面恢复可写。协作数据保留。
CREATE OR REPLACE FUNCTION media_private.workbench_deactivate()
RETURNS void LANGUAGE plpgsql SET search_path = '' AS $$
DECLARE
  v media_private.workbench;
BEGIN
  PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('media-platform-configuration', 0));
  -- 能力部分先停用：备份写回去要在工作台那一行还在的时候做
  PERFORM media_private.workbench_disable_capabilities();
  DELETE FROM media_private.workbench RETURNING * INTO v;
  PERFORM media_private.workbench_resume_write();
  -- 工作台公开过又撤下的模板，草稿要删掉：旧页面会把它们当成启用的草稿带出来，整批提交时又公开了。
  -- 其余没公开的草稿是旧页面自己的，留着：没公开过的只在草稿表里，回退期间公开、重新启用时撤下的从没进过主干。
  -- 本来就没启用时 v 为空，一条都不删
  DELETE FROM public.media_content_drafts d WHERE d.kind = 'template' AND NOT EXISTS (
    SELECT 1 FROM public.media_public_content p WHERE p.kind = d.kind AND p.key = d.key
  ) AND EXISTS (
    SELECT 1 FROM media_private.publish_instances i WHERE i.kind = d.kind AND i.key = d.key
  ) AND EXISTS (
    SELECT 1 FROM rx_team.commit_changes c JOIN rx_team.trunk_commits t USING (team_id, app_id, commit_id)
    WHERE c.team_id = v.team_id AND c.app_id = v.app_id AND t.mainline_seq IS NOT NULL
      AND c.namespace = 'media' AND c.entity = 'PromptTemplate' AND c.patch->>'key' = d.key
  );
END;
$$;

-- 清空重来：删掉协作数据和成员，只限本地和测试环境。公开目录、修订号和管理员保留，用户端不受影响。
-- 重建时要换一个团队标识，否则浏览器里的旧副本会和新的混在一起。
CREATE OR REPLACE FUNCTION media_private.workbench_wipe(p_team_id text)
RETURNS void LANGUAGE plpgsql SET search_path = '' AS $$
DECLARE
  v media_private.workbench;
  v_table text;
BEGIN
  SELECT * INTO v FROM media_private.workbench w WHERE w.team_id = p_team_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION '工作台 % 没有启用，不能清空', p_team_id USING ERRCODE = '55000';
  END IF;
  IF v.environment NOT IN ('local', 'test') THEN
    RAISE EXCEPTION '只有本地和测试环境能清空工作台，这个是 %', v.environment USING ERRCODE = '55000';
  END IF;
  PERFORM 1 FROM rx_team.teams t WHERE t.team_id = v.team_id FOR UPDATE;
  PERFORM media_private.workbench_deactivate();
  -- 密钥按连接的记录标识存，连接没有了就再也对不上。只删这个工作台的，回退过的别的工作台还用得上自己的
  DELETE FROM media_private.provider_credentials c USING rx_team.records r
    WHERE r.team_id = v.team_id AND r.app_id = v.app_id AND r.namespace = 'media' AND r.entity = 'ProviderConnection'
      AND r.entity_id = c.connection_id;
  -- 协作包删工作区时只清理平台的表和附表，指向工作区的这些要先删，子表在前
  FOREACH v_table IN ARRAY ARRAY['admin_private.comments', 'admin_private.threads', 'admin_private.notifications',
    'admin_private.operations', 'admin_private.member_usage', 'admin_private.task_comparisons', 'admin_private.tasks',
    'admin_private.audit_archive', 'public.admin_audit', 'public.admin_changes', 'public.admin_workspace_versions',
    'admin_private.workspaces', 'media_private.workbench_environments'] LOOP
    EXECUTE pg_catalog.format('DELETE FROM %s WHERE team_id = $1 AND app_id = $2', v_table) USING v.team_id, v.app_id;
  END LOOP;
END;
$$;

REVOKE ALL ON FUNCTION media_private.workbench_activate(text, text, text), media_private.workbench_apply(),
  media_private.workbench_deactivate(), media_private.workbench_wipe(text), media_private.workbench_check_administrators()
  FROM PUBLIC, anon, authenticated, service_role;

COMMIT;
