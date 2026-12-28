#!/usr/bin/env node
/**
 * Seeds the APPROVED delivery policy (Phase 16) into Medusa region metadata.
 *
 *   metadata.delivery = {
 *     free_over: 100,                  // goods value from which delivery is free (market currency)
 *     eta_min_days: 2,                 // generic window, business days (48–72h)
 *     eta_max_days: 3,
 *     in_city: ["Dubai", "Abu Dhabi", "Sharjah", "Ajman"],
 *     in_city_eta_hours: 48,           // in-city promise (owner-approved; site banner says 48h,
 *                                      // the delivery-policy page still says 24h - see conflict journal)
 *     remote_eta_min_hours: 48,
 *     remote_eta_max_hours: 72,
 *     cod: true,
 *     cod_fee: 0
 *   }
 *   metadata.policy = { warranty_months: 12, source: "owner-approved 2026-12-28" }
 *
 * Source priority says Medusa live data > approved policy config > catalog PDF > website copy.
 * The fee itself is NOT stored here - it is the price of the paid Medusa shipping option.
 *
 * Owner values exist for the UAE only. Every other market has NO approved values: any
 * previously seeded `delivery` / `policy` block is cleared so the agent never quotes an
 * invented threshold or ETA, and the script reports those markets as missing.
 *
 * Idempotent: only `delivery` / `policy` are written (other metadata preserved).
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
  env[s.slice(0, i).trim()] = s.slice(i + 1).trim().replace(/^["']|["']$/g, "").split("  #")[0].trim();
}
const BASE = (env.MEDUSA_BASE_URL ?? "http://127.0.0.1:9100").replace(/\/+$/, "");
const AUTH = "Basic " + Buffer.from(env.MEDUSA_SECRET_KEY ?? "").toString("base64");
if (!env.MEDUSA_SECRET_KEY) {
  console.error("MEDUSA_SECRET_KEY missing from ~/DrScent_AI/.env");
  process.exit(1);
}

/** Owner-approved policy (Hossam, 2026-12-28). UAE only — see the missing-market report below. */
const DELIVERY = {
  aed: {
    free_over: 100,
    eta_min_days: 2,
    eta_max_days: 3,
    in_city: ["Dubai", "Abu Dhabi", "Sharjah", "Ajman"],
    in_city_eta_hours: 48,
    remote_eta_min_hours: 48,
    remote_eta_max_hours: 72,
    cod: true,
    cod_fee: 0,
  },
};
const POLICY = {
  aed: { warranty_months: 12, source: "owner-approved 2026-12-28" },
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
const missing = [];
for (const region of regions) {
  const code = (region.currency_code ?? "").toLowerCase();
  const delivery = DELIVERY[code];
  const policy = POLICY[code];
  const metadata = { ...(region.metadata ?? {}) };
  if (!delivery && !policy) {
    // No approved values: drop anything seeded earlier rather than keep quoting invented numbers.
    if ("delivery" in metadata || "policy" in metadata) {
      // Medusa v2 merges region metadata on update: a deleted key stays in the DB, so the
      // seeded block is overwritten with null (policy() treats null exactly like absent).
      metadata.delivery = null;
      metadata.policy = null;
      if (DRY) {
        console.log(`clear ${region.name} (${code}): no approved policy — would remove seeded delivery/policy`);
      } else {
        await api("POST", `/admin/regions/${region.id}`, { metadata });
        console.log(`clear ${region.name} (${code}): no approved policy — seeded values removed`);
      }
    } else {
      console.log(`miss  ${region.name} (${code}): no approved policy (nothing seeded)`);
    }
    missing.push({ region: region.name, currency: code, reason: "no owner-approved delivery/warranty values — site/owner confirmation required" });
    continue;
  }
  if (delivery) metadata.delivery = delivery;
  if (policy) metadata.policy = policy;
  if (DRY) {
    console.log(`dry   ${region.name} (${code}): ${JSON.stringify({ delivery, policy })}`);
    continue;
  }
  await api("POST", `/admin/regions/${region.id}`, { metadata });
  console.log(
    `set   ${region.name} (${code}): free_over=${delivery.free_over} eta=${delivery.eta_min_days}-${delivery.eta_max_days}d ` +
      `in_city=${delivery.in_city_eta_hours}h remote=${delivery.remote_eta_min_hours}-${delivery.remote_eta_max_hours}h ` +
      `warranty=${policy.warranty_months}mo cod=${delivery.cod}`,
  );
}
console.log("missing-policy markets:", JSON.stringify(missing));
