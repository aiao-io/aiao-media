import type { MediaPlatformSso } from './platform-sso.ts';

/** 安装向导与用户端共用的公开账号配置。 */
export interface InstallationAuth {
  url: string;
  anonKey: string;
  storageUrl?: string;
}

/** 安装状态不包含服务端密钥或密码。 */
export interface InstallationStatus {
  business?: true;
  initialized: boolean;
  managed: boolean;
  bootstrapRequired: boolean;
  auth: InstallationAuth | MediaPlatformSso | null;
  /** 站点的 ICP 备案号，没配置就没有这一项。 */
  icpFiling?: string;
}

/** 密码只用于本次账号创建或验证。 */
export interface InstallationInput {
  email: string;
  password: string;
  bootstrapSecret: string;
  supabaseUrl?: string;
  anonKey?: string;
  serviceRoleKey?: string;
}
