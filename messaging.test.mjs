import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, unlinkSync, rmdirSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createApp } from '../server.mjs';

async function start(path) {
  const app = createApp(path);
  await new Promise(resolve => app.server.listen(0, '127.0.0.1', resolve));
  const base = 'http://127.0.0.1:' + app.server.address().port;
  const request = async (path, method = 'GET', data) => {
    const res = await fetch(base + path, { method, ...(data === undefined ? {} : {
      headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(data)
    }) });
    const value = await res.json();
    assert.ok(res.ok, JSON.stringify(value));
    return value;
  };
  const stop = async () => {
    await new Promise(resolve => app.server.close(resolve));
    app.db.close();
  };
  return { app, base, request, stop };
}

test('local profiles, real-time messages, media, stickers and persistence', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'wesal-test-'));
  const dbPath = join(dir, 'test.sqlite');
  let instance = await start(dbPath);
  try {
    let { request, base } = instance;
    const a = await request('/api/profiles', 'POST', { name: 'أحمد' });
    const b = await request('/api/profiles', 'POST', { name: 'نورة' });
    assert.match(a.number, /^3\d{7}$/);
    assert.notEqual(a.number, b.number);
    const { id } = await request('/api/contact', 'POST', { owner: a.number, peer: b.number });
    const abort = new AbortController();
    const events = await fetch(base + '/events', { signal: abort.signal });
    const reader = events.body.getReader();
    await reader.read();
    const message = await request('/api/messages', 'POST', {
      conversation: id, sender: a.number, kind: 'text', body: 'مرحباً'
    });
    const change = await reader.read();
    assert.match(new TextDecoder().decode(change.value), /event: change/);
    abort.abort();
    const list = await request('/api/conversations?owner=' + b.number);
    assert.equal(list[0].unread, 1);
    await request('/api/delivered', 'POST', { owner: b.number });
    await request('/api/message-action', 'POST', { action: 'read', owner: b.number, conversation: id, message: message.id });
    const messages = () => request('/api/messages?owner=' + b.number + '&conversation=' + id);
    assert.equal((await messages()).messages[0].body, 'مرحباً');
    await request('/api/message-action', 'POST', { action: 'edit', message: message.id, body: 'أهلاً' });
    assert.equal((await messages()).messages[0].body, 'أهلاً');
    await request('/api/message-action', 'POST', { action: 'react', owner: b.number, message: message.id, emoji: '👍' });
    assert.equal((await messages()).messages[0].reactions[0].count, 1);
    await request('/api/message-action', 'POST', { action: 'delete', message: message.id });
    assert.equal((await messages()).messages[0].deleted, 1);
    assert.equal((await messages()).messages[0].body, '');
    const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/aZkAAAAASUVORK5CYII=', 'base64');
    const mediaResponse = await fetch(base + '/api/media?name=image.png', { method: 'POST', headers: { 'Content-Type': 'image/png' }, body: png });
    const media = await mediaResponse.json();
    assert.deepEqual(Buffer.from(await (await fetch(base + '/media/' + media.id)).arrayBuffer()), png);
    await request('/api/messages', 'POST', { conversation: id, sender: b.number, kind: 'media', media: media.id });
    const catalog = await request('/api/stickers?owner=' + a.number);
    assert.ok(catalog.stickers.length >= 6);
    await request('/api/messages', 'POST', { conversation: id, sender: a.number, kind: 'sticker', sticker: catalog.stickers[0].id });
    await request('/api/contact', 'PATCH', { owner: a.number, peer: b.number, alias: 'نونو', pinned: true });
    await request('/api/profile', 'PATCH', { number: a.number, name: 'أحمد علي', avatar: media.id });
    await instance.stop();
    instance = await start(dbPath);
    const restored = await instance.request('/api/profile?number=' + a.number);
    assert.equal(restored.name, 'أحمد علي');
    assert.equal(restored.avatar, media.id);
    const restoredChats = await instance.request('/api/conversations?owner=' + a.number);
    assert.equal(restoredChats[0].alias, 'نونو');
    assert.equal(restoredChats[0].pinned, 1);
    const restoredMessages = await instance.request('/api/messages?owner=' + a.number + '&conversation=' + id);
    assert.equal(restoredMessages.messages.length, 3);
  } finally {
    await instance.stop();
    for (const suffix of ['', '-wal', '-shm']) {
      const file = dbPath + suffix;
      if (existsSync(file)) unlinkSync(file);
    }
    rmdirSync(dir);
  }
});
