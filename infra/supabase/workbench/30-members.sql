BEGIN;

-- 成员角色只存在 rx_team.members。积分、停用账号、平台配置和安装向导仍读 media_admin_memberships，
-- 所以把「启用且有 manage」同步过去；工作台启用以后，那张表只由这里写。
-- 加锁顺序固定：先团队行、成员行，最后才是产品自己的咨询锁，与上游的成员命令和合并一致。

-- 还能登录的账号：存在、邮箱已验证、没在媒体停用、没在账号服务封禁，联合部署时平台上还有媒体的管理权限。
CREATE OR REPLACE FUNCTION media_private.member_account_usable(p_user_id text)
RETURNS boolean LANGUAGE sql STABLE SET search_path = '' AS $$
  SELECT EXISTS (
    SELECT 1 FROM auth.users u WHERE u.id::text = p_user_id AND u.email_confirmed_at IS NOT NULL
      AND (u.banned_until IS NULL OR u.banned_until <= pg_catalog.now())
      AND NOT EXISTS (SELECT 1 FROM public.media_accounts a WHERE a.user_id = u.id AND a.disabled)
      AND media_private.console_admits(u.id)
  );
$$;

-- 账号已经删掉的成员没有可写的行，跳过。
CREATE OR REPLACE FUNCTION media_private.set_administrator(p_user_id text, p_enabled boolean)
RETURNS void LANGUAGE sql SET search_path = '' AS $$
  INSERT INTO public.media_admin_memberships AS m (user_id, enabled)
    SELECT u.id, p_enabled FROM auth.users u WHERE u.id::text = p_user_id
      AND (p_enabled OR EXISTS (SELECT 1 FROM public.media_admin_memberships e WHERE e.user_id = u.id))
  ON CONFLICT (user_id) DO UPDATE SET enabled = excluded.enabled, revision = m.revision + 1
    WHERE m.enabled <> excluded.enabled;
$$;

CREATE OR REPLACE FUNCTION media_private.sync_member()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  v_member rx_team.members := CASE TG_OP WHEN 'DELETE' THEN OLD ELSE NEW END;
  v_kept text[];
  v_was boolean := TG_OP <> 'INSERT' AND OLD.can_read;
  v_is boolean := TG_OP <> 'DELETE' AND NEW.can_read;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM media_private.workbench w WHERE w.team_id = v_member.team_id) THEN
    RETURN NULL;
  END IF;
  -- 停用账号也拿这把锁，判断完到写完之间没有人能把剩下的管理员停用
  PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('media-admin-memberships', 0));
  -- 上游只保证还有一名有效的管理员成员，不知道那个账号能不能登录
  SELECT t.last_admin_permissions INTO v_kept FROM rx_team.teams t WHERE t.team_id = v_member.team_id;
  IF v_was AND v_kept <@ OLD.permissions AND NOT (v_is AND v_kept <@ NEW.permissions) AND NOT EXISTS (
    SELECT 1 FROM rx_team.members m
    WHERE m.team_id = v_member.team_id AND m.user_id <> v_member.user_id AND m.can_read AND v_kept <@ m.permissions
      AND media_private.member_account_usable(m.user_id)
  ) THEN
    RAISE EXCEPTION 'state' USING ERRCODE = '22023',
      DETAIL = 'the team needs at least one member holding ' || pg_catalog.array_to_string(v_kept, ', ')
        || ' whose account can sign in';
  END IF;
  PERFORM media_private.set_administrator(v_member.user_id, v_is AND 'manage' = ANY (NEW.permissions));
  RETURN NULL;
END;
$$;
CREATE OR REPLACE TRIGGER media_members_sync
  AFTER INSERT OR DELETE OR UPDATE OF permissions, active ON rx_team.members
  FOR EACH ROW EXECUTE FUNCTION media_private.sync_member();

-- 按成员表对一次账。工作台没启用时什么都不做。
CREATE OR REPLACE FUNCTION media_private.sync_administrators()
RETURNS void LANGUAGE plpgsql SET search_path = '' AS $$
DECLARE
  v_team text := (SELECT w.team_id FROM media_private.workbench w);
