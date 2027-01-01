BEGIN;
SET LOCAL lock_timeout = '5s';
SELECT pg_advisory_xact_lock(hashtextextended('aiao-media-sso-boundary', 0));

CREATE TABLE IF NOT EXISTS media_private.sso_binding (
  singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
  app_id text NOT NULL REFERENCES platform_registry.apps(app_id),
  tenant_id uuid NOT NULL REFERENCES public.tenants(id)
);
REVOKE ALL ON media_private.sso_binding FROM PUBLIC, anon, authenticated, service_role;
INSERT INTO media_private.sso_binding (app_id, tenant_id) VALUES (:'app_id', :'tenant_id') ON CONFLICT DO NOTHING;
SELECT set_config('media.expected_app', :'app_id', true), set_config('media.expected_tenant', :'tenant_id', true);
DO $$
BEGIN
  IF pg_catalog.obj_description('media_private'::regnamespace, 'pg_namespace') IS DISTINCT FROM 'aiao-media schema 41'
    OR NOT EXISTS (SELECT 1 FROM media_private.sso_binding b JOIN platform_registry.apps a USING (app_id)
      JOIN public.tenants t ON t.id = b.tenant_id
      WHERE b.app_id = current_setting('media.expected_app') AND b.tenant_id::text = current_setting('media.expected_tenant')
        AND a.auth_mode = 'shared' AND a.oauth_client_id IS NOT NULL AND a.status IN ('active','disabled') AND t.status = 'active')
  THEN RAISE EXCEPTION 'Media SSO requires schema 41 and the same registered app and tenant'; END IF;
  IF pg_catalog.to_regrole('platform_customer') IS NULL
    OR pg_catalog.to_regprocedure('public.platform_has_customer_permission(text,text)') IS NULL
    OR pg_catalog.to_regprocedure('public.platform_can_enter_app(text)') IS NULL
    OR pg_catalog.to_regprocedure('platform_registry.customer_has_permission(uuid,text,text)') IS NULL
    OR pg_catalog.to_regprocedure('platform_registry.register_app_erasure(text,regprocedure,regclass[])') IS NULL
  THEN RAISE EXCEPTION 'Media SSO requires a platform release with public user accounts; upgrade the platform first'; END IF;
END $$;

-- 两种账号：员工的令牌用 authenticated，权限看部署组织；普通用户的令牌用 platform_customer，没有组织，
-- 权限看应用给他们的默认角色。普通用户只有「能用」，管理权限永远按组织判断。
CREATE OR REPLACE FUNCTION media_private.sso_public_user()
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $$
  SELECT COALESCE((SELECT public.platform_has_customer_permission(b.app_id, b.app_id || ':workspace:use')
    FROM media_private.sso_binding b), false);
$$;
CREATE OR REPLACE FUNCTION media_private.sso_permission(p_action text)
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $$
  SELECT COALESCE((SELECT public.platform_has_shared_app_permission(b.app_id, b.tenant_id,
    b.app_id || ':workspace:' || p_action) FROM media_private.sso_binding b), false)
    OR (p_action = 'use' AND media_private.sso_public_user());
$$;
REVOKE ALL ON FUNCTION media_private.sso_public_user(), media_private.sso_permission(text)
  FROM PUBLIC, anon, authenticated, service_role;

CREATE OR REPLACE FUNCTION media_private.account_enabled()
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $$
  SELECT auth.uid() IS NOT NULL AND media_private.sso_permission('use')
    AND NOT EXISTS (SELECT 1 FROM public.media_accounts a WHERE a.user_id = auth.uid() AND a.disabled);
$$;

-- 接口和页面核对身份时都问这里。普通用户不在组织里，后台靠 media_accounts 里有没有这一行认出谁用过媒体，所以第一次通过时写下。
CREATE OR REPLACE FUNCTION public.media_sso_member_authorized()
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
BEGIN
  IF NOT media_private.account_enabled() THEN RETURN false; END IF;
  IF media_private.sso_public_user() THEN
    INSERT INTO public.media_accounts(user_id) VALUES (auth.uid()) ON CONFLICT DO NOTHING;
  END IF;
  RETURN true;
END;
$$;

-- 上面不让用的时候，页面来问原因：应用没对这个账号开放、没有使用权限、在媒体停用。能用时没有原因。
-- 页面只问媒体的函数，平台的判断在数据库里代问。平台不认这次登录时报 42501，页面请用户重新登录。
CREATE OR REPLACE FUNCTION public.media_sso_refusal()
RETURNS text LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $$
  SELECT CASE
    WHEN NOT public.platform_can_enter_app(b.app_id) THEN 'app_closed'
    WHEN NOT media_private.sso_permission('use') THEN 'no_permission'
    WHEN NOT media_private.account_enabled() THEN 'disabled'
  END FROM media_private.sso_binding b;
$$;

-- 工作台启用以后，还要是它的管理员：成员同步到旧管理员表。
CREATE OR REPLACE FUNCTION public.media_admin_authorized(p_actor uuid)
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $$
  SELECT p_actor IS NOT NULL AND p_actor = auth.uid() AND media_private.sso_permission('admin')
    AND NOT EXISTS (SELECT 1 FROM public.media_accounts a WHERE a.user_id = p_actor AND a.disabled)
    AND (NOT EXISTS (SELECT 1 FROM media_private.workbench)
      OR EXISTS (SELECT 1 FROM public.media_admin_memberships m WHERE m.user_id = p_actor AND m.enabled));
$$;

CREATE OR REPLACE FUNCTION public.media_admin_authorized()
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $$
  SELECT public.media_admin_authorized(auth.uid());
$$;
REVOKE ALL ON FUNCTION public.media_sso_member_authorized(), public.media_sso_refusal()
  FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.media_sso_member_authorized(), public.media_sso_refusal() TO authenticated;

