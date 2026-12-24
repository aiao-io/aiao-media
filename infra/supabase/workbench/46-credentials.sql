BEGIN;

-- 密钥页用的三个函数：读状态、设置、清除，只有管理员能调。
-- 地址和密钥只进不出：返回值、操作记录和报错里都没有，浏览器只知道有没有设。报错只用固定的说明，不拼接收到的内容。

-- 主干上的连接和它们的状态，按名称排。waiting 是已经公开、只因为这个连接没有密钥才不出现的条目。
CREATE OR REPLACE FUNCTION media_private.console_connections(p_connection text DEFAULT NULL)
RETURNS jsonb LANGUAGE sql STABLE SET search_path = '' AS $$
  WITH records AS (
    SELECT r.entity, r.entity_id AS id, r.fields FROM media_private.workbench w
      JOIN rx_team.records r ON r.team_id = w.team_id AND r.app_id = w.app_id AND r.namespace = 'media'
    WHERE r.entity IN ('ProviderConnection', 'ImageModel', 'MediaCapability')
  )
  SELECT coalesce(pg_catalog.jsonb_agg(pg_catalog.jsonb_build_object(
    'id', r.id, 'key', r.fields->>'key', 'name', r.fields->>'name',
    'configured', c.connection_id IS NOT NULL, 'updatedAt', c.updated_at,
    'updatedBy', CASE WHEN u.id IS NOT NULL
      THEN pg_catalog.jsonb_build_object('id', u.id, 'email', u.email, 'displayName', p.display_name) END,
    'waiting', CASE WHEN c.connection_id IS NULL THEN coalesce((
      SELECT pg_catalog.jsonb_agg(pg_catalog.jsonb_build_object('kind', k.kind, 'id', e.id,
        'name', coalesce(e.fields->>'name', k.key, e.id), 'key', coalesce(k.key, '')) ORDER BY k.kind, e.fields->>'name', e.id COLLATE "C")
      FROM records e CROSS JOIN LATERAL (SELECT
        CASE e.entity WHEN 'ImageModel' THEN 'image-model' ELSE 'media-capability' END AS kind,
        CASE e.entity WHEN 'ImageModel' THEN e.fields->>'key' ELSE e.fields->>'modelKey' END AS key) k
      WHERE e.entity <> 'ProviderConnection' AND e.fields->'visibility' = '"public"' AND e.fields->>'connectionId' = r.id
    ), '[]') ELSE '[]' END
  ) ORDER BY r.fields->>'name', r.id COLLATE "C"), '[]')
  FROM records r LEFT JOIN media_private.provider_credentials c ON c.connection_id = r.id
    LEFT JOIN auth.users u ON u.id = c.updated_by AND u.id IN (SELECT a.id FROM media_private.console_accounts() a(id))
    LEFT JOIN public.media_profiles p ON p.user_id = u.id
  WHERE r.entity = 'ProviderConnection' AND (p_connection IS NULL OR r.id = p_connection);
$$;

-- 设置和清除共用。p_base_url 和 p_api_key 都为空表示清除。
CREATE OR REPLACE FUNCTION media_private.console_write_credential(
  p_connection text, p_base_url text, p_api_key text, p_request_id uuid
)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  v_workbench media_private.workbench;
  v_before media_private.provider_credentials;
  v_receipt public.media_admin_audit;
