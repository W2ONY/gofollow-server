import { sign } from "node:crypto";
import type { Env } from "./env";
import { MONEY_KINDS, type Kind } from "./kinds";

export interface Device {
  token: string;
  environment: string;
  locale: string;
  hides_amount: number;
  quiet_from: number | null;
  quiet_to: number | null;
  timezone: string;
}

export interface EventRow {
  id: number;
  apple_id: string;
  uuid: string;
  kind: Kind;
  /** App 名称 */
  name: string;
  sandbox: number;
  product_id: string | null;
  bundle_transaction_id: string | null;
  price: number | null;
  currency: string | null;
  region: string | null;
  happened_at: number;
}

export type PushResult = { ok: true } | { ok: false; action: "drop" | "remove" | "retry"; reason: string };

export async function sendPush(env: Env, device: Device, event: EventRow, now = Date.now()): Promise<PushResult> {
  const push: Push = {
    environment: device.environment,
    // 重复发送时只替换原来那条；一次捆绑购买也只留一条
    collapseID: (event.bundle_transaction_id ?? event.uuid).slice(0, 64),
    payload: payload(device, event, now),
  };
  if (env.APNS_KEY) return deliver(env, device.token, push, now);
  try {
    const response = await fetch(`${env.PUSH_RELAY}/push/${device.token}`, { method: "POST", body: JSON.stringify(push), signal: AbortSignal.timeout(20_000) });
    if (response.ok) return await response.json<PushResult>();
    await response.body?.cancel();
    return { ok: false, action: response.status === 400 ? "drop" : "retry", reason: `Relay ${response.status}` };
  } catch (error) {
    return { ok: false, action: "retry", reason: error instanceof Error ? error.message : "Relay" };
  }
}

interface Push { environment: string; collapseID: string; payload: { aps: { alert: Record<string, unknown> } } }

/** 替别人的服务器转发推送。不记录、不保存，也只肯发够追自己的订单通知 */
export async function relay(request: Request, env: Env, token: string): Promise<Response> {
  if (!env.APNS_KEY) return Response.json({ error: "no_key" }, { status: 503 });
  if (!(await env.PUSH_LIMITER.limit({ key: token })).success) return Response.json({ error: "too_many" }, { status: 429 });
  const text = await request.text();
  const push = await new Response(text).json<Partial<Push> | null>().catch(() => null);
  const title = push?.payload?.aps?.alert?.["title-loc-key"];
  const isValid = text.length <= 5000 && typeof title === "string" && title.startsWith("push.title.")
    && (push?.environment === "production" || push?.environment === "sandbox") && typeof push.collapseID === "string" && /^[\x21-\x7e]{1,64}$/.test(push.collapseID);
  if (!isValid) return Response.json({ error: "push" }, { status: 400 });
  return Response.json(await deliver(env, token, push as Push, Date.now()));
}

async function deliver(env: Env, token: string, { environment, collapseID, payload }: Push, now: number): Promise<PushResult> {
  const authorization = await providerToken(env, now);
  if (!authorization) return { ok: false, action: "retry", reason: "NoProviderKey" };
  let response: Response;
  try {
    response = await fetch(`${environment === "sandbox" ? env.APNS_SANDBOX : env.APNS_PRODUCTION}/3/device/${token}`, {
      method: "POST",
      headers: {
        authorization: `bearer ${authorization}`,
        "apns-topic": env.APNS_TOPIC,
        "apns-push-type": "alert",
        "apns-priority": "10",
        "apns-expiration": String(Math.floor(now / 1000) + 86_400),
        "apns-collapse-id": collapseID,
      },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(15_000),
    });
  } catch (error) {
    return { ok: false, action: "retry", reason: error instanceof Error ? error.message : "Network" };
  }
  if (response.ok) { await response.body?.cancel(); return { ok: true }; }
  const reason = await response.json<{ reason?: string }>().then((body) => body.reason, () => undefined) ?? `HTTP ${response.status}`;
  return { ok: false, action: action(response.status, reason), reason };
}

