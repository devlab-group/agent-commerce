import { describe, expect, it } from 'vitest';
import type { ReceiptStore } from '../../../src/core';
import {
  hasMethodGroup,
  STORE_METHOD_GROUPS,
  type StoreMethodGroup,
} from '../../../src/core/store-method-groups';
import { receiptStoreConformanceCases } from '../../../src/testing/store-conformance';

const noop = async () => undefined;
const GROUPS = Object.keys(STORE_METHOD_GROUPS) as StoreMethodGroup[];

const groupOf = (group: StoreMethodGroup): Record<string, typeof noop> =>
  Object.fromEntries(STORE_METHOD_GROUPS[group].map((method) => [method, noop]));

async function groupCase(store: Record<string, unknown>) {
  const cases = await receiptStoreConformanceCases(() => ({
    store: { init: noop, close: noop, ...store } as unknown as ReceiptStore,
  }));
  return cases.find((c) => c.name.includes('method group completely or not at all'));
}

describe('store method groups', () => {
  it.each(GROUPS)('%s is present only when every method of the group is', (group) => {
    const full = groupOf(group);
    expect(hasMethodGroup(full as unknown as ReceiptStore, group)).toBe(true);
    for (const method of STORE_METHOD_GROUPS[group]) {
      const partial = { ...full, [method]: undefined } as unknown as ReceiptStore;
      expect(hasMethodGroup(partial, group)).toBe(false);
    }
    expect(hasMethodGroup(undefined, group)).toBe(false);
  });

  it('groups the authorization receipt methods together', () => {
    expect(STORE_METHOD_GROUPS.authorization_receipts).toEqual([
      'putAuthorizationReceipt',
      'getAuthorizationReceipt',
    ]);
  });

  it('fails the conformance group case for a store implementing part of task_records', async () => {
    const group = await groupCase({ putTaskRecord: noop, getTaskRecord: noop });
    await expect(group?.run()).rejects.toThrow(
      'task_records: implements putTaskRecord, getTaskRecord but not the rest of the group',
    );
  });

  it('fails the conformance group case for a store implementing part of authorization_receipts', async () => {
    const group = await groupCase({ putAuthorizationReceipt: noop });
    await expect(group?.run()).rejects.toThrow(
      'authorization_receipts: implements putAuthorizationReceipt but not the rest of the group',
    );
  });

  it('passes the conformance group case for a store with the whole group', async () => {
    const group = await groupCase(groupOf('authorization_receipts'));
    await expect(group?.run()).resolves.toBeUndefined();
  });
});
