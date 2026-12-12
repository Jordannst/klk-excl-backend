import assert from 'node:assert/strict';
import type { PrismaClient } from '../generated/prisma/client';
import type { invoiceDetail } from '../lib/invoice-writes';

type Detail = ReturnType<typeof invoiceDetail>;

// Runs only from the guarded local PostgreSQL integration suite. Its finally
// block removes the fixture IDs recorded here, even on a failed assertion.
export async function checkInvoiceWrites(prisma: PrismaClient, api: string, ids: number[]) {
  const request = (path: string, method = 'GET', body?: unknown) => fetch(api + path, {
    method, headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
  });
  const row = (noResi: string, tarif = 5000) => ({
    noResi, tanggal: '2026-09-08', pengirim: 'Test', penerima: 'Test', coly: 1,
    berat: 5, min: 0, tarif, total: tarif * 5,
  });
  const prefix = 'check-' + Date.now();
  async function create(...transactions: ReturnType<typeof row>[]) {
    const res = await request('/invoice', 'POST', { title: prefix, transactions });
    assert.equal(res.status, 201);
    const invoice = await res.json() as Detail;
    ids.push(invoice.id);
    return invoice;
  }
  async function get(id: number) {
    const res = await request('/invoice/' + id);
    assert.equal(res.status, 200);
    return await res.json() as Detail;
  }
  const edit = (t: Detail['transactions'][number], fields: object) =>
    request('/transaksi/' + t.id, 'PUT', { expectedVersion: t.version, ...fields });
  const remove = (t: Detail['transactions'][number], last: boolean) =>
    request(`/transaksi/${t.id}?expectedVersion=${t.version}&confirmLast=${last}`, 'DELETE');

  const first = await create(row('A'), row('B'));
  const route = '/invoice/' + first.id;
  const a = first.transactions[0];
  assert.equal((await edit(a, { berat: 8 })).status, 200);
  assert.equal((await edit(a, { penerima: 'Stale' })).status, 409);
  const edited = await get(first.id);
  assert.equal(edited.transactions[0].total, 40000);
  assert.equal(edited.total, 65000);
  assert.equal((await edit(edited.transactions[0], { min: 10, total: 99 })).status, 400);
  assert.equal((await edit(edited.transactions[0], { min: 10 })).status, 200);
  assert.equal((await get(first.id)).total, 75000);

  const before = await get(first.id);
  const batch = { title: 'Appended', expectedVersion: before.version, transactions: [row('C'), row('D')] };
  const append = (data: object) => request(route + '/append', 'POST', data);
  assert.equal((await append({ ...batch, transactions: [row('C'), { ...row('D'), berat: 1.5 }] })).status, 400);
  assert.equal((await append({ ...batch, transactions: [row('C'), row('C')] })).status, 400);
  assert.deepEqual(await get(first.id), before);
  const replay = await Promise.all([append(batch), append(batch)]);
  assert.deepEqual(replay.map(r => r.status).sort(), [200, 409]);
  const after = await get(first.id);
  assert.equal(after.count, 4);
  assert.equal(after.total, 125000);
  assert.equal(after.title, 'Appended');

  assert.equal((await request(route, 'PUT', { dateMode: 'hidden-column' })).status, 200);
  assert.equal((await edit(after.transactions[0], { tanggal: '2026-10-09' })).status, 409);
  assert.equal((await edit(after.transactions[0], { penerima: 'Updated', tanggal: null })).status, 200);
  const hidden = await get(first.id);
  assert.equal(hidden.transactions[0].tanggal, a.tanggal);
  const blank = await request('/transaksi', 'POST', { ...row('E'), invoiceId: first.id, tanggal: null });
  assert.equal(blank.status, 201);
  const incomplete = await get(first.id);
  const missing = incomplete.transactions.find(t => !t.tanggal)!;
  const enable = (id: number) => request(route, 'PUT', {
    dateMode: 'enabled', expectedVersion: incomplete.version, transactionDates: [{ id, tanggal: '2026-09-09' }],
  });
  assert.equal((await enable(a.id)).status, 400);
  assert.equal((await enable(missing.id)).status, 200);
  assert.equal((await get(first.id)).dateMode, 'enabled');

  const settings = { dateMode: 'hidden-column', showKeteranganColumn: false };
  assert.equal((await request(route, 'PUT', settings)).status, 200);
  const configured = await get(first.id);
  assert.equal((await append({
    title: configured.title, expectedVersion: configured.version, transactions: [{ ...row('F'), tanggal: null }],
  })).status, 200);
  const appended = await get(first.id);
  assert.equal(appended.dateMode, settings.dateMode);
  assert.equal(appended.showKeteranganColumn, settings.showKeteranganColumn);
  const addedRow = appended.transactions[configured.count];
  assert.equal(addedRow.noResi, 'F');
  assert.equal(addedRow.tanggal, null);

  const large = await create(row('X', 200000000), row('Y', 200000000));
  assert.equal((await edit(large.transactions[0], { tarif: 240000000 })).status, 400);
  assert.deepEqual(await get(large.id), large, 'an overflowing aggregate must roll the row back');

  const stale = await create(row('A'), row('B'));
  const [one, two] = stale.transactions;
  assert.equal((await remove(one, false)).status, 200);
  assert.equal((await remove(two, false)).status, 409);
  const stalePath = '/invoice/' + stale.id;
  assert.equal((await request(stalePath, 'DELETE')).status, 200);
  assert.equal((await remove(two, true)).status, 409);
  assert.equal((await edit(two, { tarif: 999 })).status, 409);
  assert.equal((await request(stalePath + '/restore', 'POST')).status, 200);
  const deletion = await remove(two, true);
  assert.equal(deletion.status, 200);
  assert.equal((await deletion.json() as { invoiceDeleted: boolean }).invoiceDeleted, true);
  assert.equal((await request(stalePath)).status, 404);

  const race = await create(row('A'), row('B'));
  const add = (invoiceId: number) => request('/transaksi', 'POST', { ...row('C'), invoiceId });
  const writes = await Promise.all([edit(race.transactions[0], { berat: 8 }), add(race.id)]);
  assert.deepEqual(writes.map(r => r.status), [200, 201]);
  assert.equal((await get(race.id)).total, 90000);
  const last = await create(row('A'));
  const [added, removed] = await Promise.all([add(last.id), remove(last.transactions[0], true)]);
  assert.equal(removed.status, 200);
  if (added.status === 201) {
    const remaining = await get(last.id);
    assert.deepEqual(remaining.transactions.map(t => t.noResi), ['C']);
    assert.equal(remaining.total, 25000);
  } else {
    assert.equal(added.status, 404);
    assert.equal((await request('/invoice/' + last.id)).status, 404);
  }

  const title = prefix + '-day';
  for (const time of ['2026-12-11T15:59:59.999Z', '2026-12-11T16:00:00Z', '2026-12-11T22:30:00Z',
    '2026-12-12T15:59:59.999Z', '2026-12-12T16:00:00Z']) {
    const item = await prisma.invoice.create({ data: { title, createdAt: new Date(time) } });
    ids.push(item.id);
  }
  const list = await request(`/invoice?search=${title}&startDate=2026-12-12&endDate=2026-12-12`);
  assert.equal((await list.json() as { pagination: { total: number } }).pagination.total, 3);
  console.log('Invoice writes, rollback, conflicts, trash, dates and WITA checks passed');
}
