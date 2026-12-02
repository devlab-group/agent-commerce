/**
 * Keep authorization receipts past retention sweeps so later writes for
 * the same reference return the original record.
 */
import type Database from 'better-sqlite3';
import { type AuthorizationReceiptRecord, toCommerceError } from '../../core';
import type { StoreGroupMethods } from '../../core/store-method-groups';
import { storedIso } from './params';

interface ReceiptRow {
  reference: string;
  method: string;
  status: string;
  error: string | null;
  reason: string | null;
  transaction_id: string | null;
  receipt: string;
  created_at: string;
}

function rowToRecord(row: ReceiptRow): AuthorizationReceiptRecord {
  return {
    method: row.method as AuthorizationReceiptRecord['method'],
    reference: row.reference,
    status: row.status as AuthorizationReceiptRecord['status'],
    receipt: row.receipt,
    ...(row.error !== null ? { error: row.error } : {}),
    ...(row.reason !== null ? { reason: row.reason } : {}),
    ...(row.transaction_id !== null ? { transactionId: row.transaction_id } : {}),
    createdAt: row.created_at,
  };
}

export function createAuthorizationReceiptMethods(
  db: Database.Database,
): StoreGroupMethods<'authorization_receipts'> {
  const select = db.prepare<[string], ReceiptRow>(
    'SELECT * FROM authorization_receipts WHERE reference = ?',
  );
  const insert = db.prepare(
    `INSERT INTO authorization_receipts
       (reference, method, status, error, reason, transaction_id, receipt, created_at)
     VALUES (@reference, @method, @status, @error, @reason, @transaction_id, @receipt, @created_at)
     ON CONFLICT (reference) DO NOTHING`,
  );
  const put = db.transaction((row: ReceiptRow): AuthorizationReceiptRecord => {
    insert.run(row);
    return rowToRecord(select.get(row.reference) as ReceiptRow);
  });

  return {
    async putAuthorizationReceipt(record) {
      try {
        return put.immediate({
          reference: record.reference,
          method: record.method,
          status: record.status,
          error: record.error ?? null,
          reason: record.reason ?? null,
          transaction_id: record.transactionId ?? null,
          receipt: record.receipt,
          created_at: storedIso(record.createdAt, 'createdAt'),
        });
      } catch (err) {
        throw toCommerceError(err, 'STORAGE_ERROR', 'Failed to store authorization receipt');
      }
    },

    async getAuthorizationReceipt(reference) {
      const row = select.get(reference);
      return row !== undefined ? rowToRecord(row) : undefined;
    },
  };
}
