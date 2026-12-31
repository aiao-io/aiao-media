# 工作台命令服务的镜像，给 Cloudflare 容器用。构建目录是 `apps/workbench/dist`，先跑 `pnpm nx run aiao-media-workbench:build`。
# 只带长期运行的服务；安装、初始化这些要数据库属主权限的命令不放进来。版本和自托管的 compose.business.yaml 一致。
FROM node:26.12.0-alpine
WORKDIR /app
COPY server.mjs ./
USER node
EXPOSE 8790
CMD ["node", "server.mjs"]
