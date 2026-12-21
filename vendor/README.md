# Platform SDK

`aiao-platform-auth-0.0.1.tgz` 是平台仓库 `platform-auth` 的私有运行产物。来源版本对应平台提交 `3bbc810` 的 `packages/platform-auth` 实现，使用平台 `pnpm nx run platform-auth:sdk-package` 打包。Media 的 `pnpm-lock.yaml` 固定该 tarball 的完整性与 Supabase peer 版本。

更新时审核平台源代码与产物清单，使用新的 SDK 版本，运行 `pnpm --filter @aiao/aiao-media --filter @aiao-media/admin add ../../vendor/<新版本>.tgz` 重新生成锁文件。不要原地替换已锁定的同一版本，不引用其它工作区的 checkout 或运行时远端脚本。
