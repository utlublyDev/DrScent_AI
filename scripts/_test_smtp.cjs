// Proves the Gmail SMTP credentials work by sending one real message to the owner's inbox.
// Credentials are read from .env; nothing is printed.
const fs = require('fs');
const path = require('path');
const ROOT = path.join(process.env.HOME, 'DrScent_AI');

function env() {
  const out = {};
  for (const line of fs.readFileSync(path.join(ROOT, '.env'), 'utf8').split('\n')) {
    const t = line.trim();
    if (!t || t.startsWith('#') || !t.includes('=')) continue;
    const i = t.indexOf('=');
    out[t.slice(0, i).trim()] = t.slice(i + 1).split(' #')[0].trim();
  }
  return out;
}

(async () => {
  const e = env();
  const nodemailer = require(path.join(ROOT, 'node_modules/nodemailer'));
  const transport = nodemailer.createTransport({
    host: e.SMTP_HOST,
    port: Number(e.SMTP_PORT),
    secure: e.SMTP_SECURE === 'true' || Number(e.SMTP_PORT) === 465,
    auth: { user: e.SMTP_USER, pass: e.SMTP_PASS },
    connectionTimeout: 15000,
  });

  console.log('verifying transport to', e.SMTP_HOST + ':' + e.SMTP_PORT, 'as', e.SMTP_USER);
  await transport.verify();
  console.log('SMTP auth OK');

  const info = await transport.sendMail({
    from: e.MAIL_FROM,
    to: e.SMTP_USER,
    subject: 'Dr. Scent — SMTP transport test',
    text: 'If you can read this, OTP delivery from the Dr. Scent agent now reaches a real inbox.',
  });
  console.log('sent:', info.messageId, '| accepted:', JSON.stringify(info.accepted), '| rejected:', JSON.stringify(info.rejected));
})().catch((err) => {
  console.error('SMTP FAILED:', err && err.message ? err.message : err);
  process.exit(1);
});