-- 与各表现有所有者、字段和版本策略取交集；不放宽任何既有允许策略。
-- 中央库里还有别的应用，只加在下面写明的表上，不按名字的前缀挑。新增带行级权限的媒体表要加进来，
-- 漏了由 build-production-supabase-bundle.test.mjs 报错。media_public_content 是公开内容，不限定账号。
-- 平台的同步表也在里面：迁移 003、031 已经把分支登记、变更历史和变更通知改成只给媒体用，别的应用本来就不能共用
-- （name-guard.sql 会查）。不加的话，别的应用的账号能读分支和远端标识，变更日志也只剩按实体收紧的那两条策略。
DO $$
DECLARE
  c_tables constant text[] := ARRAY['media_accounts', 'media_admin_audit', 'media_admin_memberships', 'media_binding_requests',
    'media_config_commit_changes', 'media_config_commits', 'media_config_projection_changes', 'media_config_projection_commits',
    'media_config_records', 'media_content_drafts', 'media_credit_accounts', 'media_credit_ledger', 'media_credit_reservations',
    'media_file_records', 'media_image_deletions', 'media_installation_state', 'media_pgmq_generation_poc_config',
    'media_platform_configuration', 'media_platform_models', 'media_profiles', 'media_prompt_templates', 'media_provider_policies',
    'media_sync_records', 'media_task_reports', 'media_workspaces',
    'rx_backend', 'rx_branch', 'rx_branch_owner', 'rx_change', 'rx_change_before_rebuild', 'rx_change_history', 'rx_change_pending',
    'rx_push_client', 'rx_push_receipt'];
  -- 普通用户碰得到的，授权和规则在下面「普通用户」一节
  c_public_user_tables constant text[] := ARRAY['media_accounts', 'media_binding_requests', 'media_credit_accounts', 'media_credit_ledger',
    'media_file_records', 'media_sync_records', 'media_task_reports', 'media_workspaces', 'rx_change'];
  v_table text;
  rel record;
BEGIN
  FOREACH v_table IN ARRAY c_tables LOOP
    IF NOT (SELECT c.relrowsecurity FROM pg_class c WHERE c.oid = format('public.%I', v_table)::regclass) THEN
      RAISE EXCEPTION 'Row level security is off on public.%, the Media sign-in restriction would not apply', v_table;
    END IF;
    EXECUTE format('DROP POLICY IF EXISTS media_sso_session ON public.%I', v_table);
    EXECUTE format('CREATE POLICY media_sso_session ON public.%I AS RESTRICTIVE FOR ALL TO %s '
      'USING ((SELECT media_private.account_enabled())) WITH CHECK ((SELECT media_private.account_enabled()))', v_table,
      CASE WHEN v_table = ANY (c_public_user_tables) THEN 'authenticated, platform_customer' ELSE 'authenticated' END);
  END LOOP;

  -- 以前按前缀加，别的应用的 media_*、rx_* 表也被加上过，在这里去掉。只删和当时写法完全一样的，也就是只给员工的那种；
  -- 同名而写法不同的说不准是谁的，留给人判断。
  FOR rel IN
    SELECT c.oid::regclass AS name,
      (p.polcmd, p.polpermissive, p.polroles, pg_get_expr(p.polqual, p.polrelid), pg_get_expr(p.polwithcheck, p.polrelid))
        IS NOT DISTINCT FROM
      (o.polcmd, o.polpermissive, o.polroles, pg_get_expr(o.polqual, o.polrelid), pg_get_expr(o.polwithcheck, o.polrelid)) AS ours
    FROM pg_policy p JOIN pg_class c ON c.oid = p.polrelid
      JOIN pg_policy o ON o.polname = p.polname AND o.polrelid = 'public.media_admin_audit'::regclass
    WHERE p.polname = 'media_sso_session' AND c.relnamespace = 'public'::regnamespace AND c.relname ~ '^(media|rx)_'
      AND c.relname <> ALL (c_tables || 'media_public_content'::text)
  LOOP
    IF rel.ours THEN
      EXECUTE format('DROP POLICY media_sso_session ON %s', rel.name);
    ELSE
      RAISE WARNING 'Policy media_sso_session on % was not created by this file, left as is', rel.name;
    END IF;
  END LOOP;
END $$;

DROP POLICY IF EXISTS media_sso_objects ON storage.objects;
CREATE POLICY media_sso_objects ON storage.objects AS RESTRICTIVE FOR ALL TO authenticated, platform_customer
  USING (bucket_id <> 'aiao-media-images' OR (SELECT media_private.account_enabled()))
  WITH CHECK (bucket_id <> 'aiao-media-images' OR (SELECT media_private.account_enabled()));

-- 变更历史和变更通知由迁移 031 限定到工作区所有者，它用的 account_enabled() 和 media_admin_authorized() 已在上面换成联合版本。
-- 这里再把能加入的频道限定到有效的 Media 账号。只管 rx:changes 和它下面的频道，名字只是开头相同的是别人的。
DROP POLICY IF EXISTS media_sso_realtime ON realtime.messages;
CREATE POLICY media_sso_realtime ON realtime.messages AS RESTRICTIVE FOR SELECT TO authenticated, platform_customer USING (
  (topic <> 'rx:changes' AND topic NOT LIKE 'rx:changes:%') OR ((SELECT media_private.account_enabled())
    AND topic IN ('rx:changes', 'rx:changes:bucket:public', 'rx:changes:bucket:user:' || (SELECT auth.uid())::text))
);

