// backend/src/vault.js
// Token vault: keys are "<provider>:<sessionToken>", values are plain objects.

export function memoryVault(now = () => Date.now()) {
  const store = new Map();
  return {
    async get(key) {
      const e = store.get(key);
      if (!e) return null;
      if (e.expiresAt && e.expiresAt <= now()) { store.delete(key); return null; }
      return e.value;
    },
    async put(key, value, ttlSeconds) {
      store.set(key, { value, expiresAt: now() + ttlSeconds * 1000 });
    },
    async delete(key) { store.delete(key); },
  };
}

// commands = { GetCommand, PutCommand, DeleteCommand } from @aws-sdk/lib-dynamodb,
// injected by the caller so this module (and its tests) have no AWS dependency.
export function dynamoVault({ tableName, client, commands, now = () => Date.now() }) {
  const { GetCommand, PutCommand, DeleteCommand } = commands;
  return {
    async get(key) {
      const res = await client.send(new GetCommand({ TableName: tableName, Key: { pk: key } }));
      const item = res.Item;
      if (!item) return null;
      // DynamoDB TTL deletion can lag by up to ~48h — enforce expiry on read.
      if (item.expiresAt && item.expiresAt * 1000 <= now()) return null;
      return JSON.parse(item.data);
    },
    async put(key, value, ttlSeconds) {
      await client.send(new PutCommand({
        TableName: tableName,
        Item: {
          pk: key,
          data: JSON.stringify(value),
          expiresAt: Math.floor(now() / 1000) + ttlSeconds,
        },
      }));
    },
    async delete(key) {
      await client.send(new DeleteCommand({ TableName: tableName, Key: { pk: key } }));
    },
  };
}
