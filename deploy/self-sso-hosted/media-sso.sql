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
  IF pg_catalog.obj_description('media_private'::regnamespace, 'pg_namespace') IS DISTINCT FROM 'aiao-media schema 30'
    OR NOT EXISTS (SELECT 1 FROM media_private.sso_binding b JOIN platform_registry.apps a USING (app_id)
      JOIN public.tenants t ON t.id = b.tenant_id
      WHERE b.app_id = current_setting('media.expected_app') AND b.tenant_id::text = current_setting('media.expected_tenant')
        AND a.auth_mode = 'shared' AND a.oauth_client_id IS NOT NULL AND a.status IN ('active','disabled') AND t.status = 'active')
  THEN RAISE EXCEPTION 'Media SSO requires schema 30 and the same registered app and tenant'; END IF;
END $$;

CREATE OR REPLACE FUNCTION media_private.sso_permission(p_action text)
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $$
  SELECT COALESCE((SELECT public.platform_has_shared_app_permission(b.app_id, b.tenant_id,
    b.app_id || ':workspace:' || p_action) FROM media_private.sso_binding b), false);
$$;
REVOKE ALL ON FUNCTION media_private.sso_permission(text) FROM PUBLIC, anon, authenticated, service_role;

CREATE OR REPLACE FUNCTION media_private.account_enabled()
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $$
  SELECT auth.uid() IS NOT NULL AND media_private.sso_permission('use')
    AND NOT EXISTS (SELECT 1 FROM public.media_accounts a WHERE a.user_id = auth.uid() AND a.disabled);
$$;

CREATE OR REPLACE FUNCTION public.media_sso_member_authorized()
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $$
  SELECT media_private.account_enabled();
$$;

CREATE OR REPLACE FUNCTION public.media_admin_authorized(p_actor uuid)
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $$
  SELECT p_actor IS NOT NULL AND p_actor = auth.uid() AND media_private.sso_permission('admin')
    AND NOT EXISTS (SELECT 1 FROM public.media_accounts a WHERE a.user_id = p_actor AND a.disabled);
$$;

CREATE OR REPLACE FUNCTION public.media_admin_authorized()
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $$
  SELECT public.media_admin_authorized(auth.uid());
$$;
REVOKE ALL ON FUNCTION public.media_sso_member_authorized() FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.media_sso_member_authorized() TO authenticated;

-- 与各表现有所有者、字段和版本策略取交集；不放宽任何既有允许策略。
DO $$
DECLARE rel record;
BEGIN
  FOR rel IN SELECT c.relname FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
    WHERE n.nspname='public' AND c.relkind IN ('r','p') AND c.relrowsecurity
      AND (left(c.relname,6)='media_' OR left(c.relname,3)='rx_')
      AND c.relname <> 'media_public_content'
  LOOP
    EXECUTE format('DROP POLICY IF EXISTS media_sso_session ON public.%I', rel.relname);
    EXECUTE format('CREATE POLICY media_sso_session ON public.%I AS RESTRICTIVE FOR ALL TO authenticated '
      'USING ((SELECT media_private.account_enabled())) WITH CHECK ((SELECT media_private.account_enabled()))', rel.relname);
  END LOOP;
END $$;

DROP POLICY IF EXISTS media_sso_objects ON storage.objects;
CREATE POLICY media_sso_objects ON storage.objects AS RESTRICTIVE FOR ALL TO authenticated
  USING (bucket_id <> 'aiao-media-images' OR (SELECT media_private.account_enabled()))
  WITH CHECK (bucket_id <> 'aiao-media-images' OR (SELECT media_private.account_enabled()));

-- 历史 RPC 是 SECURITY DEFINER，不能依赖当前行的 RLS；删除历史也按历史里的工作区判定所有权。
CREATE OR REPLACE FUNCTION public.rx_caller_can_edit(p_namespace text, p_entity text, p_row jsonb)
RETURNS boolean LANGUAGE sql STABLE SECURITY INVOKER SET search_path = '' AS $$
  SELECT CASE WHEN p_namespace <> 'public' OR NOT COALESCE(p_row->>'workspaceId' ~ '^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$',false) THEN false
    WHEN p_entity='MediaSyncRecord' THEN media_private.owns_workspace((p_row->>'workspaceId')::uuid)
    WHEN p_entity IN ('MediaPromptTemplate','MediaProviderPolicy','MediaPlatformModel')
      THEN public.media_admin_authorized() AND media_private.owns_workspace((p_row->>'workspaceId')::uuid)
    ELSE false END;
$$;
REVOKE ALL ON FUNCTION public.rx_caller_can_edit(text,text,jsonb) FROM PUBLIC, anon, authenticated;

