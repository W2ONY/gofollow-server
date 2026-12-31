import { applyD1Migrations } from "cloudflare:test";
import { env as raw } from "cloudflare:workers";
import { sign } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { InvalidSignature, readNotification } from "../src/apple";
import type { Env } from "../src/env";
import { retryDelay } from "../src/env";
import worker from "../src/index";
import { kindOf } from "../src/kinds";
import { quiet } from "../src/push";

const base = raw as unknown as Env & Record<string, string> & { MIGRATIONS: never };
const BUNDLE = "com.example.app", APP = "1234567890", TOKEN = "ab".repeat(32);

// 队列换成数组，由测试决定什么时候投递
let queued: { queue: string; body: any; attempts: number }[] = [];
let sent: { url: string; headers: Headers; body: any }[] = [];
let answer: (url: string) => Response = () => new Response(null, { status: 200 });
let env: Env;

const fakeQueue = (queue: string) => ({
  send: async (body: unknown) => { queued.push({ queue, body, attempts: 1 }); },
  sendBatch: async (items: Iterable<{ body: unknown }>) => { for (const { body } of items) queued.push({ queue, body, attempts: 1 }); },
}) as unknown as Queue<any>;

beforeEach(async () => {
  await applyD1Migrations(base.DB, base.MIGRATIONS);
  await base.DB.batch(["events", "devices", "apps", "hubs", "provider_token"].map((table) => base.DB.prepare(`DELETE FROM ${table}`)));
  queued = []; sent = []; answer = () => new Response(null, { status: 200 });
  env = { ...base, JOBS: fakeQueue("gofollow-jobs"), FORWARDS: fakeQueue("gofollow-forwards"), LIMITER: { limit: async () => ({ success: true }) } as RateLimit, PUSH_LIMITER: { limit: async () => ({ success: true }) } as RateLimit };
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const url = String(input), text = String(init?.body);
    sent.push({ url, headers: new Headers(init?.headers), body: url.includes("/3/device/") ? JSON.parse(text) : text });
    return answer(url);
  });
});
afterEach(() => { vi.restoreAllMocks(); });

function jws(payload: object, { chain = base.TEST_CHAIN!, key = base.TEST_LEAF_KEY! } = {}): string {
  const part = (value: object) => Buffer.from(JSON.stringify(value)).toString("base64url");
  const body = `${part({ alg: "ES256", x5c: JSON.parse(chain) })}.${part(payload)}`;
  return `${body}.${sign("sha256", Buffer.from(body), { key, dsaEncoding: "ieee-p1363" }).toString("base64url")}`;
}

function notice(type = "DID_RENEW", { transaction = {}, data = {}, ...rest }: Record<string, any> = {}) {
  return {
    notificationType: type, notificationUUID: crypto.randomUUID(), version: "2.0", signedDate: Date.now(), ...rest,
    data: {
      appAppleId: Number(APP), bundleId: BUNDLE, environment: "Production", ...data,
      signedTransactionInfo: jws({ transactionId: "20001", productId: "pro.monthly", price: 2990, currency: "USD", quantity: 1, storefront: "USA", inAppOwnershipType: "PURCHASED", purchaseDate: Date.now() - 1000, ...transaction }),
    },
  };
}

const call = (method: string, path: string, body?: unknown, secret?: string) =>
  worker.fetch!(new Request(`https://hub.test${path}`, { method, body: body === undefined ? undefined : typeof body === "string" ? body : JSON.stringify(body), headers: secret ? { authorization: `Bearer ${secret}` } : {} }) as any, env, {} as any);

/** 投递队列里的消息，直到清空；失败的留在返回值里 */
async function deliver() {
  const failed: typeof queued = [];
  while (queued.length) {
    const items = queued; queued = [];
    for (const item of items) {
      let retried = false;
      await worker.queue!({ queue: item.queue, messages: [{ body: item.body, attempts: item.attempts, ack() {}, retry() { retried = true; } }] } as any, env, {} as any);
      if (retried) failed.push({ ...item, attempts: item.attempts + 1 });
    }
  }
  return failed;
}