function action(status: number, reason: string): "drop" | "remove" | "retry" {
  if (status === 410 || reason === "BadDeviceToken" || reason === "DeviceTokenNotForTopic") return "remove";
  // 400 和 413 是内容的问题，重发也一样。403 多半是密钥没配好，修好后还能送到
  if (status === 400 || status === 413) return "drop";
  return "retry";
}

/** 标题由手机按自己的语言显示，这里只给编号和 App 名称 */
export function payload(device: Device, event: EventRow, now: number) {
  const hasAmount = !device.hides_amount && event.price !== null && event.currency !== null && MONEY_KINDS.includes(event.kind);
  const isQuiet = quiet(device, now);
  const body = [
    event.sandbox ? "Sandbox" : null,
    event.product_id,
    hasAmount ? money(event.kind === "refund" ? -event.price! : event.price!, event.currency!, device.locale) : null,
    event.region ? regionName(event.region, device.locale) : null,
  ].filter(Boolean).join(" · ");
  return {
    aps: {
      alert: {
        "title-loc-key": `push.title.${event.kind}`,
        "title-loc-args": [event.name],
        ...(event.kind === "test" ? { "loc-key": "push.body.test" } : body ? { body } : {}),
      },
      ...(isQuiet ? {} : { sound: "default" }),
      "interruption-level": isQuiet ? "passive" : "active",
      "thread-id": event.apple_id,
    },
  };
}

/** 和 App 里、App Store Connect 里的叫法一致 */
function regionName(region: string, locale: string): string | undefined {
  if (region === "CN" && locale.startsWith("zh")) return /^zh-(Hant|TW|HK|MO)/.test(locale) ? "中國大陸" : "中国大陆";
  return new Intl.DisplayNames(locale, { type: "region" }).of(region);
}

function money(price: number, currency: string, locale: string): string {
  try {
    return new Intl.NumberFormat(locale, { style: "currency", currency }).format(price / 1000);
  } catch {
    return `${price / 1000} ${currency}`;
  }
}

export function quiet({ quiet_from: from, quiet_to: to, timezone }: Pick<Device, "quiet_from" | "quiet_to" | "timezone">, now: number): boolean {
  if (from === null || to === null || from === to) return false;
  const [hour = 0, minute = 0] = new Intl.DateTimeFormat("en-GB", { timeZone: timezone, hour: "2-digit", minute: "2-digit" }).format(now).split(":").map(Number);
  const time = hour * 60 + minute;
  return from < to ? time >= from && time < to : time >= from || time < to;
}

/** Apple 要求令牌 20 到 60 分钟换一次，换得太勤会被拒绝 */
async function providerToken(env: Env, now: number): Promise<string | undefined> {
  if (!env.APNS_KEY || !env.APNS_KEY_ID) return undefined;
  const fresh = now - 40 * 60_000;
  const part = (value: object) => Buffer.from(JSON.stringify(value)).toString("base64url");
  // 令牌开头写着密钥编号，换了密钥就不再用旧令牌
  const head = `${part({ alg: "ES256", kid: env.APNS_KEY_ID })}.`;
  const saved = await env.DB.prepare("SELECT token, issued_at FROM provider_token").first<{ token: string; issued_at: number }>();
  if (saved && saved.issued_at > fresh && saved.token.startsWith(head)) return saved.token;
  const body = `${head}${part({ iss: env.APNS_TEAM_ID, iat: Math.floor(now / 1000) })}`;
  const token = `${body}.${sign("sha256", Buffer.from(body), { key: env.APNS_KEY, dsaEncoding: "ieee-p1363" }).toString("base64url")}`;
  // 同时有几个在换时，都改用先存进去的那个
  await env.DB.prepare("INSERT INTO provider_token VALUES (1, ?1, ?2) ON CONFLICT (id) DO UPDATE SET token = ?1, issued_at = ?2 WHERE issued_at <= ?3 OR substr(token, 1, ?4) <> ?5")
    .bind(token, now, fresh, head.length, head).run();
  return await env.DB.prepare("SELECT token FROM provider_token").first<string>("token") ?? token;
}
