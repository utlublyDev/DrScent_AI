// Finds which stored credential authenticates, then mints a scoped secret API key for
// the AI platform. Passwords are read from files - never passed on a command line.
const fs = require('fs');
const os = require('os');
const path = require('path');

const BASE = 'http://127.0.0.1:9100';
const files = ['admin.pw', 'admin-pw'].map((f) => path.join(os.homedir(), '.config/drscent', f));
const emails = ['admin@test.com', 'hossammasoud1993@gmail.com'];

async function j(method, p, body, token) {
  const r = await fetch(BASE + p, {
    method,
    headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await r.text();
  let data = null;
  try { data = JSON.parse(text); } catch { data = text.slice(0, 200); }
  return { status: r.status, data };
}

(async () => {
  let token = null, who = null;
  for (const f of files) {
    if (!fs.existsSync(f)) continue;
    const password = fs.readFileSync(f, 'utf8').trim();
    for (const email of emails) {
      const { status, data } = await j('POST', '/auth/user/emailpass', { email, password });
      if (data && data.token) { token = data.token; who = `${email} / ${path.basename(f)}`; break; }
      console.log(`  ${path.basename(f)} + ${email} -> ${status} ${JSON.stringify(data).slice(0, 80)}`);
    }
    if (token) break;
  }
  if (!token) { console.log('NO WORKING CREDENTIAL'); process.exit(1); }
  console.log('AUTH OK with', who);

  const keys = await j('GET', '/admin/api-keys?limit=100', null, token);
  const existing = (keys.data.api_keys || []).find((k) => k.title === 'drscent-ai-agent' && k.type === 'secret');
  if (existing) {
    console.log('secret key already exists:', existing.id, existing.token ? '(token visible)' : '(token hidden - need a new one)');
  }

  const created = await j('POST', '/admin/api-keys', { title: 'drscent-ai-agent', type: 'secret' }, token);
  console.log('create status:', created.status);
  const k = created.data.api_key || {};
  console.log('id:', k.id, '| type:', k.type, '| token present:', Boolean(k.token));
  if (k.token) fs.writeFileSync(path.join(os.homedir(), '.config/drscent/agent-api-key'), k.token, { mode: 0o600 });
  if (k.id) fs.writeFileSync(path.join(os.homedir(), '.config/drscent/agent-api-key.id'), k.id, { mode: 0o600 });

  if (k.token) {
    // verify the key works the way the platform will use it
    const basic = Buffer.from(k.token).toString('base64');
    const r = await fetch(BASE + '/admin/products?limit=1', { headers: { authorization: `Basic ${basic}` } });
    console.log('secret-key auth on /admin/products ->', r.status);
  }
})();