-- 普通用户。只给用户端真正要用的表和函数；后台、配置、模板草稿、工作台和成员一项都不给。
-- 规则和员工共用同一条，只把角色加进去，两种账号不会走样。迁移重建这些规则以后只剩 authenticated，所以每次升级完要重跑本文件；
-- 漏跑时普通用户进不来，不会多出权限。函数都写明授给谁，不靠「写给所有人」的执行权。
-- 每一项和理由列在 public-user-access.json，由 workbench-public-users.test.mjs 逐项核对；登录平台的名单按它登记。
ALTER POLICY media_create_account ON public.media_accounts TO authenticated, platform_customer;
ALTER POLICY media_owner_workspace ON public.media_workspaces TO authenticated, platform_customer;
ALTER POLICY media_create_workspace ON public.media_workspaces TO authenticated, platform_customer;
ALTER POLICY media_binding_owner ON public.media_binding_requests TO authenticated, platform_customer;
ALTER POLICY media_record_owner ON public.media_sync_records TO authenticated, platform_customer;
ALTER POLICY media_file_owner ON public.media_file_records TO authenticated, platform_customer;
ALTER POLICY media_report_owner ON public.media_task_reports TO authenticated, platform_customer;
ALTER POLICY media_self_credits ON public.media_credit_accounts TO authenticated, platform_customer;
ALTER POLICY media_self_credit_entries ON public.media_credit_ledger TO authenticated, platform_customer;
ALTER POLICY media_owned_changes ON public.rx_change TO authenticated, platform_customer;
ALTER POLICY media_sync_record_scope ON public.rx_change TO authenticated, platform_customer;
ALTER POLICY media_image_select ON storage.objects TO authenticated, platform_customer;
ALTER POLICY media_image_insert ON storage.objects TO authenticated, platform_customer;
ALTER POLICY media_image_update ON storage.objects TO authenticated, platform_customer;
ALTER POLICY media_image_delete ON storage.objects TO authenticated, platform_customer;
ALTER POLICY rx_changes_receive ON realtime.messages TO authenticated, platform_customer;

GRANT USAGE ON SCHEMA auth, media_private, realtime, storage TO platform_customer;
GRANT INSERT (user_id) ON public.media_accounts TO platform_customer;
GRANT SELECT, INSERT (owner_id, request_id) ON public.media_workspaces TO platform_customer;
GRANT INSERT ON public.media_binding_requests TO platform_customer;
GRANT SELECT, INSERT, UPDATE ON public.media_sync_records, public.media_file_records, public.media_task_reports TO platform_customer;
GRANT SELECT ON public.media_credit_accounts, public.media_credit_ledger, public.rx_change TO platform_customer;
GRANT SELECT, INSERT, UPDATE, DELETE ON storage.objects TO platform_customer;
GRANT SELECT ON realtime.messages TO platform_customer;

GRANT EXECUTE ON FUNCTION auth.uid(), media_private.account_enabled(), media_private.owns_workspace(uuid),
  media_private.image_object_writable(text), media_private.image_object_deletable(text) TO platform_customer;
