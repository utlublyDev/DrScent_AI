// Third probe: how do we read stock for a variant in Medusa v2?
const fs = require('fs'); const os = require('os'); const path = require('path');
const BASE = 'http://127.0.0.1:9100';
const KEY = fs.readFileSync(path.join(os.homedir(), '.config/drscent/agent-api-key'), 'utf8').trim();
const AUTH = { authorization: 'Basic ' + Buffer.from(KEY).toString('base64') };
const get = async (p) => { const r = await fetch(BASE + p, { headers: AUTH }); const t = await r.text(); try { return { s: r.status, d: JSON.parse(t) }; } catch { return { s: r.status, d: t.slice(0, 200) }; } };

(async () => {
  const a = await get('/admin/inventory-items?sku=DS-OUDY-MINI-FABRIC-SPRAY-1');
  console.log('inventory-items?sku ->', a.s, 'count:', a.d.count);
  const item = (a.d.inventory_items || [])[0];
  if (item) console.log(JSON.stringify({ id: item.id, sku: item.sku, stocked: item.stocked_quantity, reserved: item.reserved_quantity, location_levels: (item.location_levels || []).map((l) => ({ loc: l.location_id, available: l.available_quantity, stocked: l.stocked_quantity })) }, null, 1));

  const b = await get('/admin/products?q=oud&limit=1&fields=id,*variants.id,*variants.sku,*variants.manage_inventory,*variants.allow_backorder,*variants.inventory_items.*,*variants.inventory_items.inventory.location_levels.*');
  const v = (b.d.products || [])[0]?.variants?.[0];
  console.log('\nvariant fields ->', JSON.stringify(v, null, 1).slice(0, 800));
})();
