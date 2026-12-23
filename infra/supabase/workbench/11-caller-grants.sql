BEGIN;

-- 协作包的授权函数有两处不合用：邮箱没验证的账号连个人分区都拿不到，访客没有执行权。
-- 作品和草稿的同步靠个人分区，少了它就推不上去也拉不下来；行级安全以调用者身份调这个函数，访客没有执行权时
-- 匿名读取会报错，而不是读到空。协作包自己改好以后，整个文件删掉（95-assertions.sql 里对应的一行一起改）。
-- 其余照协作包的写法。协作包每次安装都会换回它自己的版本，所以它自己的核对要在这个文件之前跑。
CREATE OR REPLACE FUNCTION public.rx_caller_grants()
RETURNS TABLE (scope text, permissions text[])
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = '' AS $$
#variable_conflict use_column
DECLARE
  v_admitted boolean;
BEGIN
  IF auth.uid() IS NULL THEN
    RETURN;
  END IF;
  v_admitted := EXISTS (SELECT 1 FROM auth.users u WHERE u.id = auth.uid() AND u.email_confirmed_at IS NOT NULL)
    AND admin_private.host_admits_caller();
  RETURN QUERY
    SELECT s.scope, s.permissions FROM (
      SELECT 'team:' || t.team_id AS scope, t.permissions
      FROM rx_team.members t
      WHERE v_admitted AND t.user_id = auth.uid()::text AND t.can_read
      UNION ALL
      SELECT 'team:' || m.team_id || ':app:' || m.app_id, m.permissions
      FROM admin_private.memberships m
      WHERE v_admitted AND m.user_id = auth.uid()::text AND m.can_read
      UNION ALL
      SELECT 'user:' || auth.uid()::text, ARRAY['read', 'edit']::text[]
    ) s
    ORDER BY 1;
END;
$$;
REVOKE ALL ON FUNCTION public.rx_caller_grants() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.rx_caller_grants() TO anon, authenticated;

COMMIT;
