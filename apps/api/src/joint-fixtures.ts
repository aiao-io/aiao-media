import type { JointBindings } from './joint-deployment.ts';

/** 联合部署测试共用的公开设置。域名和标识都是示例。 */
export const mediaOrigin = 'https://media.example.test';
export const identityOrigin = 'https://id.example.test';
export const settings = {
  mode: 'platform-sso',
  appId: 'media-fixture',
  url: identityOrigin,
  anonKey: 'sb_publishable_test',
  loginUrl: 'https://login.example.test/',
  exchangeUrl: 'https://api.example.test/v1/apps/media-fixture/exchange',
  oauthClientId: '7d3c1f52-0b0e-4a57-9d5e-2f6a1c8b4e02',
  redirectUris: [`${mediaOrigin}/auth/callback`, `${mediaOrigin}/admin/auth/callback`]
};
/** 设置齐全的 Worker 环境。每次都是新的数据库绑定，核对结果不会从别的用例带过来。 */
export const jointBindings = (changes: Partial<JointBindings> = {}): JointBindings => ({
  MEDIA_SSO_SETTINGS: settings,
  HYPERDRIVE: { connectionString: 'postgresql://fixture:fixture@hyperdrive.example.test:5432/postgres' },
  ...changes
});
