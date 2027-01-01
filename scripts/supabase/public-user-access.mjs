/**
 * 普通用户的数据库角色碰得到什么：逐项列出来，和 deploy/self-sso-hosted/public-user-access.json 比。
 *
 * `db` 是 PGlite 的连接，以属主身份。
 */
const rows = async (db, sql, params) => (await db.query(sql, params)).rows;

/** 收回写给所有人的函数执行权，只留给原来的几个角色。普通用户能用的都要另外写明，不能靠它。 */
export const withdrawPublicExecution = db =>
  db.exec(`DO $$
    DECLARE v_signature text;
    BEGIN
      FOR v_signature IN
        SELECT p.oid::regprocedure::text FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
        WHERE n.nspname !~ '^pg_' AND n.nspname NOT IN ('information_schema', 'platform_registry') AND p.proname !~ '^platform_'
          AND p.prorettype NOT IN ('trigger'::regtype, 'event_trigger'::regtype)
          AND EXISTS (SELECT 1 FROM aclexplode(COALESCE(p.proacl, acldefault('f', p.proowner))) g WHERE g.grantee = 0)
      LOOP
        EXECUTE format('REVOKE EXECUTE ON ROUTINE %s FROM PUBLIC', v_signature);
        EXECUTE format('GRANT EXECUTE ON ROUTINE %s TO anon, authenticated, service_role', v_signature);
      END LOOP;
    END $$`);

/** 每张表、每个字段上某个角色实际有的权限，写给所有人的也算。 */
export const tablePrivileges = async (db, role) =>
  new Set(
    (
      await rows(
        db,
        `WITH tables AS (
           SELECT c.oid, c.oid::regclass::text AS name, c.relkind FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
           WHERE n.nspname !~ '^pg_' AND n.nspname <> 'information_schema' AND c.relkind IN ('r', 'p', 'v', 'm', 'f')
             AND has_schema_privilege($1, n.oid, 'USAGE')
         )
         SELECT privilege || ' ' || name AS item FROM tables,
           unnest(ARRAY['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER']) AS privilege
         WHERE has_table_privilege($1, tables.oid, privilege)
         UNION ALL
         SELECT privilege || ' ' || name || ' (' || a.attname || ')' FROM tables
           JOIN pg_attribute a ON a.attrelid = tables.oid AND a.attnum > 0 AND NOT a.attisdropped,
           unnest(ARRAY['SELECT', 'INSERT', 'UPDATE', 'REFERENCES']) AS privilege
         WHERE has_column_privilege($1, tables.oid, a.attnum, privilege)`,
        [role]
      )
    ).map(row => row.item)
  );
/** 某个角色执行得了的函数，触发器函数不算。 */
export const executable = async (db, role) =>
  new Set(
    (
      await rows(
        db,
        `SELECT p.oid::regprocedure::text AS name FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
         WHERE n.nspname !~ '^pg_' AND n.nspname <> 'information_schema' AND has_schema_privilege($1, n.oid, 'USAGE')
           AND p.prorettype NOT IN ('trigger'::regtype, 'event_trigger'::regtype) AND has_function_privilege($1, p.oid, 'EXECUTE')`,
        [role]
      )
    ).map(row => row.name)
  );
/** 对某个角色生效的规则，写给所有人的也算。 */
export const policiesOf = (db, role) =>
  rows(
    db,
    `SELECT p.polrelid::regclass::text AS name, p.polname AS policy, p.polpermissive AS permissive, p.polcmd AS command
     FROM pg_policy p WHERE p.polroles && ARRAY[0, $1::regrole]::oid[]`,
    [role]
  );
/**
 * 普通用户碰得到的每一项，平台自己给的不算。名字都带模式，写法和登录平台的名单一样。
 * 靠写给所有人的执行权才用得到的不算：在事务里先收回再数，数完退掉。
 */
export async function accessOf(db, role) {
  await db.exec('BEGIN');
  try {
    await withdrawPublicExecution(db);
    await db.exec("SET LOCAL search_path = ''");
    const schemas = await rows(
      db,
      `SELECT privilege || ' schema ' || nspname AS item FROM pg_namespace, unnest(ARRAY['USAGE', 'CREATE']) AS privilege
       WHERE nspname !~ '^pg_' AND nspname <> 'information_schema' AND has_schema_privilege($1, oid, privilege)`,
      [role]
    );
    const tables = [...(await tablePrivileges(db, role))];
    const whole = new Set(tables.filter(item => !item.endsWith(')')));
    return [
      ...schemas.map(row => row.item).filter(item => item !== 'USAGE schema public'),
      ...tables.filter(item => whole.has(item) || !whole.has(item.replace(/ \(.*$/, ''))),
      ...[...(await executable(db, role))]
        .map(name => `EXECUTE ${name}`)
        .filter(item => !item.includes(' public.platform_')),
      ...(await policiesOf(db, role)).map(policy => `policy ${policy.policy} on ${policy.name}`)
    ]
      .map(item => `${role} ${item}`)
      .sort();
  } finally {
    await db.exec('ROLLBACK');
  }
}