BEGIN
  IF p_connection IS NULL OR p_request_id IS NULL THEN
    RAISE EXCEPTION 'Invalid credential operation' USING ERRCODE = '22023', DETAIL = 'request_invalid';
  END IF;
  -- 与合并共用一把锁。先拿锁再读，否则同时进行的合并和改密钥会用旧数据盖掉对方
  PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('media-platform-configuration', 0));
  SELECT * INTO v_workbench FROM media_private.workbench;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Workbench is not initialized' USING ERRCODE = 'PT409', DETAIL = 'workbench_inactive';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM rx_team.records r WHERE r.team_id = v_workbench.team_id AND r.app_id = v_workbench.app_id
      AND r.namespace = 'media' AND r.entity = 'ProviderConnection' AND r.entity_id = p_connection
  ) THEN
    RAISE EXCEPTION 'Connection not found' USING ERRCODE = 'PT404', DETAIL = 'connection_missing';
  END IF;

  SELECT * INTO v_before FROM media_private.provider_credentials c WHERE c.connection_id = p_connection;
  SELECT * INTO v_receipt FROM public.media_admin_audit a WHERE a.actor_id = auth.uid() AND a.request_id = p_request_id;
  IF v_receipt.id IS NOT NULL THEN
    -- 同一次请求重发：已经生效了，只返回现在的状态。标识用在别的操作上，或者这一次之后还没人改过、内容却不一样，就是用错了
    IF (v_receipt.action, v_receipt.target_id, v_receipt.after_data->'configured')
        IS DISTINCT FROM ('provider-credential', p_connection, pg_catalog.to_jsonb(p_api_key IS NOT NULL))
      OR v_before.updated_at = v_receipt.created_at AND (v_before.base_url, v_before.api_key) IS DISTINCT FROM (p_base_url, p_api_key) THEN
      RAISE EXCEPTION 'Operation ID reused' USING ERRCODE = 'PT409', DETAIL = 'request_reused';
    END IF;
    RETURN media_private.console_connections(p_connection)->0;
  END IF;

  IF p_api_key IS NOT NULL THEN
    INSERT INTO media_private.provider_credentials AS c (connection_id, base_url, api_key, updated_by)
      VALUES (p_connection, p_base_url, p_api_key, auth.uid())
      ON CONFLICT (connection_id) DO UPDATE SET base_url = excluded.base_url, api_key = excluded.api_key,
        updated_at = pg_catalog.now(), updated_by = excluded.updated_by;
  ELSE
    DELETE FROM media_private.provider_credentials c WHERE c.connection_id = p_connection;
  END IF;
  INSERT INTO public.media_admin_audit (actor_id, action, target_id, request_id, before_data, after_data)
    VALUES (auth.uid(), 'provider-credential', p_connection, p_request_id,
      pg_catalog.jsonb_build_object('configured', v_before.connection_id IS NOT NULL),
      pg_catalog.jsonb_build_object('configured', p_api_key IS NOT NULL));
  IF 'platform-configuration' = ANY (v_workbench.kinds) THEN
    PERFORM media_private.publish_capabilities(v_workbench.team_id, v_workbench.app_id);
  END IF;
  RETURN media_private.console_connections(p_connection)->0;
END;
$$;

-- 改地址必须同时给新密钥：否则改一个地址就能把原来的密钥发到别处。格式不对时在写表之前就拒绝。
CREATE OR REPLACE FUNCTION media_private.console_set_credential(
  p_connection text, p_base_url text, p_api_key text, p_request_id uuid
)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  v_problem text;
BEGIN
  PERFORM media_private.console_require_admin();
  v_problem := CASE
    WHEN NOT media_private.provider_base_url_ok(p_base_url) THEN 'base_url_invalid'
    WHEN coalesce(p_api_key, '') = '' THEN 'api_key_required'
    WHEN NOT media_private.provider_api_key_ok(p_api_key) THEN 'api_key_invalid' END;
  IF v_problem IS NOT NULL THEN
    RAISE EXCEPTION 'Invalid provider credential' USING ERRCODE = '22023', DETAIL = v_problem;
  END IF;
  RETURN media_private.console_write_credential(p_connection, p_base_url, p_api_key, p_request_id);
END;
$$;

CREATE OR REPLACE FUNCTION media_private.console_credentials()
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = '' AS $$
BEGIN
  PERFORM media_private.console_require_admin();
  RETURN pg_catalog.jsonb_build_object(
    'enabled', EXISTS (SELECT 1 FROM media_private.workbench w WHERE 'platform-configuration' = ANY (w.kinds)),
    'connections', media_private.console_connections());
END;
$$;

CREATE OR REPLACE FUNCTION media_private.console_clear_credential(p_connection text, p_request_id uuid)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
BEGIN
  PERFORM media_private.console_require_admin();
  RETURN media_private.console_write_credential(p_connection, NULL, NULL, p_request_id);
END;
$$;

CREATE OR REPLACE FUNCTION public.media_console_credentials()
RETURNS jsonb LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $$
  SELECT media_private.console_credentials();
$$;
CREATE OR REPLACE FUNCTION public.media_console_set_credential(
  p_connection text, p_base_url text, p_api_key text, p_request_id uuid
)
RETURNS jsonb LANGUAGE sql SECURITY DEFINER SET search_path = '' AS $$
  SELECT media_private.console_set_credential(p_connection, p_base_url, p_api_key, p_request_id);
$$;
CREATE OR REPLACE FUNCTION public.media_console_clear_credential(p_connection text, p_request_id uuid)
RETURNS jsonb LANGUAGE sql SECURITY DEFINER SET search_path = '' AS $$
  SELECT media_private.console_clear_credential(p_connection, p_request_id);
$$;

REVOKE ALL ON FUNCTION media_private.console_connections(text), media_private.console_credentials(),
  media_private.console_write_credential(text, text, text, uuid), media_private.console_set_credential(text, text, text, uuid),
  media_private.console_clear_credential(text, uuid), public.media_console_credentials(),
  public.media_console_set_credential(text, text, text, uuid), public.media_console_clear_credential(text, uuid)
  FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.media_console_credentials(), public.media_console_set_credential(text, text, text, uuid),
  public.media_console_clear_credential(text, uuid) TO authenticated;

COMMIT;