async function connect({ forwardURL, device = {} }: { forwardURL?: string; device?: object | null } = {}) {
  const { secret } = await (await call("POST", "/v1/hubs")).json<{ secret: string }>();
  const { hookURL } = await (await call("PUT", `/v1/apps/${APP}`, { bundleID: BUNDLE, name: "示例", forwardURL }, secret)).json<{ hookURL: string }>();
  if (device) expect((await call("PUT", `/v1/devices/${TOKEN}`, { environment: "production", locale: "en-US", ...device }, secret)).status).toBe(204);
  const hook = new URL(hookURL).pathname;
  return { secret, hook, post: (content: object) => call("POST", hook, { signedPayload: jws(content) }) };
}
const orders = async (secret: string, query = "") => (await call("GET", `/v1/orders${query}`, undefined, secret)).json<any>();
const status = async (secret: string) => (await (await call("GET", "/v1/hub", undefined, secret)).json<any>()).apps[0];

describe("签名", () => {
  const check = (text: string) => () => readNotification(text, base.TEST_ROOT);
  it("认得正确的签名", () => { expect(check(jws(notice()))().notificationType).toBe("DID_RENEW"); });
  it("正式环境只信 Apple 的根证书", () => { expect(() => readNotification(jws(notice()))).toThrow("chain"); });
  it("拒绝改过的内容", () => {
    const [head, , signature] = jws(notice()).split(".");
    expect(check(`${head}.${Buffer.from(JSON.stringify(notice("REFUND"))).toString("base64url")}.${signature}`)).toThrow("signature");
  });
  it("拒绝别的用途的证书", () => { expect(check(jws(notice(), { chain: base.TEST_PLAIN_CHAIN!, key: base.TEST_PLAIN_KEY! }))).toThrow("purpose"); });
  it("拒绝证书有效期以外的签名时间", () => {
    expect(check(jws(notice("DID_RENEW", { signedDate: 0 })))).toThrow("expired");
    expect(check(jws(notice("DID_RENEW", { signedDate: "x" })))).toThrow("expired");
  });
  it.each(["", "a.b", "a.b.c", "....", `${Buffer.from('{"alg":"none"}').toString("base64url")}.e30.AA`])("拒绝乱写的内容 %j", (text) => { expect(check(text)).toThrow(InvalidSignature); });
});

