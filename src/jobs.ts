import { InvalidSignature, readNotification, readRenewal, readTransaction } from "./apple";
import { type Env, type Forward, type Job, retryDelay } from "./env";
import { kindOf } from "./kinds";
import { regionOf } from "./regions";
import { type Device, type EventRow, sendPush } from "./push";

/** Apple 最晚在约 6 天半后重发，更早签名的当作重放 */
const MAX_AGE = 7 * 86_400_000;

export async function handleJob(env: Env, message: Message<Job>): Promise<void> {
  const job = message.body;
  if (job.task === "notice") return receive(env, job);
  const row = await env.DB.prepare("SELECT e.*, a.name, d.* FROM events e JOIN apps a ON a.hub_id = e.hub_id AND a.apple_id = e.apple_id JOIN devices d ON d.hub_id = e.hub_id WHERE e.id = ? AND d.token = ?")
    .bind(job.event, job.device).first<EventRow & Device>();
  if (!row) return;
  const result = await sendPush(env, row, row);
  if (result.ok) return;
  console.warn("push", result.action, result.reason);
  if (result.action === "remove") await env.DB.prepare("DELETE FROM devices WHERE token = ?").bind(job.device).run();
  if (result.action === "retry") throw new Error(`push ${result.reason}`);
}

async function receive(env: Env, { hub, app, jws }: Extract<Job, { task: "notice" }>): Promise<void> {
  const now = Date.now();
  let notice;
  try {
    notice = readNotification(jws, env.TEST_ROOT);
  } catch (error) {
    if (!(error instanceof InvalidSignature)) throw error;
    console.warn("rejected", error.message);
    return;
  }
  if (notice.signedDate < now - MAX_AGE) return console.warn("rejected", "too old");

  const source = notice.data ?? notice.summary ?? notice.appData ?? notice.externalPurchaseToken ?? notice.unclaimInfo;
  const bundle = await env.DB.prepare("SELECT bundle_id FROM apps WHERE hub_id = ? AND apple_id = ?").bind(hub, app).first<string>("bundle_id");
  if (bundle === null) return;
  // 沙盒通知没有 App 编号，只能核对 Bundle ID
  if (source?.bundleId !== bundle || (source.appAppleId !== undefined && String(source.appAppleId) !== app)) {
    await env.DB.prepare("UPDATE apps SET problem = 'bundleMismatch' WHERE hub_id = ? AND apple_id = ?").bind(hub, app).run();
    return;
  }

  const transaction = readTransaction(notice), renewal = readRenewal(notice);
  const { environment } = source as { environment?: string };
  const kind = kindOf(notice, transaction);
  // 续订通知的购买时间就是扣款时间；退款看撤销时间；其余看通知签发时间
  const happened = kind === "refund" ? transaction?.revocationDate : ["purchase", "subscribe", "trial", "renew", "upgrade"].includes(kind) ? transaction?.purchaseDate : undefined;
  await env.DB.batch([
    env.DB.prepare(`INSERT OR IGNORE INTO events
      (hub_id, apple_id, uuid, kind, type, subtype, sandbox, product_id, transaction_id, bundle_transaction_id, price, currency, quantity, region, happened_at, received_at,
      original_transaction_id, revocation_reason, consumption_request_reason, grace_period_expires_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .bind(hub, app, notice.notificationUUID, kind, notice.notificationType, notice.subtype ?? null, environment?.toLowerCase() === "sandbox" ? 1 : 0,
        transaction?.productId ?? null, transaction?.transactionId ?? null, transaction?.bundleTransactionId ?? null, transaction?.price ?? null,
        transaction?.currency ?? null, transaction?.quantity ?? null, regionOf(transaction?.storefront), happened ?? notice.signedDate, now,
        text(transaction?.originalTransactionId), whole(transaction?.revocationReason), text(notice.data?.consumptionRequestReason), whole(renewal?.gracePeriodExpiresDate)),
    env.DB.prepare("UPDATE apps SET received_at = ?, problem = NULL WHERE hub_id = ? AND apple_id = ?").bind(now, hub, app),
  ]);
  const event = await env.DB.prepare("SELECT id, dispatched_at FROM events WHERE hub_id = ? AND apple_id = ? AND uuid = ?")
    .bind(hub, app, notice.notificationUUID).first<{ id: number; dispatched_at: number | null }>();
  // Apple 重发的，或上次处理到一半的：已经安排过推送就不再推
  if (!event || event.dispatched_at) return;
  const devices = await env.DB.prepare("SELECT token, kinds FROM devices WHERE hub_id = ?").bind(hub).all<{ token: string; kinds: string }>();
  const wanted = devices.results.filter((device) => kind === "test" || (JSON.parse(device.kinds) as string[]).includes(kind));
  if (wanted.length) await env.JOBS.sendBatch(wanted.map(({ token }) => ({ body: { task: "push", event: event.id, device: token } })));
  await env.DB.prepare("UPDATE events SET dispatched_at = ? WHERE id = ?").bind(now, event.id).run();
}

// 新加的字段只收类型对的，Apple 以后改了格式也不至于整条存不进去
const text = (value: unknown) => (typeof value === "string" ? value : null);
const whole = (value: unknown) => (Number.isSafeInteger(value) ? (value as number) : null);

/** 把 Apple 的原文一字不改地交给用户原来的服务器 */
export async function handleForward(env: Env, { body: job, attempts }: Message<Forward>): Promise<void> {
  let failure: string | undefined;
  try {
    const response = await fetch(job.url, { method: "POST", headers: { "content-type": job.type }, body: job.body, redirect: "manual", signal: AbortSignal.timeout(20_000) });
    await response.body?.cancel();
    // 和 Apple 的标准一样，200 到 206 才算收下
    if (response.status < 200 || response.status > 206) failure = `HTTP ${response.status}`;
  } catch (error) {
    failure = error instanceof Error ? error.message : "network";
  }
  if (failure || attempts > 1) {
    await env.DB.prepare("UPDATE apps SET forward_failed_at = ? WHERE hub_id = ? AND apple_id = ?").bind(failure ? Date.now() : null, job.hub, job.app).run();
  }
  if (failure) throw new Error(`forward ${failure}`);
}

export async function drain<T>(batch: MessageBatch<T>, handle: (message: Message<T>) => Promise<void>): Promise<void> {
  await Promise.all(batch.messages.map(async (message) => {
    try {
      await handle(message);
      message.ack();
    } catch (error) {
      console.error("retry", message.attempts, error instanceof Error ? error.message : error);
      message.retry({ delaySeconds: retryDelay(message.attempts) });
    }
  }));
}
