// backend/test/vault.test.js
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { memoryVault, dynamoVault } from '../src/vault.js';

test('memoryVault: get returns stored object, delete removes it', async () => {
  const v = memoryVault();
  await v.put('google:abc', { refreshToken: 'r1' }, 60);
  assert.deepEqual(await v.get('google:abc'), { refreshToken: 'r1' });
  await v.delete('google:abc');
  assert.equal(await v.get('google:abc'), null);
});

test('memoryVault: entries expire after ttlSeconds', async () => {
  let t = 1_000_000;
  const v = memoryVault(() => t);
  await v.put('k', { a: 1 }, 60);
  t += 59_000;
  assert.deepEqual(await v.get('k'), { a: 1 });
  t += 2_000;
  assert.equal(await v.get('k'), null);
});

function fakeDynamo() {
  const sent = [];
  const store = new Map();
  class GetCommand { constructor(input) { this.type = 'Get'; this.input = input; } }
  class PutCommand { constructor(input) { this.type = 'Put'; this.input = input; } }
  class DeleteCommand { constructor(input) { this.type = 'Delete'; this.input = input; } }
  const client = {
    async send(cmd) {
      sent.push(cmd);
      if (cmd.type === 'Put') { store.set(cmd.input.Item.pk, cmd.input.Item); return {}; }
      if (cmd.type === 'Get') return { Item: store.get(cmd.input.Key.pk) };
      if (cmd.type === 'Delete') { store.delete(cmd.input.Key.pk); return {}; }
    },
  };
  return { client, sent, commands: { GetCommand, PutCommand, DeleteCommand } };
}

test('dynamoVault: round-trips values and sets an epoch-seconds TTL attribute', async () => {
  const { client, sent, commands } = fakeDynamo();
  const now = () => 1_700_000_000_000; // ms
  const v = dynamoVault({ tableName: 'auth-tokens', client, commands, now });
  await v.put('github:s1', { accessToken: 'a' }, 7776000);
  const put = sent.find(c => c.type === 'Put');
  assert.equal(put.input.TableName, 'auth-tokens');
  assert.equal(put.input.Item.pk, 'github:s1');
  assert.equal(put.input.Item.expiresAt, 1_700_000_000 + 7776000);
  assert.deepEqual(await v.get('github:s1'), { accessToken: 'a' });
  await v.delete('github:s1');
  assert.equal(await v.get('github:s1'), null);
});

test('dynamoVault: treats items past expiresAt as missing (TTL deletion lags)', async () => {
  const { client, commands } = fakeDynamo();
  let t = 1_700_000_000_000;
  const v = dynamoVault({ tableName: 't', client, commands, now: () => t });
  await v.put('k', { a: 1 }, 60);
  t += 61_000;
  assert.equal(await v.get('k'), null);
});