-- 表上的约束按写入的人的权限调用这几个。迁移建它们时没有收回写给所有人的执行权
REVOKE ALL ON FUNCTION media_private.js_length(text), media_private.json_fields(jsonb,text[],text[]),
  media_private.valid_studio(jsonb), media_private.valid_record_payload(text,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION media_private.js_length(text), media_private.json_fields(jsonb,text[],text[]),
  media_private.valid_studio(jsonb), media_private.valid_record_payload(text,text) TO authenticated, service_role, platform_customer;
GRANT EXECUTE ON FUNCTION public.media_sso_member_authorized(), public.media_sso_refusal(), public.media_ensure_workspace(uuid),
  public.media_submit_task_reports(jsonb), public.media_sync_capabilities(), public.media_sync_status(), public.media_export_sync(),
  public.media_delete_remote_metadata(uuid), public.media_file_capabilities(), public.media_image_upload_allowed(uuid,text,text),
  public.media_retain_image_conflict(uuid,uuid,text,text[]), public.media_release_image_conflict(uuid,uuid,text,bigint),
  public.media_preview_image_delete(uuid), public.media_begin_image_delete(uuid,bigint,bigint,uuid),
  public.media_complete_image_delete(uuid), public.media_preview_image_reupload(uuid,text,text),
  public.media_prepare_image_reupload(uuid,bigint,bigint,uuid) TO platform_customer;
-- 同步：连接时的核对、订阅以后的待拉数和推送，只给客户端真的会调的，由 public-user-sync.test.mjs 用真的客户端核对。
-- 网页只用主分支，也不问服务端的版本，调不到下面收回的两个；schema 40 的库给过它们。
REVOKE EXECUTE ON FUNCTION public.rx_server_version(), public.rx_enable_sync_for_branch(jsonb) FROM platform_customer;
GRANT EXECUTE ON FUNCTION public.rx_server_protocol(), public.rx_backend_id(), public.rx_caller_buckets(), public.rx_check_rls(jsonb),
  public.rx_entity_sync_info(text,text), public.rx_entity_sync_infos(jsonb), public.rx_pending_change_counts(jsonb,text[]),
  public.rx_mutations(jsonb,jsonb,jsonb,boolean,jsonb,boolean,jsonb,uuid) TO platform_customer;
-- rx_mutations 按调用者的权限再调这几个，写的每一行仍然过上面的规则。记录用删除标记，不真删，所以没有 rx_batch_delete；
-- 直接写远端、表之间互相引用时才会走到的几个也没有给。日志由 rx_finish_push 照真正落库的行写，只有 rx_mutations 里调得动。
GRANT EXECUTE ON FUNCTION public.rx_assert_push_integrity(jsonb,jsonb,jsonb,boolean,jsonb), public.rx_synced_entity(oid),
  public.rx_mutations_deferred_columns(jsonb), public.rx_known_changes(jsonb), public.rx_unsent_groups(jsonb,jsonb,jsonb),
  public.rx_branch_snapshots(jsonb), public.rx_mutations_apply_groups(jsonb,jsonb,text[],boolean,boolean,jsonb),
  public.rx_mutations_apply_group(text,text,text,jsonb,boolean), public.rx_mutations_replay_group(text,text,text,jsonb,boolean),
  public.rx_removed_in_push(regclass,text[]), public.rx_batch_upsert(text,text,jsonb), public.rx_batch_update(text,text,jsonb),
  public.rx_execute_batch_update(text,text,jsonb,boolean), public.rx_existing_ids(text,text,text[]),
  public.rx_finish_push(jsonb,jsonb,jsonb,jsonb,boolean) TO platform_customer;

-- 管理范围是部署组织的 Media 成员，和用过 Media 的普通用户，不调用中央 Auth 管理接口。
-- 普通用户不属于组织，账号库里还有只用别的应用的人，所以要在 Media 里留有账号行或工作区才算；没用过的和不存在的账号一样对待。
-- 普通用户只会有 use，从来不会有 admin，所以进不了后台，也加不进工作台。
CREATE OR REPLACE FUNCTION media_private.sso_media_user(p_user uuid, p_action text)
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $$
  SELECT COALESCE((SELECT platform_registry.user_has_tenant_permission(p_user, b.tenant_id, b.app_id || ':workspace:' || p_action)
    OR (p_action = 'use' AND platform_registry.customer_has_permission(p_user, b.app_id, b.app_id || ':workspace:use')
      AND (EXISTS (SELECT 1 FROM public.media_accounts a WHERE a.user_id = p_user)
        OR EXISTS (SELECT 1 FROM public.media_workspaces w WHERE w.owner_id = p_user)))
    FROM media_private.sso_binding b), false);
$$;
-- sso_media_user 要逐个账号去问平台，先把范围缩到组织成员和在 Media 里留有记录的账号，不用扫整个账号库。
CREATE OR REPLACE FUNCTION media_private.sso_known_accounts()
RETURNS SETOF uuid LANGUAGE sql STABLE AS $$
  SELECT m.user_id FROM media_private.sso_binding b JOIN platform_registry.tenant_memberships m ON m.tenant_id = b.tenant_id
  UNION SELECT a.user_id FROM public.media_accounts a
  UNION SELECT w.owner_id FROM public.media_workspaces w;
$$;
REVOKE ALL ON FUNCTION media_private.sso_media_user(uuid,text), media_private.sso_known_accounts()
  FROM PUBLIC, anon, authenticated, service_role;

-- 后台的范围：能进后台看当前令牌和平台权限，账号限部署组织里有媒体权限的，和用过媒体的普通用户。下面五个覆盖迁移 034、035、040 的默认版本，
-- 重放那几个文件以后要重跑本文件；没有重跑时默认版本一律关闭，不会放宽。
CREATE OR REPLACE FUNCTION media_private.console_access()
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $$
  SELECT auth.uid() IS NOT NULL AND media_private.sso_permission('admin')
    AND NOT EXISTS (SELECT 1 FROM public.media_accounts a WHERE a.user_id = auth.uid() AND a.disabled)
    AND EXISTS (SELECT 1 FROM auth.users u WHERE u.id = auth.uid());
$$;
CREATE OR REPLACE FUNCTION media_private.console_accounts()
RETURNS SETOF uuid LANGUAGE sql STABLE AS $$
  SELECT k.id FROM media_private.sso_known_accounts() k(id)
  WHERE media_private.sso_media_user(k.id, 'use') OR media_private.sso_media_user(k.id, 'admin');
$$;
CREATE OR REPLACE FUNCTION media_private.console_admits(p_user uuid)
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $$
  SELECT media_private.sso_media_user(p_user, 'admin');
$$;
-- 工作台启用之前管理员看平台权限，启用以后看成员同步过来的那张表。
CREATE OR REPLACE FUNCTION media_private.console_administrator(p_user uuid)
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $$
  SELECT CASE WHEN EXISTS (SELECT 1 FROM media_private.workbench)
    THEN EXISTS (SELECT 1 FROM public.media_admin_memberships m WHERE m.user_id = p_user AND m.enabled)
    ELSE media_private.sso_media_user(p_user, 'admin') END;
$$;
-- 用户列表里标明是员工还是普通用户。列出来的都有使用权限，员工的来自组织，普通用户的来自应用的默认权限，平台对员工从来不按后一种回答。
CREATE OR REPLACE FUNCTION media_private.console_account_kind(p_user uuid)
RETURNS jsonb LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $$
  SELECT pg_catalog.jsonb_build_object('accountKind',
    CASE WHEN platform_registry.customer_has_permission(p_user, b.app_id, b.app_id || ':workspace:use')
      THEN 'customer' ELSE 'staff' END) FROM media_private.sso_binding b;
$$;
REVOKE ALL ON FUNCTION media_private.console_access(), media_private.console_accounts(), media_private.console_admits(uuid),
  media_private.console_administrator(uuid), media_private.console_account_kind(uuid)
  FROM PUBLIC, anon, authenticated, service_role;

CREATE OR REPLACE FUNCTION media_private.sso_require_admin(p_target uuid DEFAULT NULL)
RETURNS void LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = '' AS $$
BEGIN
  IF NOT public.media_admin_authorized() OR (p_target IS NOT NULL AND NOT media_private.sso_media_user(p_target,'use'))
  THEN RAISE insufficient_privilege; END IF;
END;
$$;
REVOKE ALL ON FUNCTION media_private.sso_require_admin(uuid) FROM PUBLIC, anon, authenticated, service_role;

-- 页面上出现的账号的邮箱和名称。账号库是几个应用共用的，只给出后台看得到的账号，其余只有标识。
CREATE OR REPLACE FUNCTION media_private.sso_people(p_ids uuid[])
RETURNS jsonb LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $$
  SELECT COALESCE(jsonb_object_agg(u.id::text, jsonb_build_object('email', u.email, 'displayName', p.display_name)), '{}'::jsonb)
  FROM auth.users u LEFT JOIN public.media_profiles p ON p.user_id = u.id
  WHERE u.id = ANY(p_ids) AND media_private.sso_media_user(u.id,'use');
$$;
REVOKE ALL ON FUNCTION media_private.sso_people(uuid[]) FROM PUBLIC, anon, authenticated, service_role;

-- 参数和返回与迁移 035 的 media_console_* 一致，页面两边用同一套。先删旧签名：同名两份时 PostgREST 分不清该调哪一个。
DROP FUNCTION IF EXISTS public.media_sso_admin_users(text,integer,integer), public.media_sso_admin_set_account(uuid,bigint,boolean,uuid),
  public.media_sso_admin_credit_read(uuid,bigint), public.media_sso_admin_audit();

CREATE OR REPLACE FUNCTION public.media_sso_admin_users(
  p_query text DEFAULT '', p_page integer DEFAULT 1, p_limit integer DEFAULT 25, p_status text DEFAULT NULL
)
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = '' AS $$
DECLARE v_query text := lower(btrim(p_query));
BEGIN
  PERFORM media_private.sso_require_admin();
  IF length(p_query)>254 OR p_page NOT BETWEEN 1 AND 1000000 OR p_limit NOT BETWEEN 1 AND 100
    OR p_query IS NULL OR p_page IS NULL OR p_limit IS NULL OR p_status NOT IN ('active','disabled')
  THEN RAISE invalid_parameter_value; END IF;
  RETURN (WITH candidates AS (
    SELECT u.id, u.email, u.created_at AS "createdAt", u.last_sign_in_at AS "lastSignInAt",
      NULL::text AS "bannedUntil", COALESCE(a.disabled,false) AS disabled, COALESCE(a.revision,0) AS revision,
      'unchanged'::text AS "authState"
    FROM auth.users u LEFT JOIN public.media_accounts a ON a.user_id=u.id
    WHERE u.id IN (SELECT k.id FROM media_private.sso_known_accounts() k(id)) AND media_private.sso_media_user(u.id,'use')
      AND (v_query='' OR position(v_query in lower(coalesce(u.email,'')))>0 OR position(v_query in u.id::text)>0)
      AND (p_status IS NULL OR COALESCE(a.disabled,false)=(p_status='disabled'))
  ), page AS (SELECT * FROM candidates ORDER BY lower(email),id LIMIT p_limit OFFSET (p_page-1)::bigint*p_limit
  ), listed AS (
    SELECT page.*, p.display_name AS "displayName", media_private.sso_media_user(page.id,'admin') AS admin,
      COALESCE(c.balance,0) AS balance, COALESCE(c.reserved,0) AS reserved, COALESCE(c.balance-c.reserved,0) AS available
    FROM page LEFT JOIN public.media_profiles p ON p.user_id=page.id LEFT JOIN public.media_credit_accounts c ON c.user_id=page.id
  )
  SELECT jsonb_build_object(
    'users',COALESCE((SELECT jsonb_agg(to_jsonb(listed) ORDER BY lower(listed.email),listed.id) FROM listed),'[]'::jsonb),
    'page',p_page,'perPage',p_limit,'total',(SELECT count(*) FROM candidates)));
END;
$$;

-- 这一组只有上一版后台页面在用，那时联合部署还没有工作台。
CREATE OR REPLACE FUNCTION public.media_sso_admin_account()
RETURNS jsonb LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $$
  SELECT jsonb_build_object('userId', id, 'email', email, 'createdAt', created_at, 'lastSignInAt', last_sign_in_at,
    'role', 'admin', 'workbench', false, 'capabilities', false)
  FROM auth.users WHERE id=auth.uid() AND public.media_admin_authorized();
$$;

CREATE OR REPLACE FUNCTION public.media_sso_admin_set_account(
  p_target uuid, p_revision bigint, p_disabled boolean, p_request_id uuid, p_reason text DEFAULT NULL
)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE before_row public.media_accounts; after_row public.media_accounts; receipt public.media_admin_audit;
  v_reason text := btrim(p_reason);
BEGIN
  PERFORM media_private.sso_require_admin(p_target);
  IF p_target IS NULL OR p_request_id IS NULL OR p_revision IS NULL OR p_disabled IS NULL OR length(v_reason) NOT BETWEEN 1 AND 500
  THEN RAISE invalid_parameter_value; END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended(p_target::text, 81));
  PERFORM pg_advisory_xact_lock(hashtextextended(auth.uid()::text || p_request_id::text, 82));
  SELECT * INTO receipt FROM public.media_admin_audit WHERE actor_id=auth.uid() AND request_id=p_request_id;
  IF FOUND THEN
    IF receipt.action <> 'account-state' OR receipt.target_id <> p_target::text OR
       (receipt.after_data->>'disabled')::boolean IS DISTINCT FROM p_disabled OR
       receipt.after_data->>'reason' IS DISTINCT FROM v_reason
    THEN RAISE EXCEPTION 'Account operation conflict' USING ERRCODE='PT409'; END IF;
    RETURN jsonb_build_object('account', receipt.after_data - 'reason', 'scope', 'media');
  END IF;
  -- 只拦新的请求：停用成功之后对方又成了管理员，原样重放仍要拿到当时的结果
  IF p_disabled AND media_private.sso_media_user(p_target,'admin')
  THEN RAISE EXCEPTION 'Administrator accounts cannot be disabled' USING ERRCODE='23514'; END IF;
  SELECT * INTO before_row FROM public.media_accounts WHERE user_id=p_target FOR UPDATE;
  IF COALESCE(before_row.revision,0)<>p_revision THEN RAISE EXCEPTION 'Account revision conflict' USING ERRCODE='PT409'; END IF;
  INSERT INTO public.media_accounts(user_id,disabled,revision,auth_state) VALUES (p_target,p_disabled,1,'unchanged')
  ON CONFLICT (user_id) DO UPDATE SET disabled=p_disabled,revision=public.media_accounts.revision+1,
    auth_state='unchanged',updated_at=now() RETURNING * INTO after_row;
  INSERT INTO public.media_admin_audit(actor_id,action,target_id,request_id,before_data,after_data)
  VALUES (auth.uid(),'account-state',p_target::text,p_request_id,to_jsonb(before_row),
    to_jsonb(after_row) || CASE WHEN v_reason IS NULL THEN '{}'::jsonb ELSE jsonb_build_object('reason',v_reason) END);
  RETURN jsonb_build_object('account',to_jsonb(after_row),'scope','media');
