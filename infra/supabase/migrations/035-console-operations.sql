BEGIN;

-- 后台看得到、操作得到哪些账号。账号库归媒体独用时是全部；联合部署（有 sso_binding 表）的账号库还有别的应用，
-- 在 media-sso.sql 换成只限本组织的版本之前一个也没有。
-- 故意不带 SET 和 SECURITY DEFINER：这样才会展开进外层查询。只由下面以属主身份执行的函数调用，并且写在 FROM 里。
CREATE OR REPLACE FUNCTION media_private.console_accounts()
RETURNS SETOF uuid LANGUAGE sql STABLE AS $$
  SELECT u.id FROM auth.users u WHERE pg_catalog.to_regclass('media_private.sso_binding') IS NULL;
$$;
-- 这个账号能不能进后台、能不能当成员，不看当前令牌。停用和邮箱由调用处另外查。
CREATE OR REPLACE FUNCTION media_private.console_admits(p_user uuid)
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $$
  SELECT pg_catalog.to_regclass('media_private.sso_binding') IS NULL;
$$;
-- 算不算管理员：用户列表的标记，和「管理员停用不了」都看它。
CREATE OR REPLACE FUNCTION media_private.console_administrator(p_user uuid)
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $$
  SELECT EXISTS (SELECT 1 FROM public.media_admin_memberships m WHERE m.user_id = p_user AND m.enabled);
$$;
-- 覆盖 032 的版本：那一版认出联合部署就一律拒绝，现在改由账号范围来限制。
CREATE OR REPLACE FUNCTION media_private.console_require_admin(p_target uuid DEFAULT NULL)
RETURNS void LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = '' AS $$
BEGIN
  IF NOT public.media_admin_authorized() THEN
    RAISE EXCEPTION 'Administrator authorization required' USING ERRCODE = '42501';
  END IF;
  IF p_target IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM media_private.console_accounts() a(id) WHERE a.id = p_target
  ) THEN
    RAISE EXCEPTION 'Account not found' USING ERRCODE = 'PT404';
  END IF;
END;
$$;
REVOKE ALL ON FUNCTION media_private.console_accounts(), media_private.console_admits(uuid),
  media_private.console_administrator(uuid), media_private.console_require_admin(uuid)
  FROM PUBLIC, anon, authenticated, service_role;

-- 用户、积分流水和操作记录的服务端分页、筛选与余额。新参数排在最后并带默认值，旧页面照样能调。
-- 参数变多就是另一个签名，要先删掉 032 的旧签名，否则 PostgREST 分不清该调哪一个。

-- 页面上出现的账号的邮箱和名称，按账号标识取。已删除的、不在后台范围里的账号和运维命令的全零标识不在里面，页面直接显示标识。
CREATE OR REPLACE FUNCTION media_private.console_people(p_ids uuid[])
RETURNS jsonb LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $$
  SELECT COALESCE(pg_catalog.jsonb_object_agg(
    u.id::text, pg_catalog.jsonb_build_object('email', u.email, 'displayName', p.display_name)
  ), '{}'::jsonb)
  FROM auth.users u LEFT JOIN public.media_profiles p ON p.user_id = u.id
  WHERE u.id = ANY(p_ids) AND u.id IN (SELECT a.id FROM media_private.console_accounts() a(id));
$$;
REVOKE ALL ON FUNCTION media_private.console_people(uuid[]) FROM PUBLIC, anon, authenticated, service_role;

-- 当前账号的身份和角色。编辑者和审核者也要用，所以只要求能进后台；没有角色时 role 为空，由页面显示无权限。
-- workbench 表示工作台已经启用，页面据此决定要不要显示内容和协作的入口。
CREATE OR REPLACE FUNCTION public.media_console_account()
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = '' AS $$
BEGIN
  IF NOT media_private.console_access() THEN
    RAISE EXCEPTION 'Console access required' USING ERRCODE = '42501';
  END IF;
  RETURN (
    SELECT pg_catalog.jsonb_build_object(
      'userId', u.id, 'email', u.email, 'createdAt', u.created_at, 'lastSignInAt', u.last_sign_in_at,
      'role', media_private.console_role(), 'workbench', EXISTS (SELECT 1 FROM media_private.workbench)
    ) FROM auth.users u WHERE u.id = auth.uid()
  );
