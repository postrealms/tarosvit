// Guest tries: a visitor without an account gets a few free tries a day, so they can see what the app does before signing in.
//   GUEST_LIMIT     optional — tries per device per day (0 switches guest mode off)
//   GUEST_IP_LIMIT  optional — tries per network address per day, a brake on anyone clearing their storage to get more
// Counters live in the guest_usage table (supabase/guest.sql). Until that SQL has been run, a per-instance memory counter
// stands in for it: weaker, but it still caps spending.
// Only hashes are stored, never the raw device id or network address.

import { createHash } from "node:crypto";
import { SB_URL, SB_KEY, adminHeaders, rpc, kyivDay } from "./_sb.js";

export function guestLimits(defaultLimit) {
  const n = parseInt(process.env.GUEST_LIMIT, 10);
  const ip = parseInt(process.env.GUEST_IP_LIMIT, 10);
  return { limit: Number.isFinite(n) && n >= 0 ? n : defaultLimit, ipLimit: Number.isFinite(ip) && ip > 0 ? ip : 20 };
}

const hash = (kind, value) =>
  createHash("sha256").update(`${kind}:${value}:${process.env.GUEST_SALT || SB_KEY}`).digest("hex").slice(0, 40);

// Returns {device, ip} hashed keys, or null when the request carries no usable device id.
export function guestKeys(req) {
  const id = String(req.headers["x-guest-id"] || "");
  if (!/^[A-Za-z0-9-]{12,64}$/.test(id)) return null;
  const ip = (req.headers["x-forwarded-for"] || "").split(",")[0].trim() || "unknown";
  return { device: "d:" + hash("d", id), ip: "i:" + hash("i", ip) };
}

// Memory fallback (per serverless instance, reset when the instance is recycled)
const mem = new Map();
const memKey = k => kyivDay() + "|" + k;
const memGet = k => mem.get(memKey(k)) || 0;
function memTrim() {
  if (mem.size < 5000) return;
  const today = kyivDay();
  for (const k of mem.keys()) if (!k.startsWith(today)) mem.delete(k);
}

let dbReady = null;   // null = unknown, true = guest.sql has been run, false = use the memory fallback
const missing = e => e.status === 404 || /PGRST202|could not find the function/i.test(e.message);

// Takes one guest try. Returns the device's new count, or null when a limit is reached.
export async function useGuest(keys, { limit, ipLimit }) {
  if (dbReady !== false) {
    try {
      const c = await rpc("use_guest", { p_device: keys.device, p_ip: keys.ip, p_limit: limit, p_ip_limit: ipLimit });
      dbReady = true;
      return c;
    } catch (e) {
      if (!missing(e)) throw e;
      dbReady = false;
      console.warn("guest_usage table not found, using the memory counter (run supabase/guest.sql)");
    }
  }
  memTrim();
  const d = memGet(keys.device), i = memGet(keys.ip);
  if (d >= limit || i >= ipLimit) return null;
  mem.set(memKey(keys.device), d + 1);
  mem.set(memKey(keys.ip), i + 1);
  return d + 1;
}

export async function refundGuest(keys) {
  if (dbReady) return rpc("refund_guest", { p_device: keys.device, p_ip: keys.ip }).catch(() => {});
  for (const k of [keys.device, keys.ip]) { const v = memGet(k); if (v > 0) mem.set(memKey(k), v - 1); }
}

export async function guestUsedToday(keys) {
  if (dbReady !== false) {
    try {
      const r = await fetch(`${SB_URL}/rest/v1/guest_usage?select=count&key=eq.${encodeURIComponent(keys.device)}&day=eq.${kyivDay()}`, { headers: adminHeaders() });
      if (r.ok) { const rows = await r.json(); return rows?.[0]?.count || 0; }
    } catch {}
  }
  return memGet(keys.device);
}
