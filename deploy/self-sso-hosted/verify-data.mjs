import { createClient } from '@supabase/supabase-js';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';

export async function verifyData({
  env,
  db,
  user,
  workspaceId,
  media,
  central,
  other,
  outsider,
  disable,
  enable,
  rpc
}) {
  const jpg = await readFile(new URL('../../apps/web/public/image-examples/ceramic.jpg', import.meta.url));
  const sourceId = randomUUID();
  const digest = createHash('sha256').update(jpg).digest('hex');
  const name = `${user}/${workspaceId}/${sourceId}/${digest}.jpg`;
  const image = {
    workspaceId,
    sourceId,
    version: digest,
    path: name,
    mimeType: 'image/jpeg',
    width: 128,
    height: 128,
    bytes: jpg.length,
    sha256: digest,
    status: 'pending',
    revision: 1,
    baseRevision: 0
  };
  const api = token => createClient(env.url, env.env.ANON_KEY, { accessToken: async () => token });
  const owner = api(media);
  assert.ifError((await owner.from('media_file_records').insert(image)).error);
  const object = token => api(token).storage.from('aiao-media-images');
  assert.ifError((await object(media).upload(name, jpg, { contentType: 'image/jpeg' })).error);
  assert.ifError(
    (
      await owner
        .from('media_file_records')
        .update({ status: 'uploaded', baseRevision: 1, revision: 2 })
        .eq('path', name)
    ).error
  );
  const bytes = await object(media).download(name);
  assert.ifError(bytes.error);
  assert.deepEqual(Buffer.from(await bytes.data.arrayBuffer()), jpg);
  for (const token of [central, other, outsider]) {
    assert.ok((await object(token).download(name)).error);
    const response = await api(token).from('media_file_records').select('path').eq('path', name);
    assert.ifError(response.error);
    assert.deepEqual(response.data, []);
  }
  await verifyBroadcast(env, media, central, other, outsider, user, async () => {
    await db.query("select realtime.send(jsonb_build_object('fixture',true),'changes',$1,true)", [
      `rx:changes:bucket:user:${user}`
    ]);
  });
  await disable();
  assert.ok((await object(media).download(name)).error);
  assert.equal(await (await rpc('media_sso_member_authorized', media)).json(), false);
  assert.notEqual(await channelStatus(env, media, `rx:changes:bucket:user:${user}`), 'ok');
  await enable();
  console.log('真实 Storage 与 Realtime：仅本人可读原图；跨应用、跨所有者及撤权后重连均拒绝');
  return {
    name,
    async verifyRestored() {
      const restored = await object(media).download(name);
      assert.ifError(restored.error);
      assert.deepEqual(Buffer.from(await restored.data.arrayBuffer()), jpg);
      assert.ok((await object(outsider).download(name)).error);
    }
  };
}

function channel(env, token, name) {
  const endpoint = new URL(env.realtimeUrl);
  endpoint.searchParams.set('apikey', token);
  endpoint.searchParams.set('vsn', '1.0.0');
  const socket = new WebSocket(endpoint);
  const topic = `realtime:${name}`;
  const messages = [];
  let closed = false;
  socket.addEventListener('close', () => {
    closed = true;
  });
  socket.addEventListener('message', event => messages.push(JSON.parse(event.data)));
  const opened = new Promise((resolve, reject) => {
    socket.addEventListener('open', resolve, { once: true });
    socket.addEventListener('error', () => reject(new Error('Realtime connection failed')), { once: true });
  });
  const wait = async find => {
    const deadline = Date.now() + 5000;
    while (Date.now() < deadline) {
      const result = messages.find(find);
      if (result) return result;
      if (closed) return null;
      await new Promise(done => setTimeout(done, 30));
    }
    return null;
  };
  return {
    close: () => socket.close(),
    async join() {
      await opened;
      socket.send(
        JSON.stringify({
          topic,
          event: 'phx_join',
          ref: 'join',
          payload: { config: { private: true, broadcast: { ack: false, self: false } }, access_token: token }
        })
      );
      return (
        (await wait(e => e.event === 'phx_reply' && e.ref === 'join'))?.payload ?? {
          status: closed ? 'closed' : 'timeout'
        }
      );
    },
    async broadcast() {
      return (await wait(e => e.event === 'broadcast' && e.payload.event === 'changes'))?.payload.payload;
    }
  };
}

/** 直接连 Realtime 订阅一个私有频道，返回应答的状态，成功时是 `ok`。 */
export async function channelStatus(env, token, topic) {
  const socket = channel(env, token, topic);
  try {
    return (await socket.join()).status;
  } finally {
    socket.close();
  }
}

async function verifyBroadcast(env, media, central, other, outsider, user, publish) {
  const topic = `rx:changes:bucket:user:${user}`;
  const socket = channel(env, media, topic);
  try {
    const status = await socket.join();
    assert.equal(status.status, 'ok', JSON.stringify(status));
    for (const token of [central, other, outsider]) assert.notEqual(await channelStatus(env, token, topic), 'ok');
    await publish();
    assert.equal((await socket.broadcast())?.fixture, true);
  } finally {
    socket.close();
  }
}