END;
$$;

CREATE OR REPLACE FUNCTION public.media_sso_admin_credit_read(
  p_target uuid, p_before bigint DEFAULT NULL, p_page integer DEFAULT NULL, p_limit integer DEFAULT 50
)
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = '' AS $$
DECLARE balance_row public.media_credit_accounts; v_entries jsonb; v_result jsonb;
BEGIN
  PERFORM media_private.sso_require_admin(p_target);
  IF p_target IS NULL OR p_page NOT BETWEEN 1 AND 1000000 OR p_limit IS NULL OR p_limit NOT BETWEEN 1 AND 100
  THEN RAISE invalid_parameter_value; END IF;
  SELECT * INTO balance_row FROM public.media_credit_accounts WHERE user_id=p_target;
  SELECT COALESCE(jsonb_agg(to_jsonb(l) ORDER BY l.id DESC),'[]'::jsonb) INTO v_entries FROM (
    SELECT * FROM public.media_credit_ledger WHERE user_id=p_target AND (p_before IS NULL OR id<p_before)
    ORDER BY id DESC LIMIT p_limit OFFSET (COALESCE(p_page,1)-1)::bigint*p_limit) l;
  v_result := jsonb_build_object('account',jsonb_build_object('balance',COALESCE(balance_row.balance,0),
    'reserved',COALESCE(balance_row.reserved,0),'available',COALESCE(balance_row.balance-balance_row.reserved,0)),
    'entries',v_entries);
  IF p_page IS NULL THEN RETURN v_result; END IF;
  RETURN v_result || jsonb_build_object('page',p_page,'perPage',p_limit,
    'total',(SELECT count(*) FROM public.media_credit_ledger WHERE user_id=p_target AND (p_before IS NULL OR id<p_before)),
    'people',media_private.sso_people(ARRAY(
      SELECT p_target UNION SELECT (entry->>'actor_id')::uuid FROM jsonb_array_elements(v_entries) entry)));
