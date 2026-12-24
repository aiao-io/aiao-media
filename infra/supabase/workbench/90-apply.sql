BEGIN;

-- 安装的最后一步。重放编号迁移会把停写的权限授回去，公开目录也可能被别处改过，这里一次对齐。
SELECT media_private.workbench_apply();

NOTIFY pgrst, 'reload schema';
COMMIT;
