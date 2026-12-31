import { createHash, randomBytes } from "node:crypto";
import type { Env } from "./env";
import { DEFAULT_KINDS, KINDS, type Kind } from "./kinds";
import { sendPush } from "./push";

const MAX_APPS = 100, MAX_DEVICES = 10, PAGE = 200;

class Refusal extends Error {
  constructor(readonly status: number, readonly code: string) { super(code); }
}

/** 手机用的接口。口令放在 Authorization 里，只有这一把钥匙，丢了就重新开启 */
export async function handleAPI(request: Request, env: Env, url: URL): Promise<Response> {
  try {
    const [, , resource, id, action, ...rest] = url.pathname.split("/");
    if (rest.length) throw new Refusal(404, "not_found");
    const route = `${request.method} ${resource}${id ? "/:id" : ""}${action ? `/${action}` : ""}`;
    if (route === "POST hubs") return await createHub(request, env);
    const hub = await authorize(request, env);
    switch (route) {
      case "GET hub": return await status(env, hub, url.origin);
      case "DELETE hub":
        await env.DB.prepare("DELETE FROM hubs WHERE id = ?").bind(hub).run();
        return done();
      case "PUT apps/:id": return await saveApp(request, env, hub, id!, url);
      case "POST apps/:id/reset": return await resetApp(env, hub, id!, url.origin);
      case "DELETE apps/:id":
        await env.DB.prepare("DELETE FROM apps WHERE hub_id = ? AND apple_id = ?").bind(hub, id!).run();
        return done();
      case "PUT devices/:id": return await saveDevice(request, env, hub, id!);
      case "DELETE devices/:id":
        await env.DB.prepare("DELETE FROM devices WHERE hub_id = ? AND token = ?").bind(hub, id!).run();
        return done();
      case "POST devices/:id/test": return await testDevice(request, env, hub, id!);
      case "GET orders": return await orders(env, hub, url);
      default: throw new Refusal(404, "not_found");
    }
  } catch (error) {
    if (error instanceof Refusal) return Response.json({ error: error.code }, { status: error.status });
    throw error;
  }
}

const done = () => new Response(null, { status: 204 });
const hash = (secret: string) => createHash("sha256").update(secret).digest("hex");
const random = (bytes: number) => randomBytes(bytes).toString("base64url");
const hookURL = (origin: string, hook: string) => `${origin}/hook/${hook}`;

async function limit(request: Request, env: Env): Promise<void> {
  const { success } = await env.LIMITER.limit({ key: request.headers.get("cf-connecting-ip") ?? "" });
  if (!success) throw new Refusal(429, "too_many");
}

async function createHub(request: Request, env: Env): Promise<Response> {
  await limit(request, env);
  const secret = random(32);
  await env.DB.prepare("INSERT INTO hubs (secret_hash, created_at) VALUES (?, ?)").bind(hash(secret), Date.now()).run();
  return Response.json({ secret }, { status: 201 });
}

async function authorize(request: Request, env: Env): Promise<number> {
  const secret = /^Bearer ([\w-]{43})$/.exec(request.headers.get("authorization") ?? "")?.[1];
  const hub = secret ? await env.DB.prepare("SELECT id FROM hubs WHERE secret_hash = ?").bind(hash(secret)).first<number>("id") : null;
  if (hub === null) throw new Refusal(401, "unauthorized");
  return hub;
}

async function status(env: Env, hub: number, origin: string): Promise<Response> {
  const { results } = await env.DB.prepare("SELECT * FROM apps WHERE hub_id = ? ORDER BY apple_id").bind(hub)
    .all<{ apple_id: string; bundle_id: string; hook: string; forward_url: string | null; received_at: number | null; problem: string | null; forward_failed_at: number | null }>();
  return Response.json({
    apps: results.map((app) => ({
      id: app.apple_id, bundleID: app.bundle_id, hookURL: hookURL(origin, app.hook), forwardURL: app.forward_url,
      receivedAt: app.received_at, problem: app.problem, forwardFailedAt: app.forward_failed_at,
    })),
  });
}

