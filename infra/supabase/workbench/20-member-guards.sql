BEGIN;

-- 团队函数的执行权不能收回：协作包每次安装都核对那份授权。浏览器绕过页面直接调用时，在表上拦。
-- 数据库命令和命令服务没有登录账号（auth.uid() 为空），不受影响。
-- 错误的形状和说明与上游函数相同，管理端按同一张表换成中文。

-- 工作台没启用（没初始化或已回退）时浏览器改不了成员，否则回退期间的改动会在重新启用时生效。
-- 停用的账号上游也会拦，但要等成员行改完、换了权限代次才查；这里在写之前就拒绝。
CREATE OR REPLACE FUNCTION media_private.guard_member_write()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  v_member rx_team.members := CASE TG_OP WHEN 'DELETE' THEN OLD ELSE NEW END;
BEGIN
  IF auth.uid() IS NOT NULL AND NOT (
    media_private.console_access()
    AND EXISTS (SELECT 1 FROM media_private.workbench w WHERE w.team_id = v_member.team_id)
  ) THEN
    RAISE EXCEPTION 'forbidden' USING ERRCODE = '42501',
      DETAIL = 'only a verified member with manage can change permissions';
  END IF;
  RETURN v_member;
END;
$$;

-- 成员由管理员直接添加，没有邀请：浏览器对邀请表的写一律拒绝，管理员也一样。
CREATE OR REPLACE FUNCTION media_private.guard_invitation_write()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
BEGIN
  IF auth.uid() IS NOT NULL THEN
    RAISE EXCEPTION 'forbidden' USING ERRCODE = '42501',
      DETAIL = 'only a verified member with manage can invite';
  END IF;
  RETURN CASE TG_OP WHEN 'DELETE' THEN OLD ELSE NEW END;
END;
$$;
REVOKE ALL ON FUNCTION media_private.guard_member_write(), media_private.guard_invitation_write()
  FROM PUBLIC, anon, authenticated, service_role;

CREATE OR REPLACE TRIGGER media_members_guard
  BEFORE INSERT OR UPDATE OR DELETE ON rx_team.members
  FOR EACH ROW EXECUTE FUNCTION media_private.guard_member_write();
CREATE OR REPLACE TRIGGER media_invitations_guard
  BEFORE INSERT OR UPDATE OR DELETE ON rx_team.invitations
  FOR EACH ROW EXECUTE FUNCTION media_private.guard_invitation_write();

COMMIT;
