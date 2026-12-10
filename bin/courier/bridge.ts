// Azmayn courier bridge.
//
// Norsa 0.0.5 has no server-side HTTP: a `<norsa:script>` runs in the browser,
// so calling Steadfast from a page would ship the API keys to every visitor.
// This small Bun service is the only place the keys exist. It shares the
// project's SQLite file, verifies the browser's `norsa_session` cookie against
// `norsa_sessions`, checks the role in `azmayn_profiles`, and then books or
// tracks a consignment, writing the result back into `azmayn_orders`.
//
//   bun courier/bridge.ts
//
// Env (read from .env by Bun):
//   STEADFAST_API_KEY, STEADFAST_SECRET_KEY, STEADFAST_BASE_URL
//   AZMAYN_DB (db/azmayn.db), BRIDGE_PORT (4999), AZMAYN_ORIGIN (http://127.0.0.1:4321)

import { Database } from "bun:sqlite";
import { existsSync } from "node:fs";
import { resolve } from "node:path";

const DB_FILE = resolve(process.env.AZMAYN_DB ?? "db/azmayn.db");
const PORT = Number(process.env.BRIDGE_PORT ?? 4999);
const HOST = process.env.BRIDGE_HOST ?? "127.0.0.1";
const ORIGIN = process.env.AZMAYN_ORIGIN ?? "http://127.0.0.1:4321";
const API_KEY = process.env.STEADFAST_API_KEY ?? "";
const SECRET_KEY = process.env.STEADFAST_SECRET_KEY ?? "";
const BASE = (process.env.STEADFAST_BASE_URL ?? "https://portal.packzy.com/api/v1").replace(/\/+$/, "");
const STAFF_EMAIL = (process.env.AZMAYN_STAFF_EMAIL ?? "admin@azmayn.shop").toLowerCase();

if (!existsSync(DB_FILE)) {
  console.error(`No database at ${DB_FILE}. Run \`ns dev\` once, then start the bridge again.`);
  process.exit(1);
}

const db = new Database(DB_FILE, { readwrite: true });

type Order = {
  code: string;
  email: string;
  name: string;
  phone: string;
  address: string;
  city: string;
  area: string;
  note: string;
  total: number;
  status: string;
  consignmentId: string;
  trackingCode: string;
  courierStatus: string;
};

type OrderItem = { name: string; qty: number };

type Viewer = { email: string; name: string; staff: boolean };

function cors(origin: string | null): Record<string, string> {
  return {
    "access-control-allow-origin": origin ?? ORIGIN,
    "access-control-allow-credentials": "true",
    "access-control-allow-methods": "GET, POST, OPTIONS",
    "access-control-allow-headers": "content-type",
    "access-control-max-age": "600",
    vary: "origin",
  };
}

function reply(data: unknown, status: number, origin: string | null): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json", "cache-control": "no-store", ...cors(origin) },
  });
}

function sessionToken(request: Request): string | null {
  const cookie = request.headers.get("cookie") ?? "";
  const match = cookie.match(/(?:^|;\s*)norsa_session=([^;]+)/);
  return match ? decodeURIComponent(match[1]) : null;
}

function viewerOf(request: Request): Viewer | null {
  const token = sessionToken(request);
  if (!token) return null;

  const row = db
    .query(
      "SELECT u.username AS email, u.name AS name FROM norsa_sessions s JOIN norsa_users u ON u.id = s.user_id WHERE s.token = ? AND s.expires_at > datetime('now')",
    )
    .get(token) as { email: string; name: string } | null;
  if (!row) return null;

  const profile = db.query("SELECT role FROM azmayn_profiles WHERE email = ?").get(row.email) as { role: string } | null;
  const staff = profile ? profile.role === "admin" : String(row.email).toLowerCase() === STAFF_EMAIL;
  return { email: row.email, name: row.name, staff };
}

function orderOf(code: string): Order | null {
  return db.query("SELECT * FROM azmayn_orders WHERE code = ?").get(code) as Order | null;
}

function itemsOf(code: string): OrderItem[] {
  return db.query("SELECT name, qty FROM azmayn_order_items WHERE orderCode = ? ORDER BY id").all(code) as OrderItem[];
}

function normalizePhone(raw: string): string | null {
  const digits = String(raw ?? "").replace(/[^0-9]/g, "");
  const last = digits.length > 11 ? digits.slice(-11) : digits;
  return /^01[0-9]{9}$/.test(last) ? last : null;
}