END;
$$;

CREATE OR REPLACE FUNCTION public.media_sso_admin_credit_adjust(p_target uuid, p_delta integer, p_reason text, p_request_id uuid)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
BEGIN
  PERFORM media_private.sso_require_admin(p_target);
  RETURN jsonb_build_object('entry', public.media_admin_adjust_credits(auth.uid(),p_target,p_delta,p_reason,p_request_id));
END;
$$;

-- 按邮箱只找得到后台看得到的账号，否则能拿它试出别的应用有哪些账号。
CREATE OR REPLACE FUNCTION public.media_sso_admin_audit(
  p_page integer DEFAULT NULL, p_limit integer DEFAULT 50, p_action text DEFAULT NULL, p_query text DEFAULT '',
  p_from timestamptz DEFAULT NULL, p_to timestamptz DEFAULT NULL
)
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = '' AS $$
DECLARE v_query text := lower(btrim(p_query)); v_limit integer := CASE WHEN p_page IS NULL THEN 100 ELSE p_limit END;
  v_result jsonb;
BEGIN
  PERFORM media_private.sso_require_admin();
  IF p_page NOT BETWEEN 1 AND 1000000 OR p_limit IS NULL OR p_limit NOT BETWEEN 1 AND 100
    OR p_action !~ '^[a-z][a-z0-9-]{0,63}$' OR p_query IS NULL OR length(p_query)>254 OR p_from>=p_to
  THEN RAISE invalid_parameter_value; END IF;
  WITH named AS (
    SELECT u.id FROM auth.users u
    WHERE v_query<>'' AND position(v_query in lower(coalesce(u.email,'')))>0 AND media_private.sso_media_user(u.id,'use')
  ), matching AS (
    SELECT a.id, a.actor_id, a.target_id FROM public.media_admin_audit a
    WHERE (p_action IS NULL OR a.action=p_action)
      AND (p_from IS NULL OR a.created_at>=p_from) AND (p_to IS NULL OR a.created_at<p_to)
      AND (v_query='' OR position(v_query in a.actor_id::text)>0 OR position(v_query in lower(a.target_id))>0
        OR a.actor_id IN (SELECT named.id FROM named) OR a.target_id IN (SELECT named.id::text FROM named))
  ), page AS (SELECT * FROM matching ORDER BY id DESC LIMIT v_limit OFFSET (COALESCE(p_page,1)-1)::bigint*v_limit)
  SELECT jsonb_build_object(
    'entries',COALESCE((SELECT jsonb_agg(to_jsonb(a) ORDER BY a.id DESC)
      FROM public.media_admin_audit a WHERE a.id IN (SELECT page.id FROM page)),'[]'::jsonb),
    'page',p_page,'perPage',v_limit,'total',(SELECT count(*) FROM matching),
    'people',media_private.sso_people(ARRAY(SELECT page.actor_id FROM page UNION
      SELECT CASE WHEN page.target_id ~ '^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$' THEN page.target_id::uuid END FROM page)))
  INTO v_result;
  IF p_page IS NULL THEN RETURN jsonb_build_object('entries',v_result->'entries'); END IF;
  RETURN v_result;
END;
$$;
CREATE OR REPLACE FUNCTION public.media_sso_admin_rollbacks(p_ids uuid[])
RETURNS jsonb LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $$
  SELECT COALESCE(jsonb_agg(target_id),'[]'::jsonb) FROM public.media_admin_audit
  WHERE public.media_admin_authorized() AND actor_id=auth.uid() AND action='config-commit-rollback'
    AND cardinality(p_ids) BETWEEN 1 AND 100 AND target_id=ANY(p_ids::text[]);
