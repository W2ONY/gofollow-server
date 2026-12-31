-- 只加列：已有的订单保留，这几列为 NULL
-- 订阅第一笔交易的编号，同一份订阅的扣费失败和之后的续订靠它对上
ALTER TABLE events ADD COLUMN original_transaction_id TEXT;
-- Apple 给的退款原因：0 其他（如误买），1 App 有问题，2 升级到包含它的订阅套餐
ALTER TABLE events ADD COLUMN revocation_reason INTEGER;
-- 顾客申请退款时选的理由，只有 CONSUMPTION_REQUEST 带
ALTER TABLE events ADD COLUMN consumption_request_reason TEXT;
-- 宽限期到什么时候，只有处在宽限期里的订阅带
ALTER TABLE events ADD COLUMN grace_period_expires_at INTEGER;