END;
$$;

-- p_status 只看媒体访问：active 正常，disabled 已停用。p_candidates 只留能加为成员的，单独部署时是全部。
-- 余额、名称和管理员标记只为这一页的账号去查。联合部署的登录限制归中央的账号服务管，不返回。
DROP FUNCTION IF EXISTS public.media_console_users(text, integer, integer),
  public.media_console_users(text, integer, integer, text);
CREATE OR REPLACE FUNCTION public.media_console_users(
  p_query text DEFAULT '', p_page integer DEFAULT 1, p_limit integer DEFAULT 25, p_status text DEFAULT NULL,
  p_candidates boolean DEFAULT false
)
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = '' AS $$
DECLARE v_query text := lower(btrim(p_query));
BEGIN
  PERFORM media_private.console_require_admin();
  IF p_query IS NULL OR length(p_query) > 254 OR p_page IS NULL OR p_page NOT BETWEEN 1 AND 1000000
    OR p_limit IS NULL OR p_limit NOT BETWEEN 1 AND 100 OR p_status NOT IN ('active', 'disabled')
    OR p_candidates IS NULL THEN
    RAISE EXCEPTION 'Invalid user query' USING ERRCODE = '22023';
  END IF;
  RETURN (
    WITH matching AS (
      SELECT u.id, u.email, u.created_at AS "createdAt", u.last_sign_in_at AS "lastSignInAt",
        CASE WHEN pg_catalog.to_regclass('media_private.sso_binding') IS NULL THEN u.banned_until END AS "bannedUntil",
        COALESCE(a.disabled, false) AS disabled, COALESCE(a.revision, 0) AS revision,
        COALESCE(a.auth_state, 'unchanged') AS "authState"
      FROM auth.users u LEFT JOIN public.media_accounts a ON a.user_id = u.id
      WHERE u.id IN (SELECT x.id FROM media_private.console_accounts() x(id))
        AND (v_query = '' OR position(v_query IN lower(COALESCE(u.email, ''))) > 0 OR position(v_query IN u.id::text) > 0)
        AND (p_status IS NULL OR COALESCE(a.disabled, false) = (p_status = 'disabled'))
        AND (NOT p_candidates OR media_private.console_admits(u.id))
    ), page AS (
      SELECT * FROM matching ORDER BY lower(email), id LIMIT p_limit OFFSET (p_page - 1)::bigint * p_limit
    ), listed AS (
      SELECT page.*, profile.display_name AS "displayName",
        media_private.console_administrator(page.id) AS admin,
        COALESCE(credit.balance, 0) AS balance, COALESCE(credit.reserved, 0) AS reserved,
        COALESCE(credit.balance - credit.reserved, 0) AS available
      FROM page LEFT JOIN public.media_profiles profile ON profile.user_id = page.id
        LEFT JOIN public.media_credit_accounts credit ON credit.user_id = page.id
    )
    SELECT pg_catalog.jsonb_build_object(
      'users', COALESCE((
        SELECT pg_catalog.jsonb_agg(pg_catalog.to_jsonb(listed) ORDER BY lower(listed.email), listed.id) FROM listed
      ), '[]'::jsonb),
      'page', p_page, 'perPage', p_limit, 'total', (SELECT count(*) FROM matching)
    )
  );
END;
$$;
REVOKE ALL ON FUNCTION public.media_console_users(text, integer, integer, text, boolean)
  FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.media_console_users(text, integer, integer, text, boolean) TO authenticated;

-- 停用要填原因；不能停用自己，也不能停用管理员，要先撤掉对方的管理员角色。
-- 旧页面不传原因，照样能调。p_request_id 相同的重试返回第一次的结果。
DROP FUNCTION IF EXISTS public.media_console_set_account(uuid, bigint, boolean, uuid);
CREATE OR REPLACE FUNCTION public.media_console_set_account(
  p_target uuid, p_revision bigint, p_disabled boolean, p_request_id uuid, p_reason text DEFAULT NULL
)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  v_reason text := btrim(p_reason);
  v_receipt public.media_admin_audit;
  v_auth_state text;
  v_account jsonb;