$$;
REVOKE ALL ON FUNCTION public.media_sso_admin_users(text,integer,integer,text), public.media_sso_admin_account(),
  public.media_sso_admin_set_account(uuid,bigint,boolean,uuid,text), public.media_sso_admin_credit_read(uuid,bigint,integer,integer),
  public.media_sso_admin_credit_adjust(uuid,integer,text,uuid),
  public.media_sso_admin_audit(integer,integer,text,text,timestamptz,timestamptz), public.media_sso_admin_rollbacks(uuid[])
  FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.media_sso_admin_users(text,integer,integer,text), public.media_sso_admin_account(),
  public.media_sso_admin_set_account(uuid,bigint,boolean,uuid,text), public.media_sso_admin_credit_read(uuid,bigint,integer,integer),
  public.media_sso_admin_credit_adjust(uuid,integer,text,uuid),
  public.media_sso_admin_audit(integer,integer,text,text,timestamptz,timestamptz), public.media_sso_admin_rollbacks(uuid[])
  TO authenticated;

-- 账号注销。本人在登录平台注销以后，平台以数据库属主的身份调 erase_account，再删账号；这里报错，那边整个退回，改好再来。
-- 顺序：先用存储接口删掉 account_objects 列出的原图，再清数据。原图不能在这里删：删表里的行不会删掉文件。
-- 两个函数都能动任何人的数据，接口的任何角色都不能执行。
CREATE OR REPLACE FUNCTION media_private.account_objects(p_user uuid)
RETURNS SETOF text LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $$
  SELECT o.name FROM storage.objects o WHERE o.bucket_id = 'aiao-media-images' AND split_part(o.name, '/', 1) = p_user::text;
$$;
-- 只清这一个人的，可以重跑。账务去掉身份后保留：金额、余额、时间和任务类型不变，账号清空，管理员手写的原因换成固定的字。
-- 管过后台的人另外处理：工作区里是大家共用的模型和模板，操作记录里的执行人也要留，所以在这里拒绝。
CREATE OR REPLACE FUNCTION media_private.erase_account(p_user uuid)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  v_workspaces uuid[];
  v_records text[];
  v_branches text[];
  v_log regclass;
  v_member boolean := false;
BEGIN
  IF p_user IS NULL THEN RAISE EXCEPTION 'Account required' USING ERRCODE = '22023'; END IF;
  PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(p_user::text, 0));
  v_workspaces := ARRAY(SELECT w.id FROM public.media_workspaces w WHERE w.owner_id = p_user);

  -- 工作台是另外装的，没装时没有这张表
  IF pg_catalog.to_regclass('rx_team.members') IS NOT NULL THEN
    EXECUTE 'SELECT EXISTS (SELECT 1 FROM rx_team.members m WHERE m.user_id = $1)' INTO v_member USING p_user::text;
  END IF;
  IF v_member OR EXISTS (SELECT 1 FROM public.media_admin_memberships m WHERE m.user_id = p_user)
    OR EXISTS (SELECT 1 FROM public.media_admin_audit a WHERE a.actor_id = p_user)
    OR EXISTS (SELECT 1 FROM public.media_config_commits c WHERE c.author_id = p_user)
    OR EXISTS (SELECT 1 FROM public.media_prompt_templates t WHERE t."workspaceId" = ANY (v_workspaces))
    OR EXISTS (SELECT 1 FROM public.media_provider_policies t WHERE t."workspaceId" = ANY (v_workspaces))
    OR EXISTS (SELECT 1 FROM public.media_platform_models t WHERE t."workspaceId" = ANY (v_workspaces))
  THEN RAISE EXCEPTION 'This account has managed Media; its records need a handover first' USING ERRCODE = '23514'; END IF;
  IF EXISTS (SELECT 1 FROM media_private.account_objects(p_user)) THEN
    RAISE EXCEPTION 'Delete the originals through the storage API first' USING ERRCODE = 'PT409';
  END IF;
  -- 任务最长保留 24 小时，更久还没有结果的不会再来结算
  IF EXISTS (SELECT 1 FROM public.media_credit_reservations r
    WHERE r.user_id = p_user AND r.state = 'reserved' AND r.created_at > pg_catalog.now() - interval '24 hours')
  THEN RAISE EXCEPTION 'A generation task is still running' USING ERRCODE = 'PT409'; END IF;

  UPDATE public.media_credit_reservations SET state = 'released' WHERE user_id = p_user AND state = 'reserved';
  UPDATE public.media_credit_reservations SET user_id = NULL, fingerprint = '', token_hash = '' WHERE user_id = p_user;
  UPDATE public.media_credit_ledger SET user_id = NULL, actor_id = NULLIF(actor_id, p_user),
    reason = CASE source WHEN 'admin' THEN '账号已注销' ELSE reason END WHERE user_id = p_user;
  UPDATE public.media_admin_audit SET target_id = '已注销账号', before_data = before_data - ARRAY['user_id', 'reason'],
    after_data = after_data - ARRAY['user_id', 'reason'] WHERE target_id = p_user::text;

  v_records := ARRAY(SELECT r.id::text FROM public.media_sync_records r WHERE r."workspaceId" = ANY (v_workspaces));
  v_branches := ARRAY(SELECT b."branchId" FROM public.rx_branch_owner b WHERE b."ownerId" = p_user);
  -- 记录、原图登记、删除和重新上传的登记都跟着工作区一起删
  DELETE FROM public.media_workspaces WHERE owner_id = p_user;
  DELETE FROM public.media_task_reports WHERE owner_id = p_user;
  DELETE FROM media_private.deletion_requests WHERE owner = p_user;
  DELETE FROM public.media_credit_accounts WHERE user_id = p_user;
  DELETE FROM public.media_profiles WHERE user_id = p_user;
  DELETE FROM public.media_accounts WHERE user_id = p_user;
  -- 变更日志和历史里有记录的全文。上面的删除也会写日志，所以放在最后。
  -- 日志里的实体名可能和记录对不上，按记录找不到；历史写着是谁推的，照它找到对应的那条日志
  -- 升级时换下来的旧日志另外存着，里面一样有全文，和现在的日志一起清。rx:void 是退回旧版时补的记号，写着是谁推的
  FOR v_log IN
    SELECT c.oid::regclass FROM pg_catalog.pg_class c WHERE c.relnamespace = 'public'::regnamespace AND c.relkind = 'r'
      AND c.relname ~ '^rx_change(_before_rebuild(_[0-9]+)?)?$'
  LOOP
    EXECUTE pg_catalog.format('DELETE FROM %s c USING public.rx_change_history h
      WHERE h.actor = $1 AND c.id = h."changeId" AND c.namespace = h.namespace AND c.entity = h.entity AND c."entityId" = h."entityId"', v_log)
      USING p_user;
    EXECUTE pg_catalog.format('DELETE FROM %s c WHERE (c.namespace IN (''public'', ''rx:void'') AND c.entity = ''MediaSyncRecord''
      AND c."entityId" = ANY ($1)) OR c.bucket = ANY ($2) OR c."branchId" = ANY ($3)', v_log)
      USING v_records, ARRAY['user:' || p_user::text, 'rx:void:' || p_user::text], v_branches;
  END LOOP;
  -- 推送的回执和设备编号按账号记。升级时从旧日志补的回执，查不到归谁的按记录找
  DELETE FROM public.rx_push_receipt r WHERE r."ownerId" = p_user::text OR (r."ownerId" = '' AND r."entityId" = ANY (v_records));
  DELETE FROM public.rx_push_client WHERE "ownerId" = p_user::text;
  DELETE FROM public.rx_change_history h WHERE (h.namespace = 'public' AND h.entity = 'MediaSyncRecord' AND h."entityId" = ANY (v_records))
    OR h.bucket = 'user:' || p_user::text OR h."branchId" = ANY (v_branches) OR h.actor = p_user;
  DELETE FROM public.rx_branch_owner WHERE "ownerId" = p_user;
END;
$$;
REVOKE ALL ON FUNCTION media_private.account_objects(uuid), media_private.erase_account(uuid)
  FROM PUBLIC, anon, authenticated, service_role;
-- 列出引用账号的每张表：新加一张而没有写进来，平台会停下来，不会留下没清的数据。
SELECT platform_registry.register_app_erasure(b.app_id, 'media_private.erase_account(uuid)'::regprocedure, ARRAY[
  'public.media_accounts', 'public.media_admin_memberships', 'public.media_binding_requests', 'public.media_config_commits',
  'public.media_config_projection_commits', 'public.media_config_records', 'public.media_credit_accounts',
  'public.media_credit_ledger', 'public.media_credit_reservations', 'public.media_file_records', 'public.media_image_deletions',
  'public.media_installation_state', 'public.media_platform_configuration', 'public.media_profiles', 'public.media_task_reports',
  'public.media_workspaces', 'media_private.provider_credentials']::regclass[])
FROM media_private.sso_binding b;

-- 后台凭据无表权限，只执行媒体任务结算和读取媒体供应商配置。
DO $$ BEGIN
  IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname='media_sso_runtime') THEN
    CREATE ROLE media_sso_runtime NOLOGIN NOINHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS;
  END IF;
  IF EXISTS (SELECT FROM pg_roles WHERE rolname='media_sso_runtime' AND
    (rolcanlogin OR rolinherit OR rolsuper OR rolcreatedb OR rolcreaterole OR rolreplication OR rolbypassrls))
    OR EXISTS (SELECT FROM pg_auth_members m JOIN pg_roles r ON r.oid=m.member WHERE r.rolname='media_sso_runtime')
  THEN RAISE EXCEPTION 'Media runtime role is not isolated'; END IF;