describe("订单", () => {
  it("收下、入库、推送", async () => {
    const { secret, post } = await connect();
    expect((await post(notice())).status).toBe(200);
    expect(await deliver()).toEqual([]);
    const { orders: [order], hasMore } = await orders(secret);
    expect(order).toMatchObject({ app: APP, kind: "renew", price: 2990, currency: "USD", product: "pro.monthly", sandbox: false, region: "US" });
    expect(hasMore).toBe(false);
    expect(sent).toHaveLength(1);
    expect(sent[0]!.url).toBe(`https://api.push.apple.com/3/device/${TOKEN}`);
    expect(sent[0]!.headers.get("apns-topic")).toBe("app.gofollow.ios");
    expect(sent[0]!.headers.get("authorization")).toMatch(/^bearer [\w-]+\.[\w-]+\.[\w-]+$/);
    expect(sent[0]!.body.aps.alert).toEqual({ "title-loc-key": "push.title.renew", "title-loc-args": ["示例"], body: "pro.monthly · $2.99 · United States" });
    expect(JSON.stringify(sent[0]!.body).length).toBeLessThan(4096);
    expect((await status(secret)).receivedAt).toBeGreaterThan(0);
  });
  it("存下原始交易编号、退款原因、申请退款的理由和宽限期", async () => {
    const { secret, post } = await connect({ device: null }), grace = Date.now() + 16 * 86_400_000;
    await post(notice("DID_FAIL_TO_RENEW", { subtype: "GRACE_PERIOD", transaction: { originalTransactionId: "10001" }, data: { signedRenewalInfo: jws({ gracePeriodExpiresDate: grace }) } }));
    await post(notice("REFUND", { transaction: { originalTransactionId: "10001", revocationDate: Date.now(), revocationReason: 1 } }));
    await post(notice("CONSUMPTION_REQUEST", { data: { consumptionRequestReason: "UNINTENDED_PURCHASE" } }));
    // 类型不对的不存，订单照收
    await post(notice("REFUND", { transaction: { originalTransactionId: 5, revocationReason: "x" }, data: { consumptionRequestReason: 3, signedRenewalInfo: jws({ gracePeriodExpiresDate: "x" }) } }));
    expect(await deliver()).toEqual([]);
    const details = ({ originalTransactionID, revocationReason, consumptionRequestReason, gracePeriodExpiresDate }: any) => [originalTransactionID, revocationReason, consumptionRequestReason, gracePeriodExpiresDate];
    expect((await orders(secret)).orders.map(details)).toEqual([
      ["10001", null, null, grace], ["10001", 1, null, null], [null, null, "UNINTENDED_PURCHASE", null], [null, null, null, null],
    ]);
  });
  it("拒绝退款有自己的种类，默认不推送", async () => {
    const { secret, post } = await connect(); await post(notice("REFUND_DECLINED", { transaction: { originalTransactionId: "10001" } })); await deliver();
    expect((await orders(secret)).orders).toMatchObject([{ kind: "refundDeclined", type: "REFUND_DECLINED", transactionID: "20001", originalTransactionID: "10001" }]);
    expect(sent).toEqual([]);
    expect((await call("PUT", `/v1/devices/${TOKEN}`, { environment: "production", kinds: ["refundDeclined"] }, secret)).status).toBe(204);
    await post(notice("REFUND_DECLINED")); await deliver();
    expect(sent[0]!.body.aps.alert).toEqual({ "title-loc-key": "push.title.refundDeclined", "title-loc-args": ["示例"], body: "pro.monthly · United States" });
  });
  it("按发生时间取，晚到的旧订单也不漏", async () => {
    const { secret, post } = await connect({ device: null }), day = 86_400_000, since = Date.now() - day;
    // 到达的先后和发生的先后不一样
    for (const [productId, ago] of [["today", 1000], ["old", 3 * day], ["yesterday", day - 60_000], ["edge", day]] as const) {
      await post(notice("DID_RENEW", { transaction: { productId, purchaseDate: since + day - ago } })); await deliver();
    }
    const products = (page: any) => page.orders.map((order: any) => order.product);
    const all = await orders(secret, `?since=${since}`);
    expect(products(all)).toEqual(["today", "yesterday", "edge"]);
    expect(all.orders.every((order: any) => order.date >= since)).toBe(true);
    expect(products(await orders(secret, `?since=${since}&after=${all.orders[0].id}`))).toEqual(["yesterday", "edge"]);
    expect(products(await orders(secret, `?since=${since}&latest=1`))).toEqual(["edge"]);
    expect((await orders(secret, `?since=${Date.now() + day}&after=7`)).next).toBe(7);
    for (const bad of ["x", "-1", "1.5", "2026-12-26T00:00:00Z"]) expect((await call("GET", `/v1/orders?since=${bad}`, undefined, secret)).status).toBe(400);
  });
  it("Apple 重发时不重复计单，也不重复推送", async () => {
    const { secret, post } = await connect(), same = notice();
    await post(same); await deliver(); await post(same); await deliver();
    expect((await orders(secret)).orders).toHaveLength(1);
    expect(sent).toHaveLength(1);
  });
  it("存好后没排上推送，重试时补推", async () => {
    const { post } = await connect(); await post(notice());
    env.JOBS = { ...env.JOBS, sendBatch: async () => { throw new Error("down"); } } as any;
    const failed = await deliver();
    expect(failed).toHaveLength(1);
    env.JOBS = fakeQueue("gofollow-jobs"); queued = failed; await deliver();
    expect(sent).toHaveLength(1);
  });
  it("别的 App 的通知不入库，并提示填错了", async () => {
    const { secret, post } = await connect();
    await post(notice("DID_RENEW", { data: { bundleId: "com.other" } }));
    await post(notice("DID_RENEW", { data: { appAppleId: 42 } }));
    await deliver();
    expect((await orders(secret)).orders).toEqual([]);
    expect((await status(secret)).problem).toBe("bundleMismatch");
    await post(notice()); await deliver();
    expect((await status(secret)).problem).toBeNull();
  });
  it("伪造的和太旧的都不入库，也不重试", async () => {
    const { secret, hook, post } = await connect();
    expect((await call("POST", hook, { signedPayload: "a.b.c" })).status).toBe(200);
    await post(notice("DID_RENEW", { signedDate: Date.now() - 8 * 86_400_000 }));
    expect(await deliver()).toEqual([]);
    expect((await orders(secret)).orders).toEqual([]);
  });
  it("程序自己出错时重试，不当成伪造的丢掉", async () => {
    const { post } = await connect(); await post(notice());
    env.TEST_ROOT = "AAAA";
    expect(await deliver()).toHaveLength(1);
  });
  it("没有交易的通知也能处理", async () => {
    const { secret, hook } = await connect(), test = notice("TEST");
    delete (test.data as any).signedTransactionInfo;
    await call("POST", hook, { signedPayload: jws(test) });
    await call("POST", hook, { signedPayload: jws({ ...notice("NEW_TYPE"), data: undefined, summary: { bundleId: BUNDLE, environment: "Production" } }) });
    await deliver();
    expect((await orders(secret)).orders.map((order: any) => order.kind)).toEqual(["test", "other"]);
    expect(sent).toHaveLength(1);
  });
  it("排不进队列时报错，让 Apple 重发", async () => {
    const { post } = await connect();
    env.JOBS = { send: async () => { throw new Error("down"); } } as any;
    expect((await post(notice())).status).toBe(500);
  });
  it("拒绝不认识的网址、太大的和格式不对的内容", async () => {
    const { hook } = await connect();
    expect((await call("POST", `/hook/${"x".repeat(32)}`, "{}")).status).toBe(404);
    expect((await call("POST", hook, "{")).status).toBe(400);
    expect((await call("POST", hook, "null")).status).toBe(400);
    expect((await call("POST", hook, JSON.stringify({ signedPayload: "x".repeat(100_001) }))).status).toBe(413);
    expect((await call("GET", hook)).status).toBe(405);
  });
  it("分页不漏不重", async () => {
    const { secret } = await connect({ device: null });
    const { id } = (await base.DB.prepare("SELECT id FROM hubs").first<{ id: number }>())!;
    await base.DB.prepare(`WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 250)
      INSERT INTO events (hub_id, apple_id, uuid, kind, type, sandbox, happened_at, received_at) SELECT ?, ?, i, 'renew', 'DID_RENEW', 0, i, i FROM n`).bind(id, APP).run();
    const first = await orders(secret), second = await orders(secret, `?after=${first.next}`);
    expect([first.orders.length, first.hasMore, second.orders.length, second.hasMore]).toEqual([200, true, 50, false]);
    expect((await orders(secret, `?after=${second.next}`)).next).toBe(second.next);
    // 按时间取也照样分页；升级前存下的订单，新字段是 null
    const recent = await orders(secret, "?since=11"), rest = await orders(secret, `?since=11&after=${recent.next}`);
    expect([recent.orders.length, recent.hasMore, recent.orders[0].date, rest.orders.length, rest.hasMore]).toEqual([200, true, 11, 40, false]);
    expect(first.orders[0]).toMatchObject({ originalTransactionID: null, revocationReason: null, consumptionRequestReason: null, gracePeriodExpiresDate: null });
  });
  it("30 天后删除", async () => {
    const { secret, post } = await connect(); await post(notice()); await deliver();
    await worker.scheduled!({} as any, env, {} as any);
    expect((await orders(secret)).orders).toHaveLength(1);
    await base.DB.prepare("UPDATE events SET received_at = 0").run();
    await worker.scheduled!({} as any, env, {} as any);
    expect((await orders(secret)).orders).toEqual([]);
  });
});

