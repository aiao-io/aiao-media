/**
 * 工作台在真的 PostgreSQL、PostgREST、账号服务和 Realtime 上的验收（MEDIA-US-009、210、309）。
 *
 * 每条检查的名字以故事和验收编号开头。各条共用一套环境，按这里的先后执行：前面的建好账号和工作台，后面的接着用，
 * 所以不能只挑一条单独跑；一条失败时，它后面的也可能跟着失败，先看最前面那一条。
 *
 * 要先启动 Docker。用法：pnpm nx run aiao-media-workbench:stack-test
 */
import { useStack } from './stack.mjs';

useStack();
for (const part of ['install', 'members', 'templates', 'lifecycle']) await import(`./${part}.mjs`);