END $$;
CREATE OR REPLACE FUNCTION media_private.sso_runtime_configuration()
RETURNS jsonb LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $$
  SELECT jsonb_build_object('revision', revision, 'models', models, 'capabilities', capabilities)
    FROM public.media_platform_configuration WHERE id='default';
$$;
CREATE OR REPLACE FUNCTION media_private.sso_runtime_target_ready(p_app text, p_client uuid)
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $$
  SELECT EXISTS (SELECT FROM media_private.sso_binding b JOIN platform_registry.apps a USING (app_id)
    JOIN public.tenants t ON t.id=b.tenant_id
    WHERE b.app_id=p_app AND a.oauth_client_id=p_client AND a.status='active' AND a.auth_mode='shared' AND t.status='active');
$$;
REVOKE ALL ON FUNCTION media_private.sso_runtime_target_ready(text,uuid) FROM PUBLIC, anon, authenticated, service_role;

CREATE OR REPLACE FUNCTION media_private.sso_runtime_ready(p_app text, p_client uuid)
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $$
  SELECT media_private.sso_runtime_target_ready(p_app,p_client)
    AND EXISTS (SELECT 1 FROM pg_roles r WHERE r.rolname=session_user AND r.rolcanlogin
      AND NOT (r.rolsuper OR r.rolbypassrls OR r.rolcreatedb OR r.rolcreaterole OR r.rolreplication)
      AND pg_has_role(r.oid,'media_sso_runtime','USAGE')
      AND NOT EXISTS (SELECT 1 FROM pg_auth_members m WHERE m.member=r.oid AND m.roleid<>'media_sso_runtime'::regrole));
$$;
REVOKE ALL ON FUNCTION media_private.sso_runtime_configuration(), media_private.sso_runtime_ready(text,uuid)
  FROM PUBLIC, anon, authenticated, service_role;
GRANT USAGE ON SCHEMA media_private, public TO media_sso_runtime;
-- media_reserve_task 和五个参数的两个留给还没升级的 API。
GRANT EXECUTE ON FUNCTION media_private.sso_runtime_configuration(), media_private.sso_runtime_ready(text,uuid),
  public.media_reserve_task(uuid,uuid,integer,text,text,text,text,text), public.media_abort_task(uuid,uuid,integer,text,text,text,text,text),
  public.media_reserve_credits(uuid,uuid,integer,text,text), public.media_abort_credits(uuid,uuid,integer,text,text),
  public.media_reserve_generation(uuid,uuid,integer,text,text,text,text,text), public.media_finish_generation(uuid),
  public.media_generation_limits(), public.media_settle_credits(uuid,boolean) TO media_sso_runtime;
NOTIFY pgrst, 'reload schema';
COMMIT;
