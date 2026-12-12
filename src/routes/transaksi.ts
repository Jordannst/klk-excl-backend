import { Router } from 'express';
import { fromPrismaInvoiceDateMode } from '../lib/invoice-date-mode';
import { prisma } from '../lib/prisma';
import {
  integer, lockInvoice, lockRow, parseRow, refreshTotals, withVersion, write, WriteError,
} from '../lib/invoice-writes';

const router = Router();

// GET /api/transaksi - Fetch latest 50 records (descending ID)
router.get('/', async (_req, res) => {
  try {
    const transaksi = await prisma.transaksi.findMany({
      take: 50,
      orderBy: {
        id: 'desc',
      },
    });
    res.json(transaksi.map(withVersion));
  } catch (error) {
    console.error('Error fetching transaksi:', error);
    res.status(500).json({ error: 'Failed to fetch transaksi data' });
  }
});

// GET /api/transaksi/search?q= - Find transactions by No STT fragment.
// Registered before /:id so "search" is not parsed as an id.
router.get('/search', async (req, res) => {
  try {
    const q = typeof req.query.q === 'string' ? req.query.q.trim() : '';
    if (q.length < 3) {
      res.status(400).json({ error: 'Kata kunci minimal 3 karakter' });
      return;
    }

    const results = await prisma.transaksi.findMany({
      where: {
        noResi: { contains: q, mode: 'insensitive' },
        invoiceId: { not: null },
      },
      orderBy: { id: 'desc' },
      take: 20,
      select: {
        id: true,
        noResi: true,
        tanggal: true,
        pengirim: true,
        penerima: true,
        invoice: { select: { id: true, title: true, deletedAt: true } },
      },
    });

    res.json({ results });
  } catch (error) {
    console.error('Error searching transaksi:', error);
    res.status(500).json({ error: 'Failed to search transaksi' });
  }
});

// GET /api/transaksi/:id - Get single transaction
router.get('/:id', async (req, res) => {
  try {
    const { id } = req.params;
    const transaksiId = parseInt(id, 10);

    if (isNaN(transaksiId)) {
      res.status(400).json({ error: 'Invalid transaction ID' });
      return;
    }

    const transaksi = await prisma.transaksi.findUnique({
      where: { id: transaksiId },
    });

    if (!transaksi) {
      res.status(404).json({ error: 'Transaction not found' });
      return;
    }

    res.json(withVersion(transaksi));
  } catch (error) {
    console.error('Error fetching transaksi:', error);
    res.status(500).json({ error: 'Failed to fetch transaksi' });
  }
});

// Single-row creation is still used by API clients. The UI appends in batches.
router.post('/', (req, res) => write(res, async tx => {
  const value = req.body?.invoiceId;
  const invoiceId = value == null || value === '' ? null : integer(value, 'ID invoice', 1);
  let mode = fromPrismaInvoiceDateMode('enabled');
  if (invoiceId !== null) {
    await lockInvoice(tx, invoiceId);
    const invoice = await tx.invoice.findUniqueOrThrow({ where: { id: invoiceId } });
    mode = fromPrismaInvoiceDateMode(invoice.dateMode);
  }
  const data = parseRow(req.body, mode, 10);
  const row = await tx.transaksi.create({ data: { ...data, invoiceId } });
  if (invoiceId !== null) await refreshTotals(tx, invoiceId);
  return withVersion(row);
}, 201));

router.put('/:id', (req, res) => write(res, async tx => {
  const id = integer(req.params.id, 'ID transaksi', 1);
  const { invoice, ...old } = await lockRow(tx, id, req.body?.expectedVersion);
  const mode = invoice ? fromPrismaInvoiceDateMode(invoice.dateMode) : 'enabled';
  const data = parseRow(req.body, mode, 10, old);
  const row = await tx.transaksi.update({ where: { id }, data });
  if (old.invoiceId !== null && old.total !== row.total) await refreshTotals(tx, old.invoiceId);
  return withVersion(row);
}));

router.delete('/:id', (req, res) => write(res, async tx => {
  const id = integer(req.params.id, 'ID transaksi', 1);
  const { invoiceId } = await lockRow(tx, id, req.query.expectedVersion);
  const invoiceDeleted = invoiceId !== null && await tx.transaksi.count({ where: { invoiceId } }) === 1;
  if (invoiceId !== null && invoiceDeleted) {
    if (req.query.confirmLast !== 'true') {
      throw new WriteError('Ini transaksi terakhir. Muat ulang dan konfirmasi penghapusan invoice.', 409);
    }
    await tx.invoice.delete({ where: { id: invoiceId } });
  } else {
    await tx.transaksi.delete({ where: { id } });
    if (invoiceId !== null) await refreshTotals(tx, invoiceId);
  }
  return { message: 'Transaksi dihapus.', invoiceId, invoiceDeleted };
}));

export default router;