type CourierResult = { ok: true; data: any } | { ok: false; error: string };

async function courier(path: string, init?: RequestInit): Promise<CourierResult> {
  if (!API_KEY || !SECRET_KEY) {
    return { ok: false, error: "Steadfast keys are missing. Set STEADFAST_API_KEY and STEADFAST_SECRET_KEY in .env and restart the bridge." };
  }
  try {
    const response = await fetch(BASE + path, {
      ...init,
      headers: {
        "Api-Key": API_KEY,
        "Secret-Key": SECRET_KEY,
        "content-type": "application/json",
        accept: "application/json",
        ...(init?.headers ?? {}),
      },
      signal: AbortSignal.timeout(20_000),
    });
    const text = await response.text();
    let data: any = null;
    try {
      data = text ? JSON.parse(text) : null;
    } catch {
      return { ok: false, error: `Steadfast answered with something that is not JSON (status ${response.status}).` };
    }
    if (!response.ok) {
      return { ok: false, error: String(data?.message ?? data?.error ?? `Steadfast refused the request (status ${response.status}).`) };
    }
    return { ok: true, data };
  } catch (error) {
    const message = error instanceof Error ? error.message : "unknown error";
    return { ok: false, error: `Could not reach Steadfast: ${message}.` };
  }
}

function courierStatusOf(data: any): string {
  const first = data?.consignment ?? data ?? {};
  return String(first.delivery_status ?? first.status ?? data?.delivery_status ?? data?.status ?? "unknown");
}

function internalStatusOf(courierStatus: string): string | null {
  const status = courierStatus.toLowerCase();
  if (status.includes("partial_delivered") || status.includes("partial delivered")) return "delivered";
  if (status.includes("delivered")) return "delivered";
  if (status.includes("cancel") || status.includes("return")) return "returned";
  return null;
}

type ShipResult = { ok: true; consignmentId: string; trackingCode: string; status: string } | { ok: false; error: string };

async function ship(order: Order): Promise<ShipResult> {
  if (order.consignmentId) {
    return { ok: true, consignmentId: order.consignmentId, trackingCode: order.trackingCode, status: order.courierStatus };
  }

  const phone = normalizePhone(order.phone);
  if (!phone) return { ok: false, error: "The order phone is not a valid 11-digit Bangladeshi number." };

  const items = itemsOf(order.code);
  const described = items.map((item) => `${item.name} × ${item.qty}`).join(", ");
  const address = [order.address, order.area, order.city].filter((part) => part && part.length > 0).join(", ");

  const result = await courier("/create_order", {
    method: "POST",
    body: JSON.stringify({
      invoice: order.code,
      recipient_name: order.name,
      recipient_phone: phone,
      recipient_address: address,
      cod_amount: Number(order.total) / 100,
      note: order.note ? `${order.note} (Azmayn)` : "Azmayn cash-on-delivery order.",
      item_description: described,
      delivery_type: 0,
    }),
  });

  if (!result.ok) return { ok: false, error: result.error };

  const consignment = result.data?.consignment ?? result.data ?? {};
  const consignmentId = String(consignment.consignment_id ?? consignment.cid ?? "");
  const trackingCode = String(consignment.tracking_code ?? "");
  const courierStatus = String(consignment.status ?? "in_review");

  if (!consignmentId) {
    return { ok: false, error: "Steadfast accepted the call but returned no consignment id." };
  }

  const now = new Date().toISOString();
  db.query(
    "UPDATE azmayn_orders SET consignmentId = ?, trackingCode = ?, courierStatus = ?, status = CASE WHEN status = 'pending' THEN 'confirmed' ELSE status END, updatedAt = ? WHERE code = ?",
  ).run(consignmentId, trackingCode, courierStatus, now, order.code);
  db.query("INSERT INTO azmayn_events (orderCode, status, note, createdAt) VALUES (?, ?, ?, ?)").run(
    order.code,
    "dispatched",
    `Booked with Steadfast as consignment ${consignmentId}${trackingCode ? ` (${trackingCode})` : ""}.`,
    now,
  );

  return { ok: true, consignmentId, trackingCode, status: courierStatus };
}