BEGIN
  PERFORM media_private.console_require_admin(p_target);
  IF v_reason IS NOT NULL AND length(v_reason) NOT BETWEEN 1 AND 500 THEN
    RAISE EXCEPTION 'Invalid account operation' USING ERRCODE = '22023';
  END IF;
  -- 与成员角色的写入共用这把锁，判断完到写完之间角色不会变
  PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('media-admin-memberships', 0));
  SELECT * INTO v_receipt FROM public.media_admin_audit WHERE actor_id = auth.uid() AND request_id = p_request_id;
  IF v_receipt.id IS NULL AND p_disabled
    AND (p_target = auth.uid() OR media_private.console_administrator(p_target)) THEN
    RAISE EXCEPTION 'Administrator accounts cannot be disabled' USING ERRCODE = '23514';
  END IF;
  IF v_receipt.id IS NOT NULL AND v_receipt.after_data->>'reason' IS DISTINCT FROM v_reason THEN
    RAISE EXCEPTION 'Operation ID reused' USING ERRCODE = 'PT409';
  END IF;
  v_auth_state := COALESCE((SELECT auth_state FROM public.media_accounts WHERE user_id = p_target), 'unchanged');
  v_account := public.media_admin_set_account(auth.uid(), p_target, p_revision, p_disabled, p_request_id);
  UPDATE public.media_accounts SET auth_state = v_auth_state
    WHERE user_id = p_target AND revision = (v_account->>'revision')::bigint;
  IF v_receipt.id IS NULL AND v_reason IS NOT NULL THEN
    UPDATE public.media_admin_audit SET after_data = after_data || pg_catalog.jsonb_build_object('reason', v_reason)
      WHERE actor_id = auth.uid() AND request_id = p_request_id;
  END IF;
  RETURN pg_catalog.jsonb_build_object(
    'account', (v_account - 'reason') || pg_catalog.jsonb_build_object('auth_state', v_auth_state), 'scope', 'media'
  );
END;
$$;
REVOKE ALL ON FUNCTION public.media_console_set_account(uuid, bigint, boolean, uuid, text)
  FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.media_console_set_account(uuid, bigint, boolean, uuid, text) TO authenticated;

-- 不传 p_page 时返回旧形状，按 p_before 往前翻；传了就按页码翻，并附上总数和人员。
DROP FUNCTION IF EXISTS public.media_console_credit_read(uuid, bigint);
CREATE OR REPLACE FUNCTION public.media_console_credit_read(
  p_target uuid, p_before bigint DEFAULT NULL, p_page integer DEFAULT NULL, p_limit integer DEFAULT 50
)
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  v_account public.media_credit_accounts;
  v_entries jsonb;
  v_result jsonb;
BEGIN
  PERFORM media_private.console_require_admin(p_target);
  IF p_target IS NULL OR p_page NOT BETWEEN 1 AND 1000000 OR p_limit IS NULL OR p_limit NOT BETWEEN 1 AND 100 THEN
    RAISE EXCEPTION 'Invalid credit query' USING ERRCODE = '22023';
  END IF;
  SELECT * INTO v_account FROM public.media_credit_accounts WHERE user_id = p_target;
  SELECT COALESCE(pg_catalog.jsonb_agg(pg_catalog.to_jsonb(entry) ORDER BY entry.id DESC), '[]'::jsonb) INTO v_entries FROM (
    SELECT * FROM public.media_credit_ledger
    WHERE user_id = p_target AND (p_before IS NULL OR id < p_before)
    ORDER BY id DESC LIMIT p_limit OFFSET (COALESCE(p_page, 1) - 1)::bigint * p_limit
  ) entry;
  v_result := pg_catalog.jsonb_build_object(
    'account', pg_catalog.jsonb_build_object(
      'balance', COALESCE(v_account.balance, 0),
      'reserved', COALESCE(v_account.reserved, 0),
      'available', COALESCE(v_account.balance - v_account.reserved, 0)
    ),
    'entries', v_entries
  );
  IF p_page IS NULL THEN RETURN v_result; END IF;
  RETURN v_result || pg_catalog.jsonb_build_object(
    'page', p_page, 'perPage', p_limit,
    'total', (
      SELECT count(*) FROM public.media_credit_ledger WHERE user_id = p_target AND (p_before IS NULL OR id < p_before)
    ),
    'people', media_private.console_people(ARRAY(
      SELECT p_target UNION SELECT (entry->>'actor_id')::uuid FROM pg_catalog.jsonb_array_elements(v_entries) entry
    ))
  );
