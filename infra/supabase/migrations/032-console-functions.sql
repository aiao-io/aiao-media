BEGIN;

-- 后台的用户、积分和操作记录。浏览器带管理员自己的登录令牌直接调用，操作者只认 auth.uid()，不需要服务端密钥。
-- 参数和返回与联合部署的 media_sso_admin_* 一致。

-- 每个后台函数都先过这一关。这组函数读的是账号库里的全部账号，只适合账号库归媒体独用的部署；
-- 联合部署（装过 media-sso.sql，有 sso_binding 表）与其他应用共用账号库，一律拒绝，用它自己只限本组织的那一组。
CREATE OR REPLACE FUNCTION media_private.console_require_admin(p_target uuid DEFAULT NULL)
RETURNS void LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = '' AS $$
BEGIN
  IF pg_catalog.to_regclass('media_private.sso_binding') IS NOT NULL OR NOT public.media_admin_authorized() THEN
    RAISE EXCEPTION 'Administrator authorization required' USING ERRCODE = '42501';
  END IF;
  IF p_target IS NOT NULL AND NOT EXISTS (SELECT 1 FROM auth.users WHERE id = p_target) THEN
    RAISE EXCEPTION 'Account not found' USING ERRCODE = 'PT404';
  END IF;
END;
$$;
REVOKE ALL ON FUNCTION media_private.console_require_admin(uuid) FROM PUBLIC, anon, authenticated, service_role;

CREATE OR REPLACE FUNCTION public.media_console_users(p_query text, p_page integer, p_limit integer)
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = '' AS $$
DECLARE v_query text := lower(btrim(p_query));
BEGIN
  PERFORM media_private.console_require_admin();
  IF p_query IS NULL OR length(p_query) > 254 OR p_page IS NULL OR p_page NOT BETWEEN 1 AND 1000000
    OR p_limit IS NULL OR p_limit NOT BETWEEN 1 AND 100 THEN
    RAISE EXCEPTION 'Invalid user query' USING ERRCODE = '22023';
  END IF;
  RETURN (
    WITH matching AS (
      SELECT u.id, u.email, u.created_at AS "createdAt", u.last_sign_in_at AS "lastSignInAt", u.banned_until AS "bannedUntil",
        COALESCE(a.disabled, false) AS disabled, COALESCE(a.revision, 0) AS revision,
        COALESCE(a.auth_state, 'unchanged') AS "authState"
      FROM auth.users u LEFT JOIN public.media_accounts a ON a.user_id = u.id
      WHERE v_query = '' OR position(v_query IN lower(COALESCE(u.email, ''))) > 0 OR position(v_query IN u.id::text) > 0
    ), page AS (
      SELECT * FROM matching ORDER BY lower(email), id LIMIT p_limit OFFSET (p_page - 1) * p_limit
    )
    SELECT pg_catalog.jsonb_build_object(
      'users', COALESCE((SELECT pg_catalog.jsonb_agg(pg_catalog.to_jsonb(page) ORDER BY lower(page.email), page.id) FROM page), '[]'::jsonb),
      'page', p_page, 'perPage', p_limit, 'total', (SELECT count(*) FROM matching)
    )
  );
END;
$$;

CREATE OR REPLACE FUNCTION public.media_console_account()
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = '' AS $$
BEGIN
  PERFORM media_private.console_require_admin();
  RETURN (
    SELECT pg_catalog.jsonb_build_object(
      'userId', u.id, 'email', u.email, 'createdAt', u.created_at, 'lastSignInAt', u.last_sign_in_at
    ) FROM auth.users u WHERE u.id = auth.uid()
  );
END;
$$;

-- 只停用媒体访问，不碰账号服务。media_admin_set_account 会把 auth_state 记成「等账号服务确认」，这里没有那一步，
-- 所以还原成原来的值。以前在账号服务里设过的登录限制不归这里管，用户列表用 bannedUntil 标明它还在。
CREATE OR REPLACE FUNCTION public.media_console_set_account(
  p_target uuid, p_revision bigint, p_disabled boolean, p_request_id uuid
)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  v_auth_state text;
  v_account jsonb;