-- Rx 广播只发送给写入者的私有频道；共享频道不发送任何记录标识。
CREATE OR REPLACE FUNCTION public.rx_change_broadcast()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE batch jsonb;
BEGIN
  IF NOT media_private.account_enabled() OR to_regprocedure('realtime.send(jsonb,text,text,boolean)') IS NULL THEN RETURN NULL; END IF;
  FOR batch IN SELECT jsonb_agg(jsonb_build_object('namespace', n.namespace,'entity',n.entity,'entityId',n."entityId",
      'type',n.type,'branchId',n."branchId",'clientId',n."clientId",'createdAt',n."createdAt") ORDER BY n.id)
    FROM (SELECT inserted.*, (row_number() OVER (ORDER BY id)-1)/200 AS batch_no FROM inserted) n GROUP BY n.batch_no
  LOOP
    PERFORM realtime.send(jsonb_build_object('changes',batch),'changes','rx:changes:bucket:user:' || auth.uid()::text,true);
  END LOOP;
  RETURN NULL;
END;
$$;
DROP POLICY IF EXISTS media_sso_realtime ON realtime.messages;
CREATE POLICY media_sso_realtime ON realtime.messages AS RESTRICTIVE FOR SELECT TO authenticated USING (
  (topic NOT LIKE 'rx:changes%') OR ((SELECT media_private.account_enabled())
    AND topic IN ('rx:changes', 'rx:changes:bucket:public', 'rx:changes:bucket:user:' || (SELECT auth.uid())::text))
);

-- 管理范围固定为部署组织的 Media 成员，不调用中央 Auth 管理接口。
CREATE OR REPLACE FUNCTION media_private.sso_media_user(p_user uuid, p_action text)
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $$
  SELECT COALESCE((SELECT platform_registry.user_has_tenant_permission(p_user, b.tenant_id,
    b.app_id || ':workspace:' || p_action) FROM media_private.sso_binding b), false);
$$;
REVOKE ALL ON FUNCTION media_private.sso_media_user(uuid,text) FROM PUBLIC, anon, authenticated, service_role;

CREATE OR REPLACE FUNCTION media_private.sso_require_admin(p_target uuid DEFAULT NULL)
RETURNS void LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = '' AS $$
BEGIN
  IF NOT public.media_admin_authorized() OR (p_target IS NOT NULL AND NOT media_private.sso_media_user(p_target,'use'))
  THEN RAISE insufficient_privilege; END IF;
END;
$$;
REVOKE ALL ON FUNCTION media_private.sso_require_admin(uuid) FROM PUBLIC, anon, authenticated, service_role;

CREATE OR REPLACE FUNCTION public.media_sso_admin_users(p_query text, p_page integer, p_limit integer)
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = '' AS $$
BEGIN
  PERFORM media_private.sso_require_admin();
  IF length(p_query)>254 OR p_page NOT BETWEEN 1 AND 1000000 OR p_limit NOT BETWEEN 1 AND 100
    OR p_query IS NULL OR p_page IS NULL OR p_limit IS NULL THEN RAISE invalid_parameter_value; END IF;
  RETURN (WITH candidates AS (
    SELECT u.id, u.email, u.created_at AS "createdAt", u.last_sign_in_at AS "lastSignInAt",
      NULL::text AS "bannedUntil", COALESCE(a.disabled,false) AS disabled, COALESCE(a.revision,0) AS revision,
      'unchanged'::text AS "authState"
    FROM media_private.sso_binding b JOIN platform_registry.tenant_memberships m ON m.tenant_id=b.tenant_id
    JOIN auth.users u ON u.id=m.user_id LEFT JOIN public.media_accounts a ON a.user_id=u.id
    WHERE media_private.sso_media_user(u.id,'use') AND
      (p_query='' OR position(lower(p_query) in lower(coalesce(u.email,'')))>0 OR position(p_query in u.id::text)>0)
  ), page AS (SELECT * FROM candidates ORDER BY email,id LIMIT p_limit OFFSET (p_page-1)*p_limit)
  SELECT jsonb_build_object('users',COALESCE((SELECT jsonb_agg(to_jsonb(page)) FROM page),'[]'::jsonb),
    'page',p_page,'perPage',p_limit,'total',(SELECT count(*) FROM candidates)));
END;
$$;

CREATE OR REPLACE FUNCTION public.media_sso_admin_account()
RETURNS jsonb LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $$
  SELECT jsonb_build_object('userId', id, 'email', email, 'createdAt', created_at, 'lastSignInAt', last_sign_in_at)
  FROM auth.users WHERE id=auth.uid() AND public.media_admin_authorized();
$$;