BEGIN
  IF v_team IS NULL THEN
    RETURN;
  END IF;
  PERFORM 1 FROM rx_team.teams t WHERE t.team_id = v_team FOR NO KEY UPDATE;
  PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('media-admin-memberships', 0));
  PERFORM media_private.set_administrator(a.user_id, a.enabled) FROM (
    SELECT coalesce(m.user_id, o.user_id::text) AS user_id,
      coalesce(m.can_read AND 'manage' = ANY (m.permissions), false) AS enabled
    FROM (SELECT * FROM rx_team.members WHERE team_id = v_team) m
      FULL JOIN public.media_admin_memberships o ON o.user_id::text = m.user_id
  ) a;
END;
$$;

-- 当前账号在后台的角色。工作台启用后读成员表；没启用时和 034 那一版一样，只有管理员。
-- 有「管理」就是管理员，自定义的一组权限也一样，和上面同步到旧管理员表的规则相同：
-- 不然运营函数放行，后台却按 custom 不给他看运营页。
CREATE OR REPLACE FUNCTION media_private.console_role()
RETURNS text LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $$
  SELECT CASE
    WHEN NOT media_private.console_access() THEN NULL
    WHEN NOT EXISTS (SELECT 1 FROM media_private.workbench) THEN
      CASE WHEN public.media_admin_authorized() THEN 'admin' END
    ELSE (
      SELECT CASE WHEN 'manage' = ANY (m.permissions) THEN 'admin' ELSE admin_private.role_of(m.permissions) END
      FROM rx_team.members m JOIN media_private.workbench w ON w.team_id = m.team_id
      WHERE m.user_id = auth.uid()::text AND m.can_read AND admin_private.caller_verified()
    )
  END;
$$;

-- 直接添加成员：上游只有邀请。先放一行停用的成员，再由上游的函数启用和授权，
-- 调用者够不够格、能授多少、审计和广播都沿用上游的规则。移出过的人还留着成员行，同样走这条路。
CREATE OR REPLACE FUNCTION media_private.console_add_member(p_target uuid, p_permissions text[])
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  v_team text := (SELECT w.team_id FROM media_private.workbench w);
  v_account record;
BEGIN
  PERFORM media_private.console_require_admin(p_target);
  IF v_team IS NULL THEN
    RAISE EXCEPTION 'Workbench is not initialized' USING ERRCODE = 'PT409', DETAIL = 'workbench_inactive';
  END IF;
  -- 与邀请同一个范围：只能给五个预设角色
  IF admin_private.role_of(p_permissions) = 'custom' THEN
    RAISE EXCEPTION 'Unknown role' USING ERRCODE = '22023', DETAIL = 'role_invalid';
  END IF;
  PERFORM 1 FROM rx_team.teams t WHERE t.team_id = v_team FOR NO KEY UPDATE;
  SELECT pg_catalog.lower(pg_catalog.btrim(u.email)) AS email, u.email_confirmed_at IS NOT NULL AS verified,
      coalesce(u.banned_until > pg_catalog.now(), false) AS banned, coalesce(a.disabled, false) AS disabled
    INTO v_account
    FROM auth.users u LEFT JOIN public.media_accounts a ON a.user_id = u.id WHERE u.id = p_target;
  IF NOT v_account.verified OR coalesce(v_account.email, '') = '' THEN
    RAISE EXCEPTION 'The account has no verified email' USING ERRCODE = '23514', DETAIL = 'email_unverified';
  END IF;
  IF v_account.disabled OR v_account.banned THEN
    RAISE EXCEPTION 'The account is disabled' USING ERRCODE = '23514', DETAIL = 'account_disabled';
  END IF;
  IF NOT media_private.console_admits(p_target) THEN
    RAISE EXCEPTION 'The account has no platform permission'
      USING ERRCODE = '23514', DETAIL = 'platform_permission_missing';
  END IF;
  -- 移出以后换过邮箱的，成员行里的也跟着换：审计要用它
  INSERT INTO rx_team.members AS m (team_id, user_id, email) VALUES (v_team, p_target::text, v_account.email)
    ON CONFLICT (team_id, user_id) DO UPDATE SET email = excluded.email WHERE NOT m.active;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Already a member' USING ERRCODE = 'PT409', DETAIL = 'already_member';
  END IF;
  PERFORM public.rx_team_set_permissions(v_team, p_target::text, p_permissions, (
    SELECT m.generation FROM rx_team.members m WHERE m.team_id = v_team AND m.user_id = p_target::text
  ));
  RETURN (
    SELECT pg_catalog.jsonb_build_object('userId', m.user_id, 'email', m.email, 'permissions', m.permissions,
      'role', admin_private.role_of(m.permissions), 'generation', m.generation)
    FROM rx_team.members m WHERE m.team_id = v_team AND m.user_id = p_target::text
  );
