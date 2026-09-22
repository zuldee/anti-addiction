import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createAntiAddictionModule } from '../module.js';
import { MemoryStore } from '../store/memory.js';
import { cst, ALL_DAY_CURFEW } from './helpers.js';
import type { StoredRealNameRecord } from '../types.js';

test('persistent identity survives Redis cache expiry and admin flag applies only on reconnect', async () => {
  let now = cst(2026, 5, 1, 20, 30);
  let required = false;
  const store = new MemoryStore({ clock: () => now });
  const record: StoredRealNameRecord = {
    userId: 42, status: 'verified', ageGroup: 'adult', age: 30,
    birthDate: '1996-01-01', verifiedAt: now, updatedAt: now,
  };
  const engine = createAntiAddictionModule({
    env: 'development', policy: { curfew: ALL_DAY_CURFEW }, store, clock: () => now,
    realNameRepository: { async getRealName() { return required ? null : record; } },
  });
  const first = await engine.onPlayerConnect({ userId: 42, sessionId: 'first', clientIp: '127.0.0.1' });
  assert.equal(first.allowed, true);
  required = true;
  now += 5_000;
  assert.equal((await engine.onHeartbeat({ userId: 42, sessionId: 'first' })).allowed, true);
  await engine.onPlayerDisconnect({ userId: 42, sessionId: 'first' });
  const denied = await engine.onPlayerConnect({ userId: 42, sessionId: 'second', clientIp: '127.0.0.1' });
  assert.equal(denied.allowed, false);
  assert.equal(denied.denyReason, 'NOT_VERIFIED');
  required = false;
  now += 31 * 86400_000;
  assert.equal((await engine.onPlayerConnect({ userId: 42, sessionId: 'third', clientIp: '127.0.0.1' })).allowed, true);
  await engine.close();
});
