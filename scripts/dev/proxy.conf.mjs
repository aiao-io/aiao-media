const local = port => ({ target: `http://127.0.0.1:${port}`, changeOrigin: false });

export default {
  '/api/**': local(8787),
  // 管理端的协作命令和它的公开配置，由工作台的命令服务回答
  '/collaboration-api/**': local(8790)
};