describe("种类", () => {
  it.each([
    ["ONE_TIME_CHARGE", undefined, {}, "purchase"], ["SUBSCRIBED", "INITIAL_BUY", {}, "subscribe"],
    ["SUBSCRIBED", "INITIAL_BUY", { offerDiscountType: "FREE_TRIAL" }, "trial"], ["SUBSCRIBED", "INITIAL_BUY", { inAppOwnershipType: "FAMILY_SHARED" }, "shared"],
    ["DID_CHANGE_RENEWAL_PREF", "UPGRADE", {}, "upgrade"], ["DID_CHANGE_RENEWAL_PREF", "DOWNGRADE", {}, "other"],
    ["DID_CHANGE_RENEWAL_STATUS", "AUTO_RENEW_DISABLED", {}, "cancel"], ["DID_CHANGE_RENEWAL_STATUS", "AUTO_RENEW_ENABLED", {}, "other"],
    ["DID_FAIL_TO_RENEW", undefined, {}, "billing"], ["REFUND", undefined, {}, "refund"], ["CONSUMPTION_REQUEST", undefined, {}, "refundRequest"], ["REFUND_DECLINED", undefined, {}, "refundDeclined"], ["新类型", undefined, {}, "other"],
  ])("%s %s %j → %s", (notificationType, subtype, transaction, kind) => { expect(kindOf({ notificationType, subtype } as any, transaction)).toBe(kind); });
});

