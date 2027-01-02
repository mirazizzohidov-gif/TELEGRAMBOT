// Sanash testlari uchun soxta BITO: mahsulotlar, qoldiq, chiqim va kirim hujjatlari.
const SHOP = '6a33f0e2e83e793020f386ed';
export const pid = (n) => n.toString(16).padStart(24, '0');
export function fakeBito(products) {
  const b = { products, writeOffs: [], purchases: [], reasons: [{ _id: 'r1', name: 'Ishxona', type: 'write_off', is_active: true }], calls: [], fail: null, n: 100 };
  const stock = (id, d) => {
    const p = b.products.find((x) => x.id === id);
    p.qty += d;
    p.at = Date.now();
  };
  b.sell = (id, n) => stock(id, -n);
  const toProduct = (p) => ({ _id: p.id, sku: p.sku, name: p.name, image: p.img || '', barcodes: p.bars || [], created_at: new Date(p.created || 1).toISOString(), category: { _id: 'c', name: 'Test' }, _warehouses: { [SHOP]: { amount: p.qty } } });
  const page = (list, q) => ({ total: list.length, data: list.slice((q.page - 1) * q.limit, q.page * q.limit) });
  b.handle = (method, path, q) => {
    b.calls.push([method, path, q]);
    const f = b.fail?.(method, path, q);
    if (f) return f;
    const ok = (data) => ({ status: 200, json: { code: 0, data } });
    if (path === '/product/get-paging') return ok(page((q.sort === '-created_at' ? [...b.products].sort((x, y) => (y.created || 1) - (x.created || 1)) : b.products).map(toProduct), q));
    if (path === '/price/items/get-paging') return ok(page(b.products.filter((p) => !q.product_id || p.id === q.product_id).map((p) => ({ product_id: p.id, amount: q.price_id === '6a33e92de83e793020ecb9d8' ? p.cost || 0 : p.price })), q));
    if (path === '/product-warehouse/get-paging') return ok(page(b.products.filter((p) => (!q.product_ids || q.product_ids.includes(p.id)) && (!q.updated_at || (p.at || 1) >= Date.parse(q.updated_at))).map((p) => ({ product_id: p.id, warehouse_id: SHOP, amount: p.qty, updated_at: new Date(p.at || 1).toISOString() })), q));
    if (path === '/reason/get-paging') return ok(page(b.reasons, q));
    if (path === '/reason/create') { const r = { _id: `r${b.reasons.length + 1}`, ...q }; b.reasons.push(r); return ok(r); }
    if (path === '/write-off/create') {
      if (q.products.some((x) => b.products.find((p) => p.id === x.product_id).qty < x.amount)) return { status: 400, json: { code: 26, message: 'Qoldiq yetarli emas' } };
      const d = { _id: `w${++b.n}`, number: String(b.n), state: 'done', created_at: new Date().toISOString(), ...q };
      b.writeOffs.unshift(d);
      for (const x of q.products) stock(x.product_id, -x.amount);
      return b.lost ? { status: 502, json: {} } : ok(d);
    }
    if (path === '/purchase/create') {
      const d = { _id: `p${++b.n}`, number: String(b.n), created_at: new Date().toISOString(), ...q };
      b.purchases.unshift(d);
      for (const x of q.orders[0].products) stock(x.product_id, x.amount);
      return ok(d);
    }
    if (path === '/write-off/get-paging') return ok(page(b.writeOffs, q));
    if (path === '/purchase/get-paging') return ok(page(b.purchases, q));
    let m = /^\/write-off\/set-status\/(\w+)$/.exec(path);
    if (m) { const d = b.writeOffs.find((x) => x._id === m[1]); if (d.state === 'canceled') return { status: 400, json: { code: 5, message: 'canceled' } }; d.state = 'canceled'; for (const x of d.products) stock(x.product_id, x.amount); return ok('ok'); }
    if (path === '/purchase/set-state') { const d = b.purchases.find((x) => x._id === q._id); d.state = 'canceled'; for (const x of d.orders[0].products) stock(x.product_id, -x.amount); return ok('ok'); }
    m = /^\/(write-off|purchase)\/get-by-id\/(\w+)$/.exec(path);
    if (m) return ok((m[1] === 'purchase' ? b.purchases : b.writeOffs).find((x) => x._id === m[2]));
    return { status: 404, json: { code: 404, message: 'not found' } };
  };
  b.fetch = async (url, init = {}) => {
    const u = String(url);
    if (!u.startsWith(process.env.BITO_API_URL)) throw new Error(`kutilmagan so'rov: ${u}`);
    const r = b.handle(init.method || 'GET', u.slice(process.env.BITO_API_URL.length), init.body ? JSON.parse(init.body) : {});
    if (r instanceof Error) throw r;
    return new Response(JSON.stringify(r.json), { status: r.status });
  };
  return b;
}
