import { createHash } from 'node:crypto';
import type { Response } from 'express';
import { Prisma, type Invoice, type Transaksi } from '../generated/prisma/client';
import { fromPrismaInvoiceDateMode, normalizeTransactionDate, type InvoiceDateMode } from './invoice-date-mode';
import { postgresConnectionOptions } from './postgres-connection';
import { prisma } from './prisma';

type Tx = Prisma.TransactionClient;
type Detail = Invoice & { transactions: Transaksi[] };

// Prisma qualifies ORM queries, but raw SQL would otherwise follow search_path.
// Only the quoted, deployment-configured schema is an identifier. IDs stay bound.
const { schema } = postgresConnectionOptions(process.env.DATABASE_URL, process.env);
const schemaName = Prisma.raw('"' + schema.replace(/"/g, '""') + '"');

export class WriteError extends Error {
  constructor(message: string, readonly status = 400) {
    super(message);
  }
}

export async function write<T>(res: Response, action: (tx: Tx) => Promise<T>, status = 200) {
  try {
    const result = await prisma.$transaction(action, { maxWait: 5000, timeout: 20000 });
    res.status(status).json(result);
  } catch (error) {
    if (error instanceof WriteError) {
      res.status(error.status).json({ error: error.message });
      return;
    }
    console.error('Invoice write failed:', error);
    res.status(500).json({ error: 'Gagal menyimpan perubahan.' });
  }
}

export function integer(value: unknown, label: string, min = 0): number {
  const n = typeof value === 'string' && value.trim() ? Number(value) : value;
  if (typeof n !== 'number' || !Number.isInteger(n) || n < min || n > 2147483647) {
    throw new WriteError(`${label} harus bilangan bulat antara ${min} dan 2.147.483.647.`);
  }
  return n;
}

export function requiredText(value: unknown, label: string): string {
  if (typeof value !== 'string' || !value.trim()) throw new WriteError(`${label} wajib diisi.`);
  return value.trim();
}

export function parseDate(value: unknown, mode: InvoiceDateMode) {
  try {
    return normalizeTransactionDate(value, mode);
  } catch {
    throw new WriteError('Isi tanggal transaksi yang valid (YYYY-MM-DD).');
  }
}

// Reuse the same validation for create, append and partial edits. Keep the two
// existing minimum defaults (invoice form 0, single transaction endpoint 10).
export function parseRow(input: Record<string, unknown>, mode: InvoiceDateMode, defaultMin: number, old?: Transaksi) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new WriteError('Baris transaksi tidak valid.');
  const source: Record<string, unknown> = { ...old, ...input };
  const berat = integer(source.berat, 'Berat', 1);
  const min = integer(!old && (source.min === '' || source.min == null) ? defaultMin : source.min, 'Minimum');
  const tarif = integer(!old && (source.tarif === '' || source.tarif == null) ? 0 : source.tarif, 'Tarif');
  // Editing a note or a name must not reprice a historical entry.
  const unchanged = old && old.berat === berat && old.min === min && old.tarif === tarif;
  const total = unchanged ? old.total : integer(Math.max(berat, min) * tarif, 'Total transaksi');
  if (input.total !== undefined && integer(input.total, 'Total transaksi') !== total) {
    throw new WriteError('Total tidak sesuai dengan berat, minimum, dan tarif.');
  }
  if (old && mode !== 'enabled' && input.tanggal != null) {
    throw new WriteError('Mode tanggal sudah berubah. Muat ulang invoice sebelum mengedit tanggal.', 409);
  }
  const tanggal = old && (mode !== 'enabled' || input.tanggal === undefined)
    ? old.tanggal : parseDate(input.tanggal, mode);
  if (source.keterangan != null && typeof source.keterangan !== 'string') {
    throw new WriteError('Keterangan harus berupa teks.');
  }
  return {
    tanggal, berat, min, tarif, total,
    pengirim: old && input.pengirim === undefined ? old.pengirim : requiredText(input.pengirim, 'Pengirim'),
    penerima: old && input.penerima === undefined ? old.penerima : requiredText(input.penerima, 'Penerima'),
    noResi: old && input.noResi === undefined ? old.noResi : requiredText(input.noResi, 'No STT'),
    coly: integer(source.coly, 'Coly', 1),
    keterangan: old && input.keterangan === undefined ? old.keterangan : source.keterangan || null,
  };
}

function fingerprint(values: unknown[]) {
  return createHash('sha256').update(JSON.stringify(values)).digest('hex');
}

export function withVersion(row: Transaksi) {
  const version = fingerprint([row.id, row.invoiceId, row.tanggal, row.pengirim, row.penerima,
    row.noResi, row.coly, row.berat, row.min, row.tarif, row.total, row.keterangan]);
  return { ...row, version };
}

export function invoiceDetail(invoice: Detail) {
  const { id, title, createdAt, total, showKeteranganColumn, printSettings } = invoice;
  const dateMode = fromPrismaInvoiceDateMode(invoice.dateMode);
  const transactions = invoice.transactions.map(withVersion);
  // Printing is independent of editing line items. All detail reads use the same row order.
  const version = fingerprint([id, title, dateMode, showKeteranganColumn, transactions.map(t => t.version)]);
  return { id, title, createdAt, total, count: transactions.length, dateMode,
    showKeteranganColumn, printSettings, transactions, version };
}

export const detailInclude = { transactions: { orderBy: { id: 'asc' } } } as const;

export function checkVersion(expected: unknown, actual: string) {
  if (expected !== actual) {
    throw new WriteError('Data telah berubah. Muat ulang invoice sebelum menyimpan.', 409);
  }
}

// Lock the parent before reading mutable state, then the children. Every route
// that writes an invoice or its rows must follow this order.
export async function lockInvoice(tx: Tx, id: number, inTrash = false) {
  const rows = await tx.$queryRaw<{ deletedAt: Date | null }[]>
    `SELECT "deletedAt" FROM ${schemaName}."Invoice" WHERE id = ${id} FOR UPDATE`;
  if (!rows.length) throw new WriteError('Invoice tidak ditemukan.', 404);
  if ((rows[0].deletedAt !== null) !== inTrash) {
    throw new WriteError(inTrash ? 'Invoice tidak ada di Sampah.' : 'Invoice sudah di Sampah.', 409);
  }
}

export async function lockRow(tx: Tx, id: number, expected: unknown) {
  const ref = await tx.transaksi.findUnique({ where: { id }, select: { invoiceId: true } });
  if (!ref) throw new WriteError('Transaksi tidak ditemukan.', 404);
  if (ref.invoiceId !== null) {
    await lockInvoice(tx, ref.invoiceId);
  } else {
    await tx.$queryRaw`SELECT id FROM ${schemaName}."Transaksi" WHERE id = ${id} FOR UPDATE`;
  }
  const row = await tx.transaksi.findUnique({ where: { id }, include: { invoice: { select: { dateMode: true } } } });
  if (!row) throw new WriteError('Transaksi tidak ditemukan.', 404);
  checkVersion(expected, withVersion(row).version);
  return row;
}

export async function refreshTotals(tx: Tx, invoiceId: number) {
  const result = await tx.transaksi.aggregate({
    where: { invoiceId }, _sum: { total: true }, _count: true,
  });
  const total = integer(result._sum.total ?? 0, 'Total invoice');
  await tx.invoice.update({ where: { id: invoiceId }, data: { total, count: result._count } });
}
