BEGIN;

-- 回退：旧页面恢复可写，合并不再改公开目录，管理员只看旧管理员表。协作数据和成员都保留。
-- 先停命令服务再执行；可以重复执行。重新启用时再跑一次安装和初始化，公开目录会回到主干上的内容。
-- 成员表和邀请表的前置触发器留着：它们只拦浏览器，没有它们，回退期间成员还能互相改权限。
DROP TRIGGER IF EXISTS media_publish_on_merge ON rx_team.trunk_commits;
DROP TRIGGER IF EXISTS media_members_sync ON rx_team.members;

SELECT media_private.workbench_deactivate();

-- 与 034 的定义相同
CREATE OR REPLACE FUNCTION media_private.console_role()
RETURNS text LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $$
  SELECT CASE WHEN media_private.console_access() AND public.media_admin_authorized() THEN 'admin' END;
$$;

NOTIFY pgrst, 'reload schema';
COMMIT;
