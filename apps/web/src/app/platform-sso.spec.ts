import { mediaSsoRedirect } from '@aiao-media/api-contracts';
import { describe, expect, it } from 'vitest';
import { validateSupabaseAuthConfig } from './supabase-auth-config';

const identity = { url: 'https://identity.example.test', anonKey: 'sb_publishable_fixture' };
const deployment = {
  ...identity,
  mode: 'platform-sso',
  appId: 'aiao-media',
  loginUrl: 'https://login.example.test/',
  exchangeUrl: 'https://api.example.test/v1/apps/aiao-media/exchange',
  oauthClientId: '00000000-0000-4000-8000-000000000001',
  redirectUris: ['https://media.example.test/auth/callback', 'https://media.example.test/admin/auth/callback']
};

describe('Media 平台统一登陆公开配置', () => {
  it('显式保留 SSO 模式并且兼容旧版部署', () => {
    expect(validateSupabaseAuthConfig(deployment)).toEqual(deployment);
    expect(validateSupabaseAuthConfig(identity)).toEqual(identity);
  });

  it('SSO 缺项、回调不一致或未知模式不退回密码登陆', () => {
    for (const malformed of [
      { ...deployment, exchangeUrl: 'https://api.example.test/v1/apps/other/exchange' },
      { ...deployment, loginUrl: 'http://login.example.test/' },
      { ...deployment, redirectUris: ['https://*.example.test/auth/callback', deployment.redirectUris[1]] },
      { ...deployment, redirectUris: [deployment.redirectUris[0], 'https://another.example.test/admin/auth/callback'] },
      { ...deployment, oauthClientId: undefined },
      { ...identity, mode: 'unsupported' }
    ])
      expect(() => validateSupabaseAuthConfig(malformed)).toThrow();
  });
});

describe('SSO 回调所在部署', () => {
  it('另一个公开来源不能使用当前部署的回调', () => {
    const config = validateSupabaseAuthConfig(deployment);
    if (config.mode !== 'platform-sso') throw new Error('Expected platform login');
    expect(() => mediaSsoRedirect(config, 'web', new URL('https://other.example.test'))).toThrow();
    expect(mediaSsoRedirect(config, 'admin', new URL(deployment.redirectUris[0]))).toBe(deployment.redirectUris[1]);
  });
});
