BEGIN;

-- 用户、积分流水和操作记录的服务端分页、筛选与余额。新参数排在最后并带默认值，旧页面照样能调。
-- 参数变多就是另一个签名，要先删掉 032 的旧签名，否则 PostgREST 分不清该调哪一个。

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
  IF v_receipt.id IS NULL AND p_disabled AND (p_target = auth.uid() OR EXISTS (
    SELECT 1 FROM public.media_admin_memberships m WHERE m.user_id = p_target AND m.enabled
  )) THEN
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

NOTIFY pgrst, 'reload schema';
COMMIT;