END;
$$;
REVOKE ALL ON FUNCTION public.media_console_credit_read(uuid, bigint, integer, integer)
  FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.media_console_credit_read(uuid, bigint, integer, integer) TO authenticated;

-- 不传 p_page 时返回最近 100 条的旧形状；传了就按页码翻，并附上总数和人员。时间左闭右开。
-- p_query 找操作人或对象：标识的一部分，或邮箱的一部分。对象不一定是账号，是后台看得到的账号时才有邮箱可找。
DROP FUNCTION IF EXISTS public.media_console_audit();
CREATE OR REPLACE FUNCTION public.media_console_audit(
  p_page integer DEFAULT NULL, p_limit integer DEFAULT 50, p_action text DEFAULT NULL, p_query text DEFAULT '',
  p_from timestamptz DEFAULT NULL, p_to timestamptz DEFAULT NULL
)
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  v_query text := lower(btrim(p_query));
  v_limit integer := CASE WHEN p_page IS NULL THEN 100 ELSE p_limit END;
  v_result jsonb;
BEGIN
  PERFORM media_private.console_require_admin();
  IF p_page NOT BETWEEN 1 AND 1000000 OR p_limit IS NULL OR p_limit NOT BETWEEN 1 AND 100
    OR p_action !~ '^[a-z][a-z0-9-]{0,63}$' OR p_query IS NULL OR length(p_query) > 254 OR p_from >= p_to THEN
    RAISE EXCEPTION 'Invalid audit query' USING ERRCODE = '22023';
  END IF;
  WITH matching AS (
    SELECT a.id, a.actor_id, target.id AS target_user FROM public.media_admin_audit a
      LEFT JOIN auth.users actor ON actor.id = a.actor_id
        AND actor.id IN (SELECT x.id FROM media_private.console_accounts() x(id))
      LEFT JOIN auth.users target ON target.id = CASE
        WHEN a.target_id ~ '^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$' THEN a.target_id::uuid END
        AND target.id IN (SELECT x.id FROM media_private.console_accounts() x(id))
    WHERE (p_action IS NULL OR a.action = p_action)
      AND (p_from IS NULL OR a.created_at >= p_from) AND (p_to IS NULL OR a.created_at < p_to)
      AND (v_query = '' OR position(v_query IN a.actor_id::text) > 0 OR position(v_query IN lower(a.target_id)) > 0
        OR position(v_query IN lower(COALESCE(actor.email, ''))) > 0
        OR position(v_query IN lower(COALESCE(target.email, ''))) > 0)
  ), page AS (
    SELECT * FROM matching ORDER BY id DESC LIMIT v_limit OFFSET (COALESCE(p_page, 1) - 1)::bigint * v_limit
  )
  SELECT pg_catalog.jsonb_build_object(
    'entries', COALESCE((
      SELECT pg_catalog.jsonb_agg(pg_catalog.to_jsonb(a) ORDER BY a.id DESC)
      FROM public.media_admin_audit a WHERE a.id IN (SELECT page.id FROM page)
    ), '[]'::jsonb),
    'page', p_page, 'perPage', v_limit, 'total', (SELECT count(*) FROM matching),
    'people', media_private.console_people(ARRAY(
      SELECT page.actor_id FROM page UNION SELECT page.target_user FROM page WHERE page.target_user IS NOT NULL
    ))
  ) INTO v_result;
  IF p_page IS NULL THEN RETURN pg_catalog.jsonb_build_object('entries', v_result->'entries'); END IF;
  RETURN v_result;
END;
$$;
REVOKE ALL ON FUNCTION public.media_console_audit(integer, integer, text, text, timestamptz, timestamptz)
  FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.media_console_audit(integer, integer, text, text, timestamptz, timestamptz)
  TO authenticated;

NOTIFY pgrst, 'reload schema';
COMMIT;
