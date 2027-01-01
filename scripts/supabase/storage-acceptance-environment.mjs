import { spawn } from 'node:child_process';
import { createHmac, randomBytes } from 'node:crypto';
import { chmod, mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { resolve } from 'node:path';
import { parse, stringify } from 'yaml';
import { buildProductionBundle } from './build-production-supabase-bundle.mjs';
import { storageKongConfiguration } from './storage-kong.mjs';

const root = resolve(import.meta.dirname, '../..');

async function port() {
  const server = createServer();
  await new Promise((done, fail) => server.once('error', fail).listen(0, '127.0.0.1', done));
  const value = server.address().port;
  await new Promise((done, fail) => server.close(error => (error ? fail(error) : done())));
  return value;
}

/** 签一个一小时有效的令牌。`secret` 是这一套环境自己随机生成的。 */
export function signToken(claims, secret) {
  const encode = value => Buffer.from(JSON.stringify(value)).toString('base64url');
  const now = Math.floor(Date.now() / 1000);
  const value = `${encode({ alg: 'HS256', typ: 'JWT' })}.${encode({ iss: 'aiao-storage-test', iat: now, exp: now + 3600, ...claims })}`;
  return `${value}.${createHmac('sha256', secret).update(value).digest('base64url')}`;
}

/**
 * 每次验收使用独立凭据、随机项目与数据卷，不读取开发或正式环境的私有配置。
 *
 * `storage: false` 不启动对象存储，换成本地开发那份空表：不碰图片的验收用它，少一个镜像和一份内存。
 */
export async function storageAcceptanceEnvironment(browserOrigin, options = {}) {
  const temporary = resolve(root, 'tmp');
  await mkdir(temporary, { recursive: true, mode: 0o700 });
  const directory = await mkdtemp(resolve(temporary, 'image-storage-'));
  await chmod(directory, 0o700);
  const project = `aiao-media-storage-${randomBytes(6).toString('hex')}`;
  const secret = randomBytes(32).toString('hex');
  const apiPort = await port();
  const realtimePort = options.directRealtime ? await port() : undefined;
  const url = `http://127.0.0.1:${apiPort}`;
  const env = {
    COMPOSE_PROJECT_NAME: project,
    POSTGRES_PASSWORD: randomBytes(24).toString('hex'),
    JWT_SECRET: secret,
    REALTIME_DB_ENC_KEY: randomBytes(8).toString('hex'),
    SECRET_KEY_BASE: randomBytes(48).toString('hex'),
    ANON_KEY: signToken({ role: 'anon' }, secret),
    SERVICE_ROLE_KEY: signToken({ role: 'service_role' }, secret),
    API_PORT: String(apiPort),
    DB_PORT: String(await port()),
    MAIL_PORT: String(await port())
  };
  const local = parse(await readFile(resolve(root, 'infra/supabase/docker-compose.yml'), 'utf8'));
  const production = parse(await readFile(resolve(root, 'deploy/self-hosted/compose.yaml'), 'utf8'), { merge: true });
  const services = Object.fromEntries(
    ['db', 'auth', 'rest', 'realtime', 'mail', 'kong-config', 'kong'].map(name => [name, local.services[name]])
  );
  if (realtimePort) {
    services.realtime.ports = [`127.0.0.1:${realtimePort}:4000`];
    services.realtime.environment.SELF_HOST_TENANT_NAME = '127';
    services.realtime.healthcheck.test[1] = services.realtime.healthcheck.test[1].replace('/realtime-dev/', '/127/');
  }
  services.db.volumes = services.db.volumes.map(value =>
    value.startsWith('./') ? resolve(root, 'infra/supabase', value) : value
  );
  services.auth.environment.GOTRUE_SITE_URL = browserOrigin;
  services.auth.environment.GOTRUE_URI_ALLOW_LIST = `${browserOrigin}/**`;
  Object.assign(services.auth.environment, options.auth);
  services.rest.environment.PGRST_DB_PRE_REQUEST = 'storage_acceptance.before_request';
  services.kong.depends_on = {
    'kong-config': { condition: 'service_completed_successfully' },
    auth: { condition: 'service_healthy' },
    rest: { condition: 'service_healthy' },
    realtime: { condition: 'service_healthy' },
    ...(options.storage === false ? {} : { storage: { condition: 'service_healthy' } })
  };
  services['kong-config'].volumes = ['./kong.yml:/template/kong.yml:ro', 'kong-config:/config'];
  if (options.storage !== false) {
    services.storage = production.services.storage;
    Object.assign(services.storage.environment, {
      STORAGE_PUBLIC_URL: url,
      TENANT_ID: project,
      GLOBAL_S3_BUCKET: project
    });
  }
  const config = {
    name: project,
    services,
    volumes: { 'kong-config': {}, 'db-data': {}, 'db-config': {}, originals: {} }
  };
  if (options.directRealtime) {
    config.volumes['restored-originals'] = {};
    services['restore-originals'] = {
      image: services['kong-config'].image,
      profiles: ['restore-fixture'],
      network_mode: 'none',
      volumes: ['originals:/source:ro', 'restored-originals:/restore', './backup:/backup'],
      command: [
        'sh',
        '-ec',
        'umask 077; test -z "$(ls -A /restore)"; tar -C /source -cpf /backup/originals.tar .; tar -C /restore -xpf /backup/originals.tar'
      ]
    };
  }
  const kong = storageKongConfiguration(await readFile(resolve(root, 'infra/supabase/kong.template.yml'), 'utf8'), [
    browserOrigin
  ]);
  await writeFile(resolve(directory, 'kong.yml'), stringify(kong), { mode: 0o600 });
  const composeFile = resolve(directory, 'compose.yml');
  await writeFile(composeFile, stringify(config), { mode: 0o600 });
  const envFile = resolve(directory, '.env');
  await writeFile(
    envFile,
    Object.entries(env)
      .map(([key, value]) => `${key}=${value}`)
      .join('\n') + '\n',
    { mode: 0o600 }
  );
  const output = resolve(directory, 'compose.log');
  const { createWriteStream } = await import('node:fs');
  const log = createWriteStream(output, { mode: 0o600 });
  function compose(args, input) {
    return new Promise((done, fail) => {
      const child = spawn('docker', ['compose', '--env-file', envFile, '-f', composeFile, ...args], {
        env: { PATH: process.env.PATH, HOME: process.env.HOME, DOCKER_HOST: process.env.DOCKER_HOST, ...env },
        stdio: ['pipe', 'pipe', 'pipe']
      });
      child.stdout.pipe(log, { end: false });
      child.stderr.pipe(log, { end: false });
      child.stdin.end(input);
      child.once('error', fail);
      child.once('exit', code =>
        code === 0 ? done() : fail(new Error(`Storage acceptance container command failed (${code}); see ${output}`))
      );
    });
  }
  const execute = sql =>
    compose(['exec', '-T', 'db', 'psql', '-U', 'supabase_admin', '-d', 'postgres', '-v', 'ON_ERROR_STOP=1'], sql);
  // 验收库专用。由 PostgreSQL 拒绝只读事务内的写入，Storage 自行执行桶的大小限制。
  const setImageWriteMode = mode =>
    execute(`
    CREATE OR REPLACE FUNCTION storage_acceptance.before_request() RETURNS void LANGUAGE plpgsql AS $$
    BEGIN
      IF ${mode === 'read-only' ? 'true' : 'false'} AND current_setting('request.path', true) = '/media_file_records' THEN
        SET LOCAL transaction_read_only = on;
      END IF;
    END; $$;
    UPDATE storage.buckets SET file_size_limit = ${mode === 'file-limit' ? 1 : 16777216} WHERE id = 'aiao-media-images';
    DROP POLICY IF EXISTS storage_acceptance_deny_insert ON storage.objects;
    ${mode === 'denied' ? 'CREATE POLICY storage_acceptance_deny_insert ON storage.objects AS RESTRICTIVE FOR INSERT TO authenticated WITH CHECK (false);' : ''}
  `);
  return {
    url,
    env,
    directory,
    realtimeUrl: realtimePort ? `ws://127.0.0.1:${realtimePort}/socket/websocket` : undefined,
    setImageWriteMode,
    async restoreDrill() {
      if (!options.directRealtime) throw new Error('Restore drill is only available in the disposable SSO stack');
      await compose([
        'exec',
        '-T',
        'db',
        'sh',
        '-ec',
        'umask 077; pg_dump -U supabase_admin -Fc -f /tmp/media-sso-fixture.dump postgres; createdb -U supabase_admin -T template0 media_sso_restore; pg_restore -U supabase_admin -d media_sso_restore --exit-on-error /tmp/media-sso-fixture.dump'
      ]);
      return 'media_sso_restore';
    },
    async restoreOriginals() {
      if (!options.directRealtime) throw new Error('Originals restore is only available in the disposable SSO stack');
      await mkdir(resolve(directory, 'backup'), { mode: 0o700 });
      await compose(['stop', 'storage']);
      await compose(['run', '--rm', '--no-deps', 'restore-originals']);
      services.storage.volumes = ['restored-originals:/var/lib/storage'];
      await writeFile(composeFile, stringify(config), { mode: 0o600 });
      await compose(['up', '-d', '--no-deps', '--wait', '--wait-timeout', '60', 'storage']);
    },
    executeSso(sql, appId, tenantId) {
      return compose(
        [
          'exec',
          '-T',
          'db',
          'psql',
          '-U',
          'supabase_admin',
          '-d',
          'postgres',
          '-v',
          'ON_ERROR_STOP=1',
          '-v',
          `app_id=${appId}`,
          '-v',
          `tenant_id=${tenantId}`
        ],
        sql
      );
    },
    /** 起好容器，装上产品的结构：默认是现在的生产初始化包，验证升级的给出旧库的 SQL。 */
    async start(database = async () => (await buildProductionBundle(resolve(directory, 'bootstrap.sql'))).sql) {
      console.log(`Starting isolated PostgreSQL, Auth${options.storage === false ? '' : ', Storage'} and Kong.`);
      await compose(['up', '-d', '--wait', '--wait-timeout', '180']);
      if (options.storage === false)
        await execute(await readFile(resolve(root, 'infra/supabase/migrations/001-local-storage-standin.sql'), 'utf8'));
      await execute(await database());
      await execute(
        'CREATE SCHEMA storage_acceptance; GRANT USAGE ON SCHEMA storage_acceptance TO anon, authenticated, service_role;'
      );
      await setImageWriteMode('normal');
    },
    async restartStorage() {
      await compose(['restart', '--no-deps', 'storage']);
      await compose(['up', '-d', '--wait', '--wait-timeout', '60', 'storage']);
    },
    async close() {
      try {
        if (realtimePort) await compose(['logs', '--tail', '80', 'realtime']);
        await compose(['down', '--volumes', '--remove-orphans', '--timeout', '5']);
      } finally {
        await new Promise(done => log.end(done));
      }
    }
  };
}