END;
$$;
CREATE OR REPLACE FUNCTION public.media_console_add_member(p_target uuid, p_permissions text[])
RETURNS jsonb LANGUAGE sql SECURITY DEFINER SET search_path = '' AS $$
  SELECT media_private.console_add_member(p_target, p_permissions);
$$;

-- 由部署方让一个账号成为管理员。上游的函数负责审计和广播，执行者记成部署方；它只收新成员，
-- 已经是别的角色的先停用再加入。
CREATE OR REPLACE FUNCTION media_private.deploy_administrator(p_team_id text, p_user_id text, p_run_id text)
RETURNS void LANGUAGE plpgsql SET search_path = '' AS $$
DECLARE
  c_all constant text[] := ARRAY['read', 'edit', 'comment', 'review', 'merge', 'manage'];
BEGIN
  UPDATE rx_team.members m SET active = false, generation = m.generation + 1
    WHERE m.team_id = p_team_id AND m.user_id = p_user_id AND m.active AND NOT m.permissions @> c_all;
  PERFORM admin_private.add_member(p_team_id, p_user_id, c_all, p_run_id);
END;
$$;

-- 应急：没有管理员进得来时，由数据库属主重新指定一名。普通角色没有执行权，也没有别的入口。
-- 工作台的审计之外，产品的操作记录里也留一条，写法与直接设管理员时相同。
CREATE OR REPLACE FUNCTION media_private.workbench_appoint_admin(p_target uuid, p_run_id text DEFAULT 'emergency')
RETURNS void LANGUAGE plpgsql SET search_path = '' AS $$
DECLARE
  v_team text := (SELECT w.team_id FROM media_private.workbench w);
  v_before public.media_admin_memberships;
  v_after public.media_admin_memberships;
BEGIN
  IF v_team IS NULL THEN
    RAISE EXCEPTION '还没有启用的工作台，先运行初始化' USING ERRCODE = '55000';
  END IF;
  PERFORM 1 FROM rx_team.teams t WHERE t.team_id = v_team FOR NO KEY UPDATE;
  IF NOT media_private.member_account_usable(p_target::text) THEN
    RAISE EXCEPTION '账号 % 不存在、邮箱没验证、已停用，或在平台上没有媒体的管理权限，不能指定为管理员', p_target
      USING ERRCODE = '23514';
  END IF;
  SELECT * INTO v_before FROM public.media_admin_memberships m WHERE m.user_id = p_target;
  PERFORM media_private.deploy_administrator(v_team, p_target::text, p_run_id);
  -- 他早就是管理员成员、只是旧管理员表被别处改掉时，上面什么都不写，要另外对上
  PERFORM media_private.sync_administrators();
  SELECT * INTO v_after FROM public.media_admin_memberships m WHERE m.user_id = p_target;
  INSERT INTO public.media_admin_audit (actor_id, action, target_id, request_id, before_data, after_data)
    VALUES ('00000000-0000-0000-0000-000000000000', 'trusted-membership', p_target::text, pg_catalog.gen_random_uuid(),
      pg_catalog.to_jsonb(v_before), pg_catalog.to_jsonb(v_after));
END;
$$;

REVOKE ALL ON FUNCTION media_private.member_account_usable(text), media_private.set_administrator(text, boolean),
  media_private.sync_member(), media_private.sync_administrators(), media_private.console_role(),
  media_private.console_add_member(uuid, text[]), public.media_console_add_member(uuid, text[]),
  media_private.deploy_administrator(text, text, text), media_private.workbench_appoint_admin(uuid, text) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.media_console_add_member(uuid, text[]) TO authenticated;

COMMIT;
