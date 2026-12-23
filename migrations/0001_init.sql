-- 一台手机上的一份连接。没有账号，凭口令访问，这里只存口令的哈希
CREATE TABLE hubs (
  id INTEGER PRIMARY KEY,
  secret_hash TEXT NOT NULL UNIQUE,
  created_at INTEGER NOT NULL
);

CREATE TABLE apps (
  hub_id INTEGER NOT NULL REFERENCES hubs(id) ON DELETE CASCADE,
  apple_id TEXT NOT NULL,
  bundle_id TEXT NOT NULL,
  -- 专属通知网址里的随机部分
  hook TEXT NOT NULL UNIQUE,
  forward_url TEXT,
  received_at INTEGER,
  -- version1：填成了旧版通知；bundleMismatch：网址填到了别的 App
  problem TEXT,
  forward_failed_at INTEGER,
  PRIMARY KEY (hub_id, apple_id)
) WITHOUT ROWID;

CREATE TABLE devices (
  token TEXT PRIMARY KEY,
  hub_id INTEGER NOT NULL REFERENCES hubs(id) ON DELETE CASCADE,
  environment TEXT NOT NULL,
  locale TEXT NOT NULL,
  kinds TEXT NOT NULL,
  hides_amount INTEGER NOT NULL,
  -- 免打扰的起止，从零点算起的分钟数
  quiet_from INTEGER,
  quiet_to INTEGER,
  timezone TEXT NOT NULL
) WITHOUT ROWID;
CREATE INDEX devices_hub ON devices(hub_id);

-- 只存显示订单需要的字段，30 天后删除
CREATE TABLE events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  hub_id INTEGER NOT NULL,
  apple_id TEXT NOT NULL,
  uuid TEXT NOT NULL,
  kind TEXT NOT NULL,
  type TEXT NOT NULL,
  subtype TEXT,
  sandbox INTEGER NOT NULL,
  product_id TEXT,
  transaction_id TEXT,
  -- 一次捆绑购买会按所含订阅各发一条，靠它归到一起
  bundle_transaction_id TEXT,
  -- 用户支付价的千分之一单位，只能当估算
  price INTEGER,
  currency TEXT,
  quantity INTEGER,
  storefront TEXT,
  happened_at INTEGER NOT NULL,
  received_at INTEGER NOT NULL,
  dispatched_at INTEGER,
  UNIQUE (hub_id, apple_id, uuid),
  FOREIGN KEY (hub_id, apple_id) REFERENCES apps(hub_id, apple_id) ON DELETE CASCADE
);
CREATE INDEX events_received ON events(received_at);

-- APNs 限制换令牌的频率，所以全局共用一个
CREATE TABLE provider_token (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  token TEXT NOT NULL,
  issued_at INTEGER NOT NULL
);
