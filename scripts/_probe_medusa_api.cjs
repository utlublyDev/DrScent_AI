// Read-only probe of the Medusa Admin API: what do products (price/stock) and orders
// actually look like? Nothing is written.
const fs = require('fs');
const os = require('os');
const path = require('path');

const BASE = 'http://127.0.0.1:9100';
const KEY = fs.readFileSync(path.join(os.homedir(), '.config/drscent/agent-api-key'), 'utf8').trim();
const AUTH = { authorization: 'Basic ' + Buffer.from(KEY).toString('base64') };

async function get(p) {
  const r = await fetch(BASE + p, { headers: AUTH });
  const t = await r.text();
  try { return { status: r.status, data: JSON.parse(t) }; } catch { return { status: r.status, data: t.slice(0, 200) }; }
}

(async () => {
  const p1 = await get('/admin/products?limit=2&fields=id,title,handle,status,*variants.id,*variants.title,*variants.sku,*variants.inventory_quantity,*variants.prices');
  console.log('products status:', p1.status, '| count:', p1.data.count);
  const prod = p1.data.products?.[0];
  if (prod) console.log(JSON.stringify({ title: prod.title, handle: prod.handle, variants: (prod.variants || []).slice(0, 2) }, null, 1).slice(0, 900));

  const q = await get('/admin/products?q=oud&limit=3&fields=id,title,handle');
  console.log('\nsearch ?q=oud ->', q.status, 'count:', q.data.count, '| titles:', (q.data.products || []).map((p) => p.title));

  const o = await get('/admin/orders?limit=3&fields=id,display_id,status,payment_status,fulfillment_status,total,currency_code,created_at,email,*customer.email,*customer.phone');
  console.log('\norders status:', o.status, '| count:', o.data.count);
  for (const ord of (o.data.orders || []).slice(0, 3)) {
    console.log('  ', JSON.stringify({
      display_id: ord.display_id, status: ord.status, payment: ord.payment_status, fulfillment: ord.fulfillment_status,
      total: ord.total, currency: ord.currency_code, email: ord.email, phone: ord.customer?.phone,
    }));
  }

  const c = await get('/admin/customers?limit=3&fields=id,email,phone,first_name,last_name');
  console.log('\ncustomers:', c.status, 'count:', c.data.count);
  for (const cu of (c.data.customers || []).slice(0, 3)) console.log('  ', JSON.stringify(cu));
})();
