-- 推送标题里显示的 App 名称
ALTER TABLE apps ADD COLUMN name TEXT NOT NULL DEFAULT 'App';
ALTER TABLE events RENAME COLUMN storefront TO region;
