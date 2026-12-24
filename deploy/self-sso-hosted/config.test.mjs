import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mediaDeployment, mediaIngress, mediaProductIngress } from './config.mjs';

const env = {
  MEDIA_PUBLIC_ORIGIN: 'https://media.example.test',
  AUTH_PUBLIC_ORIGIN: 'https://login.example.test',
  PLATFORM_API_PUBLIC_ORIGIN: 'https://api.example.test',
  IDENTITY_PUBLIC_ORIGIN: 'https://identity.example.test',
  MEDIA_PLATFORM_APP_ID: 'aiao-media',
  MEDIA_OAUTH_CLIENT_ID: '00000000-0000-4000-8000-000000000010',
  SUPABASE_PUBLISHABLE_KEY: 'sb_publishable_fixture'
};

test('公开配置和两处精确回调由同一清单派生，私密值不被读取', () => {
  const { browser, registration } = mediaDeployment({ ...env, SUPABASE_SECRET_KEY: 'never-in-browser' });
  assert.deepEqual(browser, {
    mode: 'platform-sso',
    appId: 'aiao-media',
    loginUrl: env.AUTH_PUBLIC_ORIGIN + '/',
    exchangeUrl: env.PLATFORM_API_PUBLIC_ORIGIN + '/v1/apps/aiao-media/exchange',
    oauthClientId: env.MEDIA_OAUTH_CLIENT_ID,
    url: env.IDENTITY_PUBLIC_ORIGIN,
    anonKey: env.SUPABASE_PUBLISHABLE_KEY,
    redirectUris: [env.MEDIA_PUBLIC_ORIGIN + '/auth/callback', env.MEDIA_PUBLIC_ORIGIN + '/admin/auth/callback']
  });
  assert.deepEqual(registration, {
    app_id: browser.appId,
    auth_mode: 'shared',
    oauth_client_id: browser.oauthClientId,
    allowed_origins: [env.MEDIA_PUBLIC_ORIGIN],
    redirect_uris: browser.redirectUris
  });
  assert.ok(!JSON.stringify(browser).includes('never-in-browser'));
  assert.equal(Object.keys(browser).length, 8);
});

test('不接受默认登录、通配来源、嵌入凭据或服务端密钥', () => {
  for (const [key, value] of Object.entries({
    MEDIA_PUBLIC_ORIGIN: 'https://*.example.test',
    AUTH_PUBLIC_ORIGIN: '',
    IDENTITY_PUBLIC_ORIGIN: 'https://identity.example.test/?secret=value',
    PLATFORM_API_PUBLIC_ORIGIN: 'https://user:pass@example.test',
    SUPABASE_PUBLISHABLE_KEY: 'sb_secret_fixture',
    MEDIA_OAUTH_CLIENT_ID: 'not-a-client-id',
    MEDIA_PLATFORM_APP_ID: 'aiao-media/other'
  }))
    assert.throws(() => mediaDeployment({ ...env, [key]: value }), Error, key);
  assert.throws(() => mediaDeployment({ ...env, AUTH_PUBLIC_ORIGIN: env.MEDIA_PUBLIC_ORIGIN }), /distinct/);
});

test('入口只代理动态回环端口，两个回调不缓存且来源不使用通配符', () => {
  const deployment = mediaDeployment(env);
  const routing = { MEDIA_API_PORT: '19124', MEDIA_STATIC_ROOT: '/srv/example/media/web' };
  const fragment = mediaIngress(deployment, routing);
  assert.match(fragment, /media\.example\.test \{/);
  assert.match(fragment, /@private path \/auth\/callback \/admin\/\*/);
  assert.match(fragment, /Cache-Control no-store/);
  assert.match(fragment, /reverse_proxy 127\.0\.0\.1:19124/);
  assert.match(fragment, /wss:\/\/identity\.example\.test/);
  assert.doesNotMatch(fragment, /https?:\/\/\*/);
  assert.throws(() => mediaIngress(deployment, { ...routing, MEDIA_STATIC_ROOT: '/srv/example/../web' }), Error);
  assert.throws(() => mediaIngress(deployment, { ...routing, MEDIA_API_PORT: '65536' }), Error);
});

test('209 AC17：两端的离线脚本都不长期缓存，内容安全策略放行，谁也不放宽范围', () => {
  const fragment = mediaIngress(mediaDeployment(env), {
    MEDIA_API_PORT: '19124',
    MEDIA_STATIC_ROOT: '/srv/example/media/web'
  });
  // 后台的那一个由 /admin/* 整段的 no-store 管，用户端的在离线文件那一行
  assert.match(fragment, /@private path [^\n]*\/admin\/\*\n\theader @private Cache-Control no-store/);
  assert.match(fragment, /@offline path \/offline-worker\.js [^\n]*\n\theader @offline Cache-Control no-cache/);
  assert.match(fragment, /worker-src 'self'/);
  assert.doesNotMatch(fragment, /Service-Worker-Allowed/i);
});

test('业务身份网关只公开明确的媒体资源和同步协议，不开放项目管理', () => {
  const routes = mediaProductIngress({ ...env, IDENTITY_GATEWAY_PORT: '18329', MEDIA_API_PORT: '18330' });
  assert.match(routes, /reverse_proxy 127\.0\.0\.1:18329/);
  assert.match(routes, /\/rest\/v1\/rpc\/media_sso_member_authorized/);
  assert.match(routes, /\/realtime\/v1\/websocket/);
  assert.doesNotMatch(routes, /\/rest\/v1\/\*|\/auth\/v1\/admin|service_role|media_admin_adjust_credits/);
  assert.throws(() => mediaProductIngress({ IDENTITY_GATEWAY_PORT: '18329', MEDIA_API_PORT: '18329' }), /distinct/);
});
