// Verify the v7 migration using a fixed v6 database from 2.10.0
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createSqliteReceiptStore } from '../../../src/storage/receipts';
import { SCHEMA_VERSION } from '../../../src/storage/receipts/schema';
import { dumpTables, withPurchaseKeys } from '../../fixtures/sqlite-dump';
import { createFakeClock, createFakeIds } from './helpers';

const FIXTURE = readFileSync(new URL('./fixtures/receipts-v6.sql', import.meta.url), 'utf8');

const versionOf = (path: string): number => {
  const db = new Database(path, { readonly: true });
  try {
    return db.pragma('user_version', { simple: true }) as number;
  } finally {
    db.close();
  }
};

describe('schema v7 migration', () => {
  let dir: string;
  let path: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'receipt-store-v7-'));
    path = join(dir, 'receipts.sqlite');
    const v6 = new Database(path);
    v6.exec(FIXTURE);
    v6.close();
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  const open = () =>
    createSqliteReceiptStore({ path, clock: createFakeClock(), ids: createFakeIds() });

  it('upgrades a 2.10.0 file and leaves every existing row unchanged', async () => {
    const before = dumpTables(path);
    expect(versionOf(path)).toBe(6);
    expect(before['authorization_holds']).toHaveLength(2);
    expect(before['task_records']).toHaveLength(2);
    expect(before['transactions']).toHaveLength(5);

    const store = open();
    try {
      await store.init();
    } finally {
      await store.close();
    }

    const { authorization_receipts: added, ...existing } = dumpTables(path);
    expect(versionOf(path)).toBe(SCHEMA_VERSION);
    expect(added).toEqual([]);
    expect(existing).toStrictEqual(withPurchaseKeys(before));
  });

  it('reads the 2.10.0 records back and stores authorization receipts in the upgraded file', async () => {
    const store = open();
    try {
      await store.init();
      expect(await store.getTaskRecord('a2a_v6_paid')).toMatchObject({
        groupId: 'a2a-ctx_v6',
        state: 'TASK_STATE_COMPLETED',
      });
      expect(await store.getTaskRecord('a2a_v6_unpaid')).toMatchObject({ evictable: true });
      expect(await store.getAuthorizationHoldState('sha256:mandate_v5_consumed')).toBe('consumed');

      const receipt = {
        method: 'ap2' as const,
        reference: 'mandate_v5_consumed',
        status: 'success' as const,
        receipt: 'signed-receipt',
        transactionId: 'txn_v4_delivered',
        createdAt: '2026-01-01T00:00:01.000Z',
      };
      expect(await store.putAuthorizationReceipt(receipt)).toEqual(receipt);
      expect(await store.getAuthorizationReceipt('mandate_v5_consumed')).toEqual(receipt);
    } finally {
      await store.close();
    }
  });
});
