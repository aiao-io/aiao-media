BEGIN;

-- 停写：内容改由合并发布以后，旧函数和直接写表都不能再改公开模板，只下线页面不算数。
-- 编号迁移每次重放都会把这些权限授回去，所以安装的最后一步再收一次。
-- 发布函数以属主身份写表，不受影响；读权限保留。
CREATE OR REPLACE FUNCTION media_private.workbench_stop_write()
RETURNS void LANGUAGE plpgsql SET search_path = '' AS $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM media_private.workbench w WHERE 'template' = ANY (w.kinds)) THEN
    RETURN;
  END IF;
  REVOKE EXECUTE ON FUNCTION public.media_admin_content_self(text, text, text, bigint, uuid, jsonb),
    public.release_media_template_commit(uuid) FROM authenticated;
  REVOKE EXECUTE ON FUNCTION public.media_admin_content(uuid, text, text, text, bigint, uuid, jsonb) FROM service_role;
  REVOKE INSERT, UPDATE, DELETE, TRUNCATE ON public.media_public_content, public.media_content_drafts FROM service_role;
END;
$$;

CREATE OR REPLACE FUNCTION media_private.workbench_resume_write()
RETURNS void LANGUAGE plpgsql SET search_path = '' AS $$
BEGIN
  GRANT EXECUTE ON FUNCTION public.media_admin_content_self(text, text, text, bigint, uuid, jsonb),
    public.release_media_template_commit(uuid) TO authenticated;
  GRANT EXECUTE ON FUNCTION public.media_admin_content(uuid, text, text, text, bigint, uuid, jsonb) TO service_role;
  GRANT INSERT, UPDATE, DELETE, TRUNCATE ON public.media_public_content, public.media_content_drafts TO service_role;
END;
$$;
REVOKE ALL ON FUNCTION media_private.workbench_stop_write(), media_private.workbench_resume_write()
  FROM PUBLIC, anon, authenticated, service_role;

COMMIT;