CREATE OR REPLACE FUNCTION public.media_sso_admin_set_account(p_target uuid, p_revision bigint, p_disabled boolean, p_request_id uuid)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE before_row public.media_accounts; after_row public.media_accounts; receipt public.media_admin_audit;
BEGIN
  PERFORM media_private.sso_require_admin(p_target);
  IF p_target IS NULL OR p_request_id IS NULL OR p_revision IS NULL OR p_disabled IS NULL THEN RAISE invalid_parameter_value; END IF;
  IF p_disabled AND media_private.sso_media_user(p_target,'admin') THEN RAISE insufficient_privilege; END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended(p_target::text, 81));
  PERFORM pg_advisory_xact_lock(hashtextextended(auth.uid()::text || p_request_id::text, 82));
  SELECT * INTO receipt FROM public.media_admin_audit WHERE actor_id=auth.uid() AND request_id=p_request_id;
  IF FOUND THEN
    IF receipt.action <> 'account-state' OR receipt.target_id <> p_target::text OR
       (receipt.after_data->>'disabled')::boolean IS DISTINCT FROM p_disabled
    THEN RAISE EXCEPTION 'Account operation conflict' USING ERRCODE='PT409'; END IF;
    RETURN jsonb_build_object('account', receipt.after_data, 'scope', 'media');
  END IF;
  SELECT * INTO before_row FROM public.media_accounts WHERE user_id=p_target FOR UPDATE;
  IF COALESCE(before_row.revision,0)<>p_revision THEN RAISE EXCEPTION 'Account revision conflict' USING ERRCODE='PT409'; END IF;
  INSERT INTO public.media_accounts(user_id,disabled,revision,auth_state) VALUES (p_target,p_disabled,1,'unchanged')
  ON CONFLICT (user_id) DO UPDATE SET disabled=p_disabled,revision=public.media_accounts.revision+1,
    auth_state='unchanged',updated_at=now() RETURNING * INTO after_row;
  INSERT INTO public.media_admin_audit(actor_id,action,target_id,request_id,before_data,after_data)
  VALUES (auth.uid(),'account-state',p_target::text,p_request_id,to_jsonb(before_row),to_jsonb(after_row));
  RETURN jsonb_build_object('account',to_jsonb(after_row),'scope','media');
END;
$$;

CREATE OR REPLACE FUNCTION public.media_sso_admin_credit_read(p_target uuid, p_before bigint DEFAULT NULL)
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = '' AS $$
DECLARE balance_row public.media_credit_accounts;
BEGIN
  PERFORM media_private.sso_require_admin(p_target);
  SELECT * INTO balance_row FROM public.media_credit_accounts WHERE user_id=p_target;
  RETURN jsonb_build_object('account',jsonb_build_object('balance',COALESCE(balance_row.balance,0),
    'reserved',COALESCE(balance_row.reserved,0),'available',COALESCE(balance_row.balance-balance_row.reserved,0)),
    'entries',COALESCE((SELECT jsonb_agg(to_jsonb(l) ORDER BY l.id DESC) FROM (
      SELECT * FROM public.media_credit_ledger WHERE user_id=p_target AND (p_before IS NULL OR id<p_before)
      ORDER BY id DESC LIMIT 50) l),'[]'::jsonb));
END;
$$;

CREATE OR REPLACE FUNCTION public.media_sso_admin_credit_adjust(p_target uuid, p_delta integer, p_reason text, p_request_id uuid)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
BEGIN
  PERFORM media_private.sso_require_admin(p_target);
  RETURN jsonb_build_object('entry', public.media_admin_adjust_credits(auth.uid(),p_target,p_delta,p_reason,p_request_id));
END;
$$;

CREATE OR REPLACE FUNCTION public.media_sso_admin_audit()
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = '' AS $$
BEGIN
  PERFORM media_private.sso_require_admin();
  RETURN (SELECT jsonb_build_object('entries', COALESCE(jsonb_agg(to_jsonb(a) ORDER BY a.id DESC),'[]'::jsonb))
    FROM (SELECT * FROM public.media_admin_audit ORDER BY id DESC LIMIT 100) a);
END;
$$;
CREATE OR REPLACE FUNCTION public.media_sso_admin_rollbacks(p_ids uuid[])
RETURNS jsonb LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $$
  SELECT COALESCE(jsonb_agg(target_id),'[]'::jsonb) FROM public.media_admin_audit
  WHERE public.media_admin_authorized() AND actor_id=auth.uid() AND action='config-commit-rollback'
    AND cardinality(p_ids) BETWEEN 1 AND 100 AND target_id=ANY(p_ids::text[]);
$$;
REVOKE ALL ON FUNCTION public.media_sso_admin_users(text,integer,integer), public.media_sso_admin_account(),
  public.media_sso_admin_set_account(uuid,bigint,boolean,uuid), public.media_sso_admin_credit_read(uuid,bigint),
  public.media_sso_admin_credit_adjust(uuid,integer,text,uuid), public.media_sso_admin_audit(), public.media_sso_admin_rollbacks(uuid[])
  FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.media_sso_admin_users(text,integer,integer), public.media_sso_admin_account(),
  public.media_sso_admin_set_account(uuid,bigint,boolean,uuid), public.media_sso_admin_credit_read(uuid,bigint),
  public.media_sso_admin_credit_adjust(uuid,integer,text,uuid), public.media_sso_admin_audit(), public.media_sso_admin_rollbacks(uuid[])
  TO authenticated;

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
GRANT EXECUTE ON FUNCTION media_private.sso_runtime_configuration(), media_private.sso_runtime_ready(text,uuid),
  public.media_reserve_credits(uuid,uuid,integer,text,text), public.media_abort_credits(uuid,uuid,integer,text,text),
  public.media_settle_credits(uuid,boolean) TO media_sso_runtime;
NOTIFY pgrst, 'reload schema';
COMMIT;
