// Test the upgrade to v8 against a fixed schema v7 fixture from 2.15.0
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createSqliteReceiptStore } from '../../../src/storage/receipts';
import { SCHEMA_VERSION } from '../../../src/storage/receipts/schema';
import { dumpTables, withPurchaseKeys } from '../../fixtures/sqlite-dump';
import { createFakeClock, createFakeIds } from './helpers';

const FIXTURE = readFileSync(new URL('./fixtures/receipts-v7.sql', import.meta.url), 'utf8');

const versionOf = (path: string): number => {
  const db = new Database(path, { readonly: true });
  try {
    return db.pragma('user_version', { simple: true }) as number;
  } finally {
    db.close();
  }
};

describe('schema v8 migration', () => {
  let dir: string;
  let path: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'receipt-store-v8-'));
    path = join(dir, 'receipts.sqlite');
    const v7 = new Database(path);
    v7.exec(FIXTURE);
    v7.close();
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  const open = () =>
    createSqliteReceiptStore({ path, clock: createFakeClock(), ids: createFakeIds() });

  it('upgrades a 2.15.0 file and leaves every existing row unchanged', async () => {
    const before = dumpTables(path);
    expect(versionOf(path)).toBe(7);
    expect(before['payment_attempts']?.length).toBeGreaterThan(0);
    expect(before['authorization_receipts']).toHaveLength(1);

    const store = open();
    try {
      await store.init();
    } finally {
      await store.close();
    }

    expect(versionOf(path)).toBe(SCHEMA_VERSION);
    expect(dumpTables(path)).toStrictEqual(withPurchaseKeys(before));
  });

  it('holds a purchase in the upgraded file and lets none of the old attempts hold one', async () => {
    const store = open();
    const reserve = (replayKey: string) =>
      store.reservePaymentAttempt({
        requestId: `req_${replayKey}`,
        resourceId: 'resource.report',
        provider: 'x402',
        replayKey,
        amount: '0.01',
        currency: 'USDC',
        uniquePurchase: { key: 'sha256:invoice' },
      });
    try {
      await store.init();
      expect(store.descriptor.capabilities).toContain('unique-purchases');

      const first = await reserve('replay_v8_first');

      await expect(reserve('replay_v8_second')).rejects.toMatchObject({
        code: 'PAYMENT_REPLAYED',
        details: { purchase: { attemptId: first.id, status: 'reserved' } },
      });
    } finally {
      await store.close();
    }
  });
});
