import shared from '../../scripts/dev/proxy.conf.mjs';

/** 后台比用户端多一个协作命令服务。它没启动时工作台不可用，其他页面不受影响。 */
export default {
  ...shared,
  '/collaboration-api/**': {
    target: 'http://127.0.0.1:8790',
    changeOrigin: false
  }
};