async function saveApp(request: Request, env: Env, hub: number, id: string, url: URL): Promise<Response> {
  const body = await read(request);
  if (!/^\d{1,20}$/.test(id)) throw new Refusal(400, "app");
  if (typeof body.bundleID !== "string" || !/^[\w.-]{1,155}$/.test(body.bundleID)) throw new Refusal(400, "bundleID");
  const name = typeof body.name === "string" ? body.name.trim().slice(0, 100) : "";
  // 没提到转发地址时保留原来的，写 null 才清除
  const keeps = body.forwardURL === undefined ? 1 : 0;
  const forward = forwardURL(body.forwardURL, url.hostname);
  const count = await env.DB.prepare("SELECT COUNT(*) AS n FROM apps WHERE hub_id = ? AND apple_id <> ?").bind(hub, id).first<number>("n");
  if ((count ?? 0) >= MAX_APPS) throw new Refusal(409, "too_many_apps");
  // 已经接入过的保留原网址，Apple 后台里不用重填
  const hook = await env.DB.prepare(`INSERT INTO apps (hub_id, apple_id, bundle_id, hook, forward_url, name) VALUES (?1, ?2, ?3, ?4, ?5, ?6)
    ON CONFLICT (hub_id, apple_id) DO UPDATE SET bundle_id = excluded.bundle_id, name = excluded.name, forward_url = CASE WHEN ?7 THEN forward_url ELSE excluded.forward_url END RETURNING hook`)
    .bind(hub, id, body.bundleID, random(24), forward, name || "App", keeps).first<string>("hook");
  return Response.json({ hookURL: hookURL(url.origin, hook!) });
}

async function resetApp(env: Env, hub: number, id: string, origin: string): Promise<Response> {
  const hook = await env.DB.prepare("UPDATE apps SET hook = ? WHERE hub_id = ? AND apple_id = ? RETURNING hook").bind(random(24), hub, id).first<string>("hook");
  if (!hook) throw new Refusal(404, "not_found");
  return Response.json({ hookURL: hookURL(origin, hook) });
}

/** 只转发到公开的 HTTPS 网址，也不能转回我们自己，否则会一直绕圈 */
function forwardURL(value: unknown, ownHost: string): string | null {
  if (value === undefined || value === null) return null;
  const url = typeof value === "string" && value.length <= 1000 ? URL.parse(value) : null;
  const host = url?.hostname ?? "";
  const isPublic = /\.[a-z][a-z0-9-]*$/i.test(host) && !/\.(local|localhost|internal)$/i.test(host);
  if (!url || url.protocol !== "https:" || !isPublic || url.username || url.password) throw new Refusal(400, "forwardURL");
  if (host === ownHost) throw new Refusal(400, "forward_loop");
  return url.href;
}

const isToken = (token: string) => /^[0-9a-f]{64,200}$/.test(token);

async function saveDevice(request: Request, env: Env, hub: number, token: string): Promise<Response> {
  const body = await read(request);
  if (!isToken(token)) throw new Refusal(400, "token");
  if (body.environment !== "production" && body.environment !== "sandbox") throw new Refusal(400, "environment");
  const kinds = body.kinds ?? DEFAULT_KINDS;
  if (!Array.isArray(kinds) || !kinds.every((kind) => KINDS.includes(kind as Kind))) throw new Refusal(400, "kinds");
  const locale = valid(body.locale ?? "en", "locale", (text) => new Intl.NumberFormat(text));
  const timezone = valid(body.timezone ?? "UTC", "timezone", (text) => new Intl.DateTimeFormat("en", { timeZone: text }));
  const from = body.quietFrom ?? null, to = body.quietTo ?? null;
  const isMinute = (value: unknown) => Number.isInteger(value) && (value as number) >= 0 && (value as number) < 1440;
  if (!((from === null && to === null) || (isMinute(from) && isMinute(to)))) throw new Refusal(400, "quiet");
  const count = await env.DB.prepare("SELECT COUNT(*) AS n FROM devices WHERE hub_id = ? AND token <> ?").bind(hub, token).first<number>("n");
  if ((count ?? 0) >= MAX_DEVICES) throw new Refusal(409, "too_many_devices");
  await env.DB.prepare(`INSERT OR REPLACE INTO devices (token, hub_id, environment, locale, kinds, hides_amount, quiet_from, quiet_to, timezone) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`)
    .bind(token, hub, body.environment, locale, JSON.stringify([...new Set(kinds)]), body.hidesAmount === true ? 1 : 0, from, to, timezone).run();
  return done();
}

