import { describe } from './refusal.ts';
import { listenAddress, workbenchService } from './service.ts';

const refuse = (error: unknown): never => {
  console.error(describe(error));
  process.exit(1);
};

try {
  const { host, port } = listenAddress(process.env);
  const { server, close } = await workbenchService(process.env);
  server.once('error', refuse);
  server.listen(port, host, () => console.info(`工作台命令服务已启动：${host}:${port}`));
  const stop = () => void close().catch(refuse);
  process.once('SIGTERM', stop);
  process.once('SIGINT', stop);
} catch (error) {
  refuse(error);
}
