import { Prisma } from '../generated/prisma/client';
import { Router, Request, Response } from 'express';
import { normalizeInvoiceDateMode, toPrismaInvoiceDateMode } from '../lib/invoice-date-mode';
import { prisma } from '../lib/prisma';
import { hasDuplicateNoResiInRequest } from '../lib/no-resi';
import {
  checkVersion, detailInclude, integer, invoiceDetail, lockInvoice, parseDate, parseRow,
  requiredText, write, WriteError,
} from '../lib/invoice-writes';
export { hasDuplicateNoResiInRequest };

const router = Router();

// Invoice history filters are calendar dates in WITA, regardless of the server timezone.
function startOfDay(value: string) {
  const day = parseDate(value, 'enabled')!;
  return new Date(day.getTime() - 8 * 60 * 60 * 1000);
}

function toInvoiceListResponse(invoice: {
  id: number;
  title: string;
  createdAt: Date;
  total: number;
  _count: { transactions: number };
  showKeteranganColumn: boolean;
}) {
  return {
    id: invoice.id,
    title: invoice.title,
    createdAt: invoice.createdAt,
    total: invoice.total,
    count: invoice._count.transactions,
    showKeteranganColumn: invoice.showKeteranganColumn,
  };
}

// GET /api/invoice - List all invoices (newest first) with pagination, search, and date filter
router.get('/', async (req: Request, res: Response) => {
  try {
    // Parse pagination params
    const page = Math.max(1, parseInt(req.query.page as string, 10) || 1);
    const limit = Math.min(50, Math.max(1, parseInt(req.query.limit as string, 10) || 10));
    const skip = (page - 1) * limit;

    // Parse search param
    const search = (req.query.search as string) || '';

    // Parse date filter params
    const startDate = req.query.startDate as string;
    const endDate = req.query.endDate as string;

    // Build where clause
    interface WhereClause {
      title?: { contains: string; mode: 'insensitive' };
      createdAt?: { gte?: Date; lt?: Date };
      deletedAt?: null | { not: null };
    }
    const where: WhereClause = {
      deletedAt: null, // Only show active invoices (not soft-deleted)
    };

    // Add search filter
    if (search.trim()) {
      where.title = {
        contains: search.trim(),
        mode: 'insensitive',
      };
    }

    // Add date range filter
    if (startDate || endDate) {
      where.createdAt = {};
      try {
        if (startDate) {
          where.createdAt.gte = startOfDay(startDate);
        }
        if (endDate) {
          where.createdAt.lt = new Date(startOfDay(endDate).getTime() + 86_400_000);
        }
      } catch (error) {
        res.status(400).json({ error: error instanceof Error ? error.message : 'Invalid date filter' });
        return;
      }
    }

    // Get total count with filters
    const total = await prisma.invoice.count({ where });

    // Get paginated invoices with filters
    const invoices = await prisma.invoice.findMany({
      where,
      skip,
      take: limit,
      orderBy: {
        createdAt: 'desc',
      },
      include: {
        _count: {
          select: { transactions: true },
        },
      },
    });

    // Map to include count properly
    const data = invoices.map((inv) => toInvoiceListResponse(inv));

    // Return paginated response
    res.json({
      data,
      pagination: {
        page,
        limit,
        total,
        totalPages: Math.ceil(total / limit),
      },
    });
  } catch (error) {
    console.error('Error fetching invoices:', error);
    res.status(500).json({ error: 'Failed to fetch invoices' });
  }
});

// GET /api/invoice/:id - Get invoice detail with transactions
router.get('/:id', async (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    const invoiceId = parseInt(id, 10);

    if (isNaN(invoiceId)) {
      res.status(400).json({ error: 'Invalid invoice ID' });
      return;
    }

    const invoice = await prisma.invoice.findUnique({
      where: { id: invoiceId },
      include: detailInclude,
    });

    // Check if invoice exists and is not soft-deleted
    if (!invoice || invoice.deletedAt !== null) {
      res.status(404).json({ error: 'Invoice not found' });
      return;
    }

    res.json(invoiceDetail(invoice));
  } catch (error) {
    console.error('Error fetching invoice:', error);
    res.status(500).json({ error: 'Failed to fetch invoice' });
  }
});

function modeForWrite(value: unknown) {
  try {
    return toPrismaInvoiceDateMode(normalizeInvoiceDateMode(value));
  } catch {
    throw new WriteError('Mode tanggal tidak valid.');
  }
}

function columnSetting(value: unknown) {
  if (typeof value !== 'boolean') throw new WriteError('Pengaturan kolom Ket tidak valid.');
  return value;
}

function parseBatch(body: Request['body']) {
  const title = requiredText(body?.title, 'Judul');
  const dateMode = modeForWrite(body.dateMode);
  const showKeteranganColumn = columnSetting(body.showKeteranganColumn ?? true);
  const input: unknown[] = body.transactions;
  if (!Array.isArray(input) || input.length === 0) throw new WriteError('Tambahkan minimal satu transaksi.');
  const mode = normalizeInvoiceDateMode(body.dateMode);
  const transactions = input.map((item, index) => {
    try {
      return parseRow(item as Record<string, unknown>, mode, 0);
    } catch (error) {
      if (error instanceof WriteError) throw new WriteError(`Baris ${index + 1}: ${error.message}`);
      throw error;
    }
  });
  if (hasDuplicateNoResiInRequest(transactions.map(t => t.noResi))) {
    throw new WriteError('No STT ganda dalam daftar transaksi.');
  }
  const total = integer(transactions.reduce((sum, t) => sum + t.total, 0), 'Total invoice');
  return { title, dateMode, showKeteranganColumn, total, transactions };
}