function valid(value: unknown, code: string, check: (text: string) => unknown): string {
  if (typeof value !== "string" || value.length > 60) throw new Refusal(400, code);
  try { check(value); } catch { throw new Refusal(400, code); }
  return value;
}

/** 发一条测试推送，并把 APNs 的答复原样告诉手机 */
async function testDevice(request: Request, env: Env, hub: number, token: string): Promise<Response> {
  await limit(request, env);
  const device = await env.DB.prepare("SELECT * FROM devices WHERE hub_id = ? AND token = ?").bind(hub, token).first<Parameters<typeof sendPush>[1]>();
  if (!device) throw new Refusal(404, "not_found");
  const result = await sendPush(env, device, {
    id: 0, apple_id: "0", uuid: crypto.randomUUID(), kind: "test", name: String(device.locale).startsWith("zh") ? "够追" : "GoFollow", sandbox: 0, product_id: null,
    bundle_transaction_id: null, price: null, currency: null, region: null, happened_at: Date.now(),
  });
  return Response.json(result.ok ? { sent: true } : { sent: false, reason: result.reason });
}

/**
 * 从旧到新，每次最多 200 条；`next` 用作下一次的 after。带 latest 时只给最近几条，从新到旧。
 * since 只留发生时间（返回的 date）不早于它的；翻页仍按编号走，所以晚到的旧订单不会漏，也不会重复。
 */
async function orders(env: Env, hub: number, url: URL): Promise<Response> {
  const number = (name: string, most = Number.MAX_SAFE_INTEGER) => {
    const value = Number(url.searchParams.get(name) ?? 0);
    if (!Number.isSafeInteger(value) || value < 0 || value > most) throw new Refusal(400, name);
    return value;
  };
  const after = number("after"), latest = number("latest", PAGE), since = number("since");
  const { results } = await env.DB.prepare(`SELECT id, apple_id AS app, kind, type, subtype, sandbox, product_id AS product, transaction_id AS transactionID,
    original_transaction_id AS originalTransactionID, bundle_transaction_id AS bundleTransactionID, price, currency, quantity, region, happened_at AS date,
    revocation_reason AS revocationReason, consumption_request_reason AS consumptionRequestReason, grace_period_expires_at AS gracePeriodExpiresDate
    FROM events WHERE hub_id = ? AND id > ? AND happened_at >= ? ORDER BY id ${latest ? "DESC" : ""} LIMIT ?`)
    .bind(hub, after, since, latest || PAGE + 1).all<{ id: number; sandbox: number }>();
  const page = results.slice(0, PAGE);
  return Response.json({ orders: page.map((order) => ({ ...order, sandbox: !!order.sandbox })), next: Math.max(after, ...page.map((order) => order.id)), hasMore: results.length > PAGE });
}

async function read(request: Request): Promise<Record<string, unknown>> {
  const text = await request.text();
  if (text.length > 10_000) throw new Refusal(413, "too_large");
  try {
    const body: unknown = JSON.parse(text);
    if (body && typeof body === "object" && !Array.isArray(body)) return body as Record<string, unknown>;
  } catch { /* 往下当作格式不对 */ }
  throw new Refusal(400, "json");
}
