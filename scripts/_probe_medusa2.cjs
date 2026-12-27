// Second probe: stock numbers, shipping phone on orders, and whether orders are searchable.
const fs = require('fs'); const os = require('os'); const path = require('path');
const BASE = 'http://127.0.0.1:9100';
const KEY = fs.readFileSync(path.join(os.homedir(), '.config/drscent/agent-api-key'), 'utf8').trim();
const AUTH = { authorization: 'Basic ' + Buffer.from(KEY).toString('base64') };
const get = async (p) => { const r = await fetch(BASE + p, { headers: AUTH }); const t = await r.text(); try { return JSON.parse(t); } catch { return { raw: t.slice(0, 200) }; } };

(async () => {
  const p = await get('/admin/products?q=oud&limit=2&fields=id,title,handle,*variants.id,*variants.sku,*variants.inventory_quantity,*variants.prices');
  for (const prod of p.products || []) {
    console.log('\nPRODUCT', prod.title, '|', prod.handle);
    for (const v of (prod.variants || []).slice(0, 3)) {
      const prices = (v.prices || []).filter((x) => ['aed', 'sar', 'kwd', 'bhd', 'omr', 'qar', 'usd'].includes(x.currency_code));
      console.log('  variant', v.sku, '| inv:', v.inventory_quantity, '| prices:', prices.map((x) => `${x.currency_code} ${x.amount}`).join(', '));
    }
  }

  const o = await get('/admin/orders?limit=2&fields=id,display_id,status,total,currency_code,created_at,email,*shipping_address.phone,*shipping_address.first_name,*customer.phone,*items.title,*items.quantity');
  for (const ord of o.orders || []) {
    console.log('\nORDER', ord.display_id, ord.status, ord.total, ord.currency_code);
    console.log('  ship phone:', ord.shipping_address && ord.shipping_address.phone, '| ship name:', ord.shipping_address && ord.shipping_address.first_name);
    console.log('  items:', (ord.items || []).map((i) => `${i.title} x${i.quantity}`).join(' / ').slice(0, 160));
  }

  const q = await get('/admin/orders?q=971525735310&limit=5');
  console.log('\norders ?q=+971525735310 ->', q.count, 'results');
})();