describe("推送", () => {
  it("只推选了的种类", async () => {
    const { post } = await connect({ device: { kinds: ["refund"] } });
    await post(notice()); await post(notice("REFUND")); await deliver();
    expect(sent.map((push) => push.body.aps.alert.body)).toEqual(["pro.monthly · -$2.99 · United States"]);
  });
  it("隐藏金额时，推送里完全没有金额", async () => {
    const { post } = await connect({ device: { hidesAmount: true } });
    await post(notice()); await deliver();
    expect(JSON.stringify(sent[0]!.body)).not.toMatch(/2\.99|2990|USD"/);
  });
  it("扣费失败不显示金额", async () => {
    const { post } = await connect(); await post(notice("DID_FAIL_TO_RENEW")); await deliver();
    expect(sent[0]!.body.aps.alert.body).toBe("pro.monthly · United States");
  });
  it("设备失效就删掉，不再重试", async () => {
    const { post } = await connect(); answer = () => Response.json({ reason: "Unregistered" }, { status: 410 });
    await post(notice()); expect(await deliver()).toEqual([]);
    expect(await base.DB.prepare("SELECT COUNT(*) AS n FROM devices").first("n")).toBe(0);
  });
  it("APNs 出错时重试，内容有误时放弃", async () => {
    const { post } = await connect(); answer = () => Response.json({ reason: "ServiceUnavailable" }, { status: 503 });
    await post(notice()); expect(await deliver()).toHaveLength(1);
    answer = () => Response.json({ reason: "BadTopic" }, { status: 400 });
    await post(notice()); expect(await deliver()).toEqual([]);
  });
  it("令牌 40 分钟内共用一个", async () => {
    const { post } = await connect(); await post(notice()); await post(notice()); await deliver();
    expect(sent[0]!.headers.get("authorization")).toBe(sent[1]!.headers.get("authorization"));
    await base.DB.prepare("UPDATE provider_token SET issued_at = issued_at - 2460000").run();
    await post(notice()); await deliver();
    expect(sent[2]!.headers.get("authorization")).not.toBe(sent[0]!.headers.get("authorization"));
  });
  it("换了密钥，马上改用新令牌", async () => {
    const { post } = await connect(); await post(notice()); await deliver();
    env.APNS_KEY_ID = "NEWKEY4567"; await post(notice()); await deliver();
    expect(Buffer.from(sent[1]!.headers.get("authorization")!.slice(7).split(".")[0]!, "base64url").toString()).toContain("NEWKEY4567");
  });
  it("免打扰按当地时间算，可以跨零点", () => {
    const at = Date.parse("2026-12-23T15:30:00Z"); // 上海 23:30
    expect(quiet({ quiet_from: 1380, quiet_to: 480, timezone: "Asia/Shanghai" }, at)).toBe(true);
    expect(quiet({ quiet_from: 1380, quiet_to: 480, timezone: "UTC" }, at)).toBe(false);
    expect(quiet({ quiet_from: null, quiet_to: null, timezone: "UTC" }, at)).toBe(false);
  });
  it("测试推送返回 APNs 的答复", async () => {
    const { secret } = await connect();
    expect(await (await call("POST", `/v1/devices/${TOKEN}/test`, undefined, secret)).json()).toEqual({ sent: true });
    answer = () => Response.json({ reason: "BadDeviceToken" }, { status: 400 });
    expect(await (await call("POST", `/v1/devices/${TOKEN}/test`, undefined, secret)).json()).toEqual({ sent: false, reason: "BadDeviceToken" });
  });
});

describe("转发", () => {
  const url = "https://api.revenuecat.com/v1/hook";
  it("原文一字不改", async () => {
    const { hook } = await connect({ forwardURL: url, device: null }), body = `{ "signedPayload" : "${jws(notice())}" }`;
    await call("POST", hook, body); await deliver();
    expect(sent.map((item) => [item.url, item.body])).toEqual([[url, body]]);
  });
  it("旧版通知照样转发，并提示版本不对", async () => {
    const { secret, hook } = await connect({ forwardURL: url }); await call("POST", hook, { notification_type: "DID_RENEW" }); await deliver();
    expect(sent).toHaveLength(1);
    expect((await status(secret)).problem).toBe("version1");
  });
  it("对方出错时重试，恢复后清除提示", async () => {
    const { secret, post } = await connect({ forwardURL: url, device: null }); answer = () => new Response(null, { status: 500 });
    await post(notice()); const failed = await deliver();
    expect(failed).toHaveLength(1);
    expect((await status(secret)).forwardFailedAt).toBeGreaterThan(0);
    answer = () => new Response(null, { status: 200 }); queued = failed; await deliver();
    expect((await status(secret)).forwardFailedAt).toBeNull();
  });
  it("重试总时长不超过免费版 24 小时的保留期", () => {
    const total = Array.from({ length: 11 }, (_, index) => retryDelay(index + 1)).reduce((sum, value) => sum + value);
    expect(total).toBeGreaterThan(18 * 3600); expect(total).toBeLessThan(23 * 3600);
  });
  it.each(["http://a.com", "https://localhost/x", "https://10.0.0.1/x", "https://[::1]/", "https://u:p@a.com/", "https://hub.test/hook/x", "abc", 5])("拒绝转发到 %s", async (forwardURL) => {
    const { secret } = await (await call("POST", "/v1/hubs")).json<{ secret: string }>();
    expect((await call("PUT", `/v1/apps/${APP}`, { bundleID: BUNDLE, forwardURL }, secret)).status).toBe(400);
  });
});

describe("自己部署的服务器", () => {
  it("没有密钥时经中转推送，中转再交给 APNs", async () => {
    const { post } = await connect(), official = env;
    env = { ...env, APNS_KEY: undefined };
    const direct = vi.mocked(fetch).getMockImplementation()!;
    vi.mocked(fetch).mockImplementation(async (input, init) => String(input).startsWith(env.PUSH_RELAY)
      ? await worker.fetch!(new Request(String(input), init as any) as any, official, {} as any) as any : direct(input, init));
    await post(notice()); expect(await deliver()).toEqual([]);
    expect(sent.map((push) => push.url)).toEqual([`https://api.push.apple.com/3/device/${TOKEN}`]);
    answer = () => Response.json({ reason: "Unregistered" }, { status: 410 });
    await post(notice()); await deliver();
    expect(await base.DB.prepare("SELECT COUNT(*) AS n FROM devices").first("n")).toBe(0);
  });
  it("中转不替人发别的内容，自己没有密钥时也不再往外转", async () => {
    const push = (body: unknown) => call("POST", `/push/${TOKEN}`, body);
    const good = { environment: "sandbox", collapseID: "x", payload: { aps: { alert: { "title-loc-key": "push.title.test" } } } };
    expect((await push(good)).status).toBe(200);
    for (const bad of [{}, null, { ...good, collapseID: "a\nb" }, { ...good, environment: "x" }, { ...good, payload: { aps: { alert: { title: "中奖了" } } } }]) expect((await push(bad)).status).toBe(400);
    env.APNS_KEY = undefined;
    expect((await push(good)).status).toBe(503);
    expect(sent).toHaveLength(1);
  });
  it("没提转发地址时保留原来的", async () => {
    const { secret } = await connect({ forwardURL: "https://a.com/x" }), save = (body: object) => call("PUT", `/v1/apps/${APP}`, { bundleID: BUNDLE, ...body }, secret);
    await save({}); expect((await status(secret)).forwardURL).toBe("https://a.com/x");
    await save({ forwardURL: null }); expect((await status(secret)).forwardURL).toBeNull();
  });
  it("最近几条从新到旧", async () => {
    const { secret, post } = await connect(); await post(notice()); await post(notice("REFUND")); await deliver();
    expect((await orders(secret, "?latest=1")).orders.map((order: any) => order.kind)).toEqual(["refund"]);
  });
});

describe("接口", () => {
  it("没有口令或口令不对都不行", async () => {
    await connect();
    expect((await call("GET", "/v1/hub")).status).toBe(401);
    expect((await call("GET", "/v1/orders", undefined, "x".repeat(43))).status).toBe(401);
  });
  it("看不到别人的数据，也改不了", async () => {
    const mine = await connect(); await mine.post(notice()); await deliver();
    const { secret } = await (await call("POST", "/v1/hubs")).json<{ secret: string }>();
    expect((await orders(secret)).orders).toEqual([]);
    expect((await call("POST", `/v1/apps/${APP}/reset`, undefined, secret)).status).toBe(404);
    await call("DELETE", `/v1/apps/${APP}`, undefined, secret); await call("DELETE", `/v1/devices/${TOKEN}`, undefined, secret);
    expect(await status(mine.secret)).toBeTruthy();
    expect(await base.DB.prepare("SELECT COUNT(*) AS n FROM devices").first("n")).toBe(1);
  });
  it("再次保存时网址不变，重置后旧网址失效", async () => {
    const { secret, hook } = await connect();
    const again = await (await call("PUT", `/v1/apps/${APP}`, { bundleID: BUNDLE }, secret)).json<any>();
    expect(new URL(again.hookURL).pathname).toBe(hook);
    await call("POST", `/v1/apps/${APP}/reset`, undefined, secret);
    expect((await call("POST", hook, "{}")).status).toBe(404);
  });
  it("一键删除不留任何数据", async () => {
    const { secret, post } = await connect(); await post(notice()); await deliver();
    expect((await call("DELETE", "/v1/hub", undefined, secret)).status).toBe(204);
    for (const table of ["hubs", "apps", "devices", "events"]) expect(await base.DB.prepare(`SELECT COUNT(*) AS n FROM ${table}`).first("n")).toBe(0);
    expect((await call("GET", "/v1/hub", undefined, secret)).status).toBe(401);
  });
  it("请求太频繁时拒绝", async () => {
    env.LIMITER = { limit: async () => ({ success: false }) } as RateLimit;
    expect((await call("POST", "/v1/hubs")).status).toBe(429);
  });
  it.each([{ environment: "x" }, { kinds: ["nope"] }, { locale: "!!" }, { timezone: "Mars/Base" }, { quietFrom: 10 }, { quietFrom: 10, quietTo: 1440 }])("拒绝不对的设备设置 %j", async (device) => {
    const { secret } = await connect({ device: null });
    expect((await call("PUT", `/v1/devices/${TOKEN}`, { environment: "production", ...device }, secret)).status).toBe(400);
  });
});
