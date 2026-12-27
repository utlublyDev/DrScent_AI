const fs = require('fs'); const os = require('os'); const path = require('path');
const BASE = 'http://127.0.0.1:9100';
const KEY = fs.readFileSync(path.join(os.homedir(), '.config/drscent/agent-api-key'), 'utf8').trim();
const AUTH = { authorization: 'Basic ' + Buffer.from(KEY).toString('base64') };
const get = async (p) => { const r = await fetch(BASE + p, { headers: AUTH }); const t = await r.text(); try { return { s: r.status, d: JSON.parse(t) }; } catch { return { s: r.status, d: t.slice(0, 160) }; } };

(async () => {
  const a = await get('/admin/orders?email=demo@dr-scent.test&limit=5&fields=id,display_id,status,email');
  console.log('?email=demo@dr-scent.test ->', a.s, 'count:', a.d.count);

  const b = await get('/admin/orders?q=demo@dr-scent.test&limit=5&fields=id,display_id,status,email');
  console.log('?q=demo@dr-scent.test ->', b.s, 'count:', b.d.count);

  const c = await get('/admin/customers?q=demo@dr-scent.test&limit=3&fields=id,email');
  console.log('customers ?q= ->', c.s, 'count:', c.d.count, (c.d.customers || []).map((x) => x.email));
})();
