export interface Env {
  DB: D1Database;
  JOBS: Queue<Job>;
  FORWARDS: Queue<Forward>;
  LIMITER: RateLimit;
  /** 中转推送时按设备限制次数 */
  PUSH_LIMITER: RateLimit;
  APNS_TOPIC: string;
  APNS_TEAM_ID: string;
  APNS_PRODUCTION: string;
  APNS_SANDBOX: string;
  /** 自己部署的服务器没有推送密钥，经这里转给 APNs */
  PUSH_RELAY: string;
  /** 推送密钥，用 wrangler secret 存。只有够追官方的服务器有 */
  APNS_KEY_ID?: string;
  APNS_KEY?: string;
  /** 只在测试时设置 */
  TEST_ROOT?: string;
}

export type Job =
  | { task: "notice"; hub: number; app: string; jws: string }
  | { task: "push"; event: number; device: string };

/** 转发地址放在消息里：用户关掉实时订单后，已经收下的仍会送到 */
export interface Forward { hub: number; app: string; url: string; body: string; type: string }

/** 约 1、2、4 分钟……最长 6 小时。11 次加起来约 20 小时，不超过免费版 24 小时的保留期 */
export function retryDelay(attempts: number): number {
  return Math.min(60 * 2 ** (attempts - 1), 6 * 3600);
}
