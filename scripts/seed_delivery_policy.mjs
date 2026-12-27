#!/usr/bin/env node
/**
 * Seeds the delivery policy every surface reads (Phase 15), into Medusa region metadata:
 *
 *   metadata.delivery = {
 *     free_over: 250,          // goods value from which delivery is free (market currency)
 *     eta_min_days: 3,         // delivery window, business days
 *     eta_max_days: 5,
 *     cod: true,               // cash on delivery offered in this market
 *     cod_fee: 0               // extra fee charged on COD, 0 = none
 *   }
 *
 * One source of truth: the storefront free-shipping bar, the checkout and the agent's
 * delivery/payment answers all read these fields (via /store/regions and /admin/regions).
 * The fee itself is NOT stored here - it is the price of the paid Medusa shipping option.
 *
 * Idempotent: existing metadata keys are preserved, only `delivery` is written.
 *   node scripts/seed_delivery_policy.mjs [--dry-run]
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const DRY = process.argv.includes("--dry-run");
const env = {};
for (const line of fs.readFileSync(path.join(os.homedir(), "DrScent_AI", ".env"), "utf8").split("\n")) {
  const s = line.trim();
  if (!s || s.startsWith("#") || !s.includes("=")) continue;
  const i = s.indexOf("=");
  env[s.slice(0, i).trim()] = s.slice(i + 1).trim().replace(/^["']|["']$/g, "");
}
const BASE = (env.MEDUSA_BASE_URL ?? "http://127.0.0.1:9100").replace(/\/+$/, "");
const AUTH = "Basic " + Buffer.from(env.MEDUSA_SECRET_KEY ?? "").toString("base64");
if (!env.MEDUSA_SECRET_KEY) {
  console.error("MEDUSA_SECRET_KEY missing from ~/DrScent_AI/.env");
  process.exit(1);
}

/** The announcement bar's thresholds, per market currency (AED/SAR/QAR 250, KWD 20, BHD/OMR 25). */
const DELIVERY = {
  aed: { free_over: 250, eta_min_days: 3, eta_max_days: 5, cod: true, cod_fee: 0 },
  sar: { free_over: 250, eta_min_days: 3, eta_max_days: 5, cod: true, cod_fee: 0 },
  qar: { free_over: 250, eta_min_days: 3, eta_max_days: 5, cod: true, cod_fee: 0 },
  kwd: { free_over: 20, eta_min_days: 3, eta_max_days: 5, cod: true, cod_fee: 0 },
  bhd: { free_over: 25, eta_min_days: 3, eta_max_days: 5, cod: true, cod_fee: 0 },
  omr: { free_over: 25, eta_min_days: 3, eta_max_days: 5, cod: true, cod_fee: 0 },
};

const api = async (method, route, body) => {
  const res = await fetch(BASE + route, {
    method,
    headers: { authorization: AUTH, "content-type": "application/json" },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`${method} ${route} -> ${res.status} ${text.slice(0, 200)}`);
  return text ? JSON.parse(text) : null;
};

const { regions } = await api("GET", "/admin/regions?limit=20&fields=id,name,currency_code,metadata");
for (const region of regions) {
  const code = (region.currency_code ?? "").toLowerCase();
  const delivery = DELIVERY[code];
  if (!delivery) {
    console.log(`skip  ${region.name} (${code}): no policy defined`);
    continue;
  }
  const metadata = { ...(region.metadata ?? {}), delivery };
  if (DRY) {
    console.log(`dry   ${region.name} (${code}): ${JSON.stringify(delivery)}`);
    continue;
  }
  await api("POST", `/admin/regions/${region.id}`, { metadata });
  console.log(`set   ${region.name} (${code}): free_over=${delivery.free_over} eta=${delivery.eta_min_days}-${delivery.eta_max_days} cod=${delivery.cod}`);
}
