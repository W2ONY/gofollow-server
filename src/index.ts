import { handleAPI } from "./api";
import type { Env, Forward, Job } from "./env";
import { drain, handleForward, handleJob } from "./jobs";
import { relay } from "./push";

/** 队列单条上限 128 KB，留出其他字段的位置 */
const MAX_BODY = 100_000;
const RETENTION = 30 * 86_400_000;

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    try {
      const hook = /^\/hook\/([\w-]{32})$/.exec(url.pathname)?.[1];
      if (hook) return request.method === "POST" ? await receive(request, env, hook) : new Response(null, { status: 405 });
      const device = /^\/push\/([0-9a-f]{64,200})$/.exec(url.pathname)?.[1];
      if (device && request.method === "POST") return await relay(request, env, device);
      if (url.pathname.startsWith("/v1/")) return await handleAPI(request, env, url);
      // 手机靠它认出这是够追的服务器
      return url.pathname === "/" ? Response.json({ service: "gofollow", version: 1 }) : new Response(null, { status: 404 });
    } catch (error) {
      console.error("request", error instanceof Error ? error.message : error);
      return Response.json({ error: "server" }, { status: 500 });
    }
  },

  async queue(batch, env) {
    if (batch.queue.startsWith("gofollow-forwards")) await drain(batch as MessageBatch<Forward>, (message) => handleForward(env, message));
    else await drain(batch as MessageBatch<Job>, (message) => handleJob(env, message));
  },

  async scheduled(_, env) {
    const now = Date.now();
    await env.DB.batch([
      env.DB.prepare("DELETE FROM events WHERE received_at < ?").bind(now - RETENTION),
      // 建了却没接入任何 App 的
      env.DB.prepare("DELETE FROM hubs WHERE created_at < ? AND NOT EXISTS (SELECT 1 FROM apps WHERE hub_id = hubs.id)").bind(now - RETENTION),
    ]);
  },
} satisfies ExportedHandler<Env, Job | Forward>;

/** 收下 Apple 的通知。排进队列后才回 200；没排进去就报错，让 Apple 稍后重发 */
async function receive(request: Request, env: Env, hook: string): Promise<Response> {
  const app = await env.DB.prepare("SELECT hub_id, apple_id, forward_url FROM apps WHERE hook = ?").bind(hook)
    .first<{ hub_id: number; apple_id: string; forward_url: string | null }>();
  if (!app) return new Response(null, { status: 404 });
  if (Number(request.headers.get("content-length")) > MAX_BODY) return new Response(null, { status: 413 });
  const body = await request.text();
  if (Buffer.byteLength(body) > MAX_BODY) return new Response(null, { status: 413 });

  let content: { signedPayload?: unknown; notification_type?: unknown } | null;
  try { content = JSON.parse(body); } catch { return new Response(null, { status: 400 }); }
  const jws = content?.signedPayload;
  const isVersion1 = typeof content?.notification_type === "string";
  if (typeof jws !== "string" && !isVersion1) return new Response(null, { status: 400 });

  const target = { hub: app.hub_id, app: app.apple_id };
  await Promise.all([
    // 转发不等我们核对签名，这边出错也不影响用户自己的服务
    app.forward_url ? env.FORWARDS.send({ ...target, url: app.forward_url, body, type: request.headers.get("content-type") ?? "application/json" }) : undefined,
    typeof jws === "string"
      ? env.JOBS.send({ task: "notice", ...target, jws })
      : env.DB.prepare("UPDATE apps SET problem = 'version1' WHERE hub_id = ? AND apple_id = ?").bind(app.hub_id, app.apple_id).run(),
  ]);
  return new Response(null, { status: 200 });
}
