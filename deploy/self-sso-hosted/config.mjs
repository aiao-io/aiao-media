import { mediaSsoCallbacks, readMediaPlatformSso } from '../../packages/api-contracts/src/platform-sso.ts';
import { mediaIdentityRoutes } from './identity-paths.mjs';

const hostname = /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)*[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const appIdPattern = /^[a-z][a-z0-9-]{0,62}$/;
const oauthIdPattern = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

function setting(env, name, validate) {
  const value = env[name];
  if (typeof value !== 'string' || !validate(value)) throw new Error(`Invalid or missing ${name}`);
  return value;
}

function isHttpsOrigin(value) {
  const url = URL.parse(value);
  return url?.protocol === 'https:' && url.origin === value && hostname.test(url.hostname);
}

export function mediaDeployment(env) {
  const media = setting(env, 'MEDIA_PUBLIC_ORIGIN', isHttpsOrigin);
  const auth = setting(env, 'AUTH_PUBLIC_ORIGIN', isHttpsOrigin);
  const api = setting(env, 'PLATFORM_API_PUBLIC_ORIGIN', isHttpsOrigin);
  const url = setting(env, 'IDENTITY_PUBLIC_ORIGIN', isHttpsOrigin);
  if (new Set([media, auth, api, url]).size !== 4) throw new Error('Public origins must be distinct');
  const appId = setting(env, 'MEDIA_PLATFORM_APP_ID', value => appIdPattern.test(value));
  const oauthClientId = setting(env, 'MEDIA_OAUTH_CLIENT_ID', value => oauthIdPattern.test(value));
  const anonKey = setting(env, 'SUPABASE_PUBLISHABLE_KEY', value => /^sb_publishable_[\w-]+$/.test(value));
  const redirectUris = mediaSsoCallbacks.map(path => `${media}${path}`);
  const browser = readMediaPlatformSso({
    mode: 'platform-sso',
    appId,
    loginUrl: `${auth}/`,
    exchangeUrl: `${api}/v1/apps/${appId}/exchange`,
    oauthClientId,
    url,
    anonKey,
    redirectUris,
    ...(env.MEDIA_PREVIOUS_DATA_ORIGIN ? { previousDataOrigin: env.MEDIA_PREVIOUS_DATA_ORIGIN } : {})
  });
  const registration = {
    app_id: appId,
    auth_mode: 'shared',
    oauth_client_id: oauthClientId,
    allowed_origins: [media],
    redirect_uris: redirectUris
  };
  return { browser, registration };
}

export function mediaIngress({ browser }, env) {
  const port = setting(env, 'MEDIA_API_PORT', value => /^[1-9]\d{0,4}$/.test(value) && Number(value) <= 65535);
  const root = setting(env, 'MEDIA_STATIC_ROOT', value =>
    /^\/(?:[a-zA-Z0-9_-][a-zA-Z0-9._-]*\/)*[a-zA-Z0-9_-][a-zA-Z0-9._-]*$/.test(value)
  );
  const media = new URL(browser.redirectUris[0]).host;
  const identity = new URL(browser.url);
  const exchange = new URL(browser.exchangeUrl);
  const csp = `default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; style-src 'self' 'unsafe-inline'; img-src 'self' blob: data: https:; media-src 'self' blob:; connect-src 'self' ${identity.origin} ${exchange.origin} wss://${identity.host}; font-src 'self' data:; worker-src 'self' blob:; object-src 'none'; base-uri 'self'; frame-ancestors 'none'; form-action 'self'`;
  return `${media} {
\tencode zstd gzip
\theader {
\t\tContent-Security-Policy "${csp}"
\t\tReferrer-Policy no-referrer
\t\tX-Content-Type-Options nosniff
\t}
\t@private path /auth/callback /admin/*
\theader @private Cache-Control no-store
\t@offline path /offline-worker.js /offline-shell.html /offline-manifest.json /app-config*.js
\theader @offline Cache-Control no-cache
\tredir /admin /admin/ 308
\thandle /api/* {
\t\treverse_proxy 127.0.0.1:${port}
\t}
\thandle_path /admin/* {
\t\troot * ${root}/admin
\t\ttry_files {path} /index.html
\t\tfile_server
\t}
\thandle {
\t\troot * ${root}
\t\ttry_files {path} /index.html
\t\tfile_server
\t}
}
`;
}

export function mediaProductIngress(env) {
  const port = setting(env, 'IDENTITY_GATEWAY_PORT', value => /^[1-9]\d{0,4}$/.test(value) && Number(value) <= 65535);
  if (port === env.MEDIA_API_PORT) throw new Error('Identity gateway and Media API ports must be distinct');
  return mediaIdentityRoutes(port);
}