BEGIN
  PERFORM media_private.console_require_admin(p_target);
  v_auth_state := COALESCE((SELECT auth_state FROM public.media_accounts WHERE user_id = p_target), 'unchanged');
  v_account := public.media_admin_set_account(auth.uid(), p_target, p_revision, p_disabled, p_request_id);
  UPDATE public.media_accounts SET auth_state = v_auth_state
    WHERE user_id = p_target AND revision = (v_account->>'revision')::bigint;
  RETURN pg_catalog.jsonb_build_object(
    'account', v_account || pg_catalog.jsonb_build_object('auth_state', v_auth_state), 'scope', 'media'
  );
END;
$$;

CREATE OR REPLACE FUNCTION public.media_console_credit_read(p_target uuid, p_before bigint DEFAULT NULL)
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = '' AS $$
DECLARE v_account public.media_credit_accounts;
BEGIN
  PERFORM media_private.console_require_admin(p_target);
  SELECT * INTO v_account FROM public.media_credit_accounts WHERE user_id = p_target;
  RETURN pg_catalog.jsonb_build_object(
    'account', pg_catalog.jsonb_build_object(
      'balance', COALESCE(v_account.balance, 0),
      'reserved', COALESCE(v_account.reserved, 0),
      'available', COALESCE(v_account.balance - v_account.reserved, 0)
    ),
    'entries', COALESCE((
      SELECT pg_catalog.jsonb_agg(pg_catalog.to_jsonb(entry) ORDER BY entry.id DESC) FROM (
        SELECT * FROM public.media_credit_ledger
        WHERE user_id = p_target AND (p_before IS NULL OR id < p_before) ORDER BY id DESC LIMIT 50
      ) entry
    ), '[]'::jsonb)
  );
END;
$$;

CREATE OR REPLACE FUNCTION public.media_console_credit_adjust(
  p_target uuid, p_delta integer, p_reason text, p_request_id uuid
)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
BEGIN
  PERFORM media_private.console_require_admin(p_target);
  RETURN pg_catalog.jsonb_build_object(
    'entry', public.media_admin_adjust_credits(auth.uid(), p_target, p_delta, p_reason, p_request_id)
  );
END;
$$;

CREATE OR REPLACE FUNCTION public.media_console_audit()
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = '' AS $$
BEGIN
  PERFORM media_private.console_require_admin();
  RETURN (
    SELECT pg_catalog.jsonb_build_object(
      'entries', COALESCE(pg_catalog.jsonb_agg(pg_catalog.to_jsonb(entry) ORDER BY entry.id DESC), '[]'::jsonb)
    ) FROM (SELECT * FROM public.media_admin_audit ORDER BY id DESC LIMIT 100) entry
  );
END;
$$;

CREATE OR REPLACE FUNCTION public.media_console_rollbacks(p_ids uuid[])
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = '' AS $$
BEGIN
  PERFORM media_private.console_require_admin();
  IF p_ids IS NULL OR pg_catalog.cardinality(p_ids) NOT BETWEEN 1 AND 100 THEN
    RAISE EXCEPTION 'Invalid rollback query' USING ERRCODE = '22023';
  END IF;
  RETURN (
    SELECT COALESCE(pg_catalog.jsonb_agg(target_id), '[]'::jsonb) FROM public.media_admin_audit
    WHERE actor_id = auth.uid() AND action = 'config-commit-rollback' AND target_id = ANY(p_ids::text[])
  );
END;
$$;

REVOKE ALL ON FUNCTION public.media_console_users(text, integer, integer), public.media_console_account(),
  public.media_console_set_account(uuid, bigint, boolean, uuid), public.media_console_credit_read(uuid, bigint),
  public.media_console_credit_adjust(uuid, integer, text, uuid), public.media_console_audit(), public.media_console_rollbacks(uuid[])
  FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.media_console_users(text, integer, integer), public.media_console_account(),
  public.media_console_set_account(uuid, bigint, boolean, uuid), public.media_console_credit_read(uuid, bigint),
  public.media_console_credit_adjust(uuid, integer, text, uuid), public.media_console_audit(), public.media_console_rollbacks(uuid[])
  TO authenticated;

NOTIFY pgrst, 'reload schema';
COMMIT;
