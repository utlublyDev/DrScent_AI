/**
 * Verifies the SMTP credentials in .env without sending anything (transport.verify()).
 * Reads .env directly so no secret is ever passed on a command line.
 */
import fs from "node:fs";
import path from "node:path";
import nodemailer from "nodemailer";

const envPath = path.join(process.cwd(), ".env");
const env = Object.fromEntries(
  fs
    .readFileSync(envPath, "utf8")
    .split("\n")
    .filter((l) => l.includes("=") && !l.trimStart().startsWith("#"))
    .map((l) => {
      const i = l.indexOf("=");
      return [l.slice(0, i).trim(), l.slice(i + 1).trim().replace(/^"|"$/g, "")];
    }),
);

const host = env.SMTP_HOST;
const port = Number(env.SMTP_PORT ?? 587);
const secure = String(env.SMTP_SECURE).toLowerCase() === "true";
console.log(`host=${host} port=${port} secure=${secure} user=${env.SMTP_USER ? env.SMTP_USER.replace(/(.{2}).*@/, "$1***@") : "(none)"} from=${env.MAIL_FROM ? "set" : "(none)"}`);

if (!host || !env.SMTP_USER || !env.SMTP_PASS) {
  console.log("SMTP not fully configured - mail sending would fail");
  process.exit(2);
}

const transport = nodemailer.createTransport({
  host,
  port,
  secure,
  auth: { user: env.SMTP_USER, pass: env.SMTP_PASS },
});

try {
  await transport.verify();
  console.log("SMTP AUTH OK - credentials accepted, connection healthy");
} catch (err) {
  console.log(`SMTP AUTH FAILED - ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
} finally {
  transport.close();
}