async function track(order: Order): Promise<{ ok: boolean; status?: string; error?: string }> {
  let result: CourierResult;
  if (order.consignmentId && /^[0-9]+$/.test(order.consignmentId)) {
    result = await courier(`/status_by_cid/${order.consignmentId}`);
  } else if (order.trackingCode) {
    result = await courier(`/status_by_trackingcode/${encodeURIComponent(order.trackingCode)}`);
  } else {
    result = await courier(`/status_by_invoice/${encodeURIComponent(order.code)}`);
  }

  if (!result.ok) return { ok: false, error: result.error };

  const courierStatus = courierStatusOf(result.data);
  const mapped = internalStatusOf(courierStatus);
  const now = new Date().toISOString();

  db.query("UPDATE azmayn_orders SET courierStatus = ?, updatedAt = ? WHERE code = ?").run(courierStatus, now, order.code);
  if (mapped && mapped !== order.status) {
    db.query("UPDATE azmayn_orders SET status = ? WHERE code = ?").run(mapped, order.code);
    db.query("INSERT INTO azmayn_events (orderCode, status, note, createdAt) VALUES (?, ?, ?, ?)").run(
      order.code,
      mapped,
      `Steadfast status: ${courierStatus}.`,
      now,
    );
  }

  return { ok: true, status: courierStatus };
}

async function handle(request: Request): Promise<Response> {
  try {
    return await route(request);
  } catch (error) {
    console.error("bridge error:", error);
    return reply({ ok: false, error: "The bridge hit an unexpected error." }, 500, request.headers.get("origin"));
  }
}

async function route(request: Request): Promise<Response> {
    const origin = request.headers.get("origin");
    const url = new URL(request.url);

    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: cors(origin) });
    }

    if (url.pathname === "/api/health") {
      return reply({ ok: true, courier: Boolean(API_KEY && SECRET_KEY), origin: ORIGIN }, 200, origin);
    }

    const viewer = viewerOf(request);
    if (!viewer) {
      return reply({ ok: false, error: "Sign in to Azmayn first." }, 401, origin);
    }

    if (url.pathname === "/api/balance") {
      if (!viewer.staff) return reply({ ok: false, error: "Only staff can read the courier balance." }, 403, origin);
      const result = await courier("/get_balance");
      if (!result.ok) return reply({ ok: false, error: result.error }, 502, origin);
      const balance = result.data?.current_balance ?? result.data?.balance ?? result.data?.data?.current_balance ?? "";
      return reply({ ok: true, balance: String(balance) }, 200, origin);
    }

    if (url.pathname !== "/api/ship" && url.pathname !== "/api/track") {
      return reply({ ok: false, error: "Unknown courier endpoint." }, 404, origin);
    }

    let body: any = null;
    try {
      body = await request.json();
    } catch {
      return reply({ ok: false, error: "Send a JSON body with the order code." }, 400, origin);
    }

    const code = String(body?.code ?? "").trim();
    if (!/^[A-Z0-9-]{4,40}$/.test(code)) {
      return reply({ ok: false, error: "That order code does not look right." }, 400, origin);
    }

    const order = orderOf(code);
    if (!order) return reply({ ok: false, error: "No order with that code." }, 404, origin);

    if (url.pathname === "/api/track") {
      if (!viewer.staff && String(order.email).toLowerCase() !== String(viewer.email).toLowerCase()) {
        return reply({ ok: false, error: "That order belongs to another account." }, 403, origin);
      }
      const result = await track(order);
      if (!result.ok) return reply({ ok: false, error: result.error }, 502, origin);
      return reply({ ok: true, status: result.status }, 200, origin);
    }

    // /api/ship
    if (!viewer.staff) return reply({ ok: false, error: "Only staff can book a consignment." }, 403, origin);
    if (order.consignmentId !== "") {
      return reply({ ok: true, already: true, consignmentId: order.consignmentId, trackingCode: order.trackingCode, status: order.courierStatus }, 200, origin);
    }
    if (!normalizePhone(order.phone)) {
      return reply({ ok: false, error: "The order phone is not a valid 11-digit Bangladeshi number." }, 400, origin);
    }

    const shaped = await ship(order);
    if (!shaped.ok) return reply({ ok: false, error: shaped.error }, 502, origin);
    return reply({ ok: true, consignmentId: shaped.consignmentId, trackingCode: shaped.trackingCode, status: shaped.status }, 200, origin);
}

const server = Bun.serve({ port: PORT, hostname: HOST, fetch: handle });

console.log(`Azmayn courier bridge on http://${server.hostname}:${server.port} (database ${DB_FILE}, origin ${ORIGIN})`);
console.log(API_KEY && SECRET_KEY ? "Steadfast keys loaded." : "Steadfast keys are empty: ship and track will explain that until they are set.");