router.post('/', (req, res) => write(res, async tx => {
  const { transactions, ...data } = parseBatch(req.body);
  const invoice = await tx.invoice.create({
    data: { ...data, count: transactions.length, transactions: { createMany: { data: transactions } } },
    include: detailInclude,
  });
  return invoiceDetail(invoice);
}, 201));

async function activeDetail(tx: Prisma.TransactionClient, id: number) {
  await lockInvoice(tx, id);
  return tx.invoice.findUniqueOrThrow({ where: { id }, include: detailInclude });
}

// Save metadata and all new rows together. The version also prevents replaying
// a successful append after a lost response.
router.post('/:id/append', (req, res) => write(res, async tx => {
  const id = integer(req.params.id, 'ID invoice', 1);
  const current = await activeDetail(tx, id);
  const { dateMode, showKeteranganColumn, version } = invoiceDetail(current);
  const batch = parseBatch({ dateMode, showKeteranganColumn, ...req.body });
  checkVersion(req.body.expectedVersion, version);
  if (batch.dateMode === 'enabled' && current.transactions.some(row => !row.tanggal)) {
    throw new WriteError('Lengkapi tanggal transaksi lama di detail invoice terlebih dahulu.');
  }
  const total = integer(current.transactions.reduce((sum, t) => sum + t.total, batch.total), 'Total invoice');
  const updated = await tx.invoice.update({
    where: { id },
    data: {
      title: batch.title, dateMode: batch.dateMode, showKeteranganColumn: batch.showKeteranganColumn,
      total, count: current.transactions.length + batch.transactions.length,
      transactions: { createMany: { data: batch.transactions } },
    },
    include: detailInclude,
  });
  return invoiceDetail(updated);
}));

router.put('/:id', (req, res) => write(res, async tx => {
  const id = integer(req.params.id, 'ID invoice', 1);
  const current = await activeDetail(tx, id);
  const { title, dateMode, showKeteranganColumn, printSettings, transactionDates, expectedVersion } = req.body ?? {};
  const data: Prisma.InvoiceUpdateInput = {};
  if (expectedVersion !== undefined || transactionDates !== undefined) {
    checkVersion(expectedVersion, invoiceDetail(current).version);
  }
  if (title !== undefined) data.title = requiredText(title, 'Judul');
  if (showKeteranganColumn !== undefined) data.showKeteranganColumn = columnSetting(showKeteranganColumn);
  if (printSettings !== undefined) {
    if (printSettings === null) data.printSettings = Prisma.DbNull;
    else {
      if (typeof printSettings !== 'object' || Array.isArray(printSettings) || JSON.stringify(printSettings).length > 4000) {
        throw new WriteError('Pengaturan cetak tidak valid atau terlalu besar.');
      }
      data.printSettings = printSettings;
    }
  }
  if (dateMode !== undefined) data.dateMode = modeForWrite(dateMode);
  if (transactionDates !== undefined && (data.dateMode !== 'enabled' || !Array.isArray(transactionDates))) {
    throw new WriteError('Tanggal tambahan hanya berlaku saat mengaktifkan kolom tanggal.');
  }
  if (data.dateMode === 'enabled') {
    const missing = new Set(current.transactions.filter(t => !t.tanggal).map(t => t.id));
    const updates = [];
    for (const entry of transactionDates ?? []) {
      if (!missing.delete(entry?.id)) throw new WriteError('Daftar tanggal tidak sesuai dengan invoice.');
      updates.push({ id: entry.id as number, tanggal: parseDate(entry.tanggal, 'enabled') });
    }
    if (missing.size) throw new WriteError('Lengkapi tanggal untuk semua transaksi.');
    for (const row of updates) {
      await tx.transaksi.update({ where: { id: row.id }, data: { tanggal: row.tanggal } });
    }
  }
  if (!Object.keys(data).length) throw new WriteError('Tidak ada perubahan invoice.');
  const updated = await tx.invoice.update({ where: { id }, data, include: detailInclude });
  return invoiceDetail(updated);
}));

router.delete('/:id', (req, res) => write(res, async tx => {
  const id = integer(req.params.id, 'ID invoice', 1);
  await lockInvoice(tx, id);
  await tx.invoice.update({ where: { id }, data: { deletedAt: new Date() } });
  return { message: 'Invoice dipindahkan ke Sampah.' };
}));

// GET /api/invoice/trash - Get all soft-deleted invoices
router.get('/trash/list', async (req: Request, res: Response) => {
  try {
    const invoices = await prisma.invoice.findMany({
      where: {
        deletedAt: { not: null },
      },
      orderBy: {
        deletedAt: 'desc', // Most recently deleted first
      },
      include: {
        _count: {
          select: { transactions: true },
        },
      },
    });

    const data = invoices.map((inv) => ({
      id: inv.id,
      title: inv.title,
      createdAt: inv.createdAt,
      deletedAt: inv.deletedAt,
      total: inv.total,
      count: inv._count.transactions,
    }));

    res.json({ data });
  } catch (error) {
    console.error('Error fetching trash:', error);
    res.status(500).json({ error: 'Failed to fetch trash' });
  }
});

router.post('/:id/restore', (req, res) => write(res, async tx => {
  const id = integer(req.params.id, 'ID invoice', 1);
  await lockInvoice(tx, id, true);
  await tx.invoice.update({ where: { id }, data: { deletedAt: null } });
  return { message: 'Invoice dipulihkan.' };
}));

router.delete('/:id/permanent', (req, res) => write(res, async tx => {
  const id = integer(req.params.id, 'ID invoice', 1);
  await lockInvoice(tx, id, true);
  await tx.invoice.delete({ where: { id } });
  return { message: 'Invoice dihapus permanen.' };
}));

export default router;
