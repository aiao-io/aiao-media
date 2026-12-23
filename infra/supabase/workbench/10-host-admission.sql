BEGIN;

-- 协作包留给产品的一道条件：这个账号能不能进后台。账号停用后，读工作台、团队频道、改成员一起失效；个人分区不受影响。
-- 定义只有一处（034 的 console_access），这里不另写规则。协作包重装时保留这一版。
-- 没有登录账号的调用（数据库属主、命令服务）按协作包的约定放行，它们另有自己的权限。
-- 访客也没有登录账号，但读工作台和改成员的地方都还要求账号存在、邮箱已验证，所以不会因此放进来。
CREATE OR REPLACE FUNCTION admin_private.host_admits_caller()
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $$
  SELECT auth.uid() IS NULL OR media_private.console_access();
$$;
REVOKE ALL ON FUNCTION admin_private.host_admits_caller() FROM PUBLIC, anon, authenticated;

COMMIT;
