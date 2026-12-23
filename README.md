# GoFollow server

[中文](#中文) · [English](#english)

## 中文

[够追](https://w2ony.github.io/gofollow-site/zh-Hans/)的实时通知服务器。Apple 把新订单、续订和退款发给它，它推送到你的 iPhone。运行在你自己的 Cloudflare 账户里，免费版就够用。

### 安装

需要 Node.js 22 或更新的版本、Git 和一个 Cloudflare 账户。

```bash
git clone https://github.com/W2ONY/gofollow-server.git
cd gofollow-server
npm install
npm run setup
```

第一次运行会打开浏览器，让你登录 Cloudflare 并授权。最后显示的 `https://` 地址就是服务器地址，填进够追的“设置 › 实时通知”。

- **升级**：`git pull && npm install && npm run setup`。地址和数据都不变。
- **再装一台**：`npm run setup -- second`，不影响已有的那台。账户里已经有别的 `gofollow` 时也用这个办法。
- **提示要先注册 workers.dev 子域名**：打开 Cloudflare 后台的 Workers 页面，按提示起一个名字，再运行一次。
- **有不止一个 Cloudflare 账户**：`CLOUDFLARE_ACCOUNT_ID=<编号> npm run setup`。
- **有的网络打不开 workers.dev**：在 Cloudflare 后台给这个 Worker 绑定你自己的域名，再把新地址填进够追。

### 数据

- 不需要你的 Apple 密钥，也不需要推送密钥。
- 订单存在你自己的 D1 数据库里，30 天后删除。
- Apple 只允许够追自己的密钥给够追推送，所以推送内容（App 名称、商品、金额、地区）会经过 `PUSH_RELAY` 转交给 Apple。中转不记录、不保存。
- 免费版每天 10,000 次队列操作，大约能处理 1,000 单。

## English

The live notification server for [GoFollow](https://w2ony.github.io/gofollow-site/en/). Apple sends it new orders, renewals and refunds, and it pushes them to your iPhone. It runs in your own Cloudflare account, and the free plan is enough.

### Install

You need Node.js 22 or newer, Git and a Cloudflare account.

```bash
git clone https://github.com/W2ONY/gofollow-server.git
cd gofollow-server
npm install
npm run setup
```

The first run opens your browser so you can sign in to Cloudflare and authorize it. The `https://` address printed at the end is your server address. Enter it in GoFollow under Settings › Live notifications.

- **Update**: `git pull && npm install && npm run setup`. The address and your data stay the same.
- **Install a second server**: `npm run setup -- second`. This also helps if your account already has something else named `gofollow`.
- **Asked to register a workers.dev subdomain**: open Workers in the Cloudflare dashboard, pick a name, then run setup again.
- **More than one Cloudflare account**: `CLOUDFLARE_ACCOUNT_ID=<id> npm run setup`.
- **workers.dev is blocked on some networks**: add your own domain to the Worker in the Cloudflare dashboard and enter that address in GoFollow.

### Data

- It needs neither your Apple keys nor a push key.
- Orders are stored in your own D1 database and deleted after 30 days.
- Apple only accepts GoFollow’s own key for pushes to GoFollow, so the notification text (app name, product, amount, region) passes through `PUSH_RELAY` on its way to Apple. The relay doesn’t log or store it.
- The free plan includes 10,000 queue operations a day, enough for about 1,000 orders.

## 接口 / API

除了新建连接，都要带 `Authorization: Bearer <secret>`。出错时返回 `{ "error": "代码" }`。

| 请求                          | 作用                                                                                                                             |
| ----------------------------- | -------------------------------------------------------------------------------------------------------------------------------- |
| `POST /v1/hubs`               | 新建连接，返回 `secret`，只出现这一次                                                                                            |
| `GET /v1/hub`                 | 各 App 的网址、上次收到的时间、`problem`、转发是否失败                                                                           |
| `DELETE /v1/hub`              | 删除这个连接的全部数据                                                                                                           |
| `PUT /v1/apps/<Apple ID>`     | `{ bundleID, name?, forwardURL? }`，返回要填进后台的 `hookURL`。重复保存时网址不变；不传 `forwardURL` 保留原来的，传 `null` 才清除 |
| `POST /v1/apps/<id>/reset`    | 换一个网址，旧的立即失效                                                                                                         |
| `DELETE /v1/apps/<id>`        | 停用这个 App，并删除它的订单                                                                                                     |
| `PUT /v1/devices/<令牌>`      | `{ environment, locale, timezone, kinds?, hidesAmount?, quietFrom?, quietTo? }`。`environment` 是 `production` 或 `sandbox`       |
| `DELETE /v1/devices/<令牌>`   | 不再推送到这台手机                                                                                                               |
| `POST /v1/devices/<令牌>/test` | 发一条测试推送，返回 APNs 的答复                                                                                                |
| `GET /v1/orders?after=<id>`   | 从旧到新，每次最多 200 条。下次用返回的 `next`。改用 `?latest=<条数>` 时从新到旧 |
| `GET /`                       | `{ "service": "gofollow", "version": 1 }`，App 靠它认出够追的服务器。不用口令 |
| `POST /push/<令牌>`           | 替自建服务器转交推送。不用口令，每个令牌每分钟最多 60 次 |

`problem`：`version1` 表示后台选成了旧版通知，`bundleMismatch` 表示网址填到了别的 App。

推送标题用编号 `push.title.<种类>`（参数是 App 名称），由手机翻译；正文由服务器按手机的语言拼好“商品 · 金额 · 地区”。种类见 `src/kinds.ts`。

## 规则

- **金额只能当估算。** `price` 是用户支付价的千分之一单位，不是到手收入。Apple 要求不要用它对账，日报出来后以日报为准。
- **捆绑购买会按所含订阅各发一条。** 计单时用 `bundleTransactionID` 归到一起。
- **买断 App 的下载和免费下载没有通知。**
- **只存显示订单需要的字段，30 天后删除。** 不存通知原文；转发的原文只在队列里停留到送达。
- **重试约 20 小时**，之后放弃。漏掉的通知，Apple 可以查 180 天内的历史，但需要用户的内购密钥，这里没有做。
- 免费版每天 10,000 次队列操作。一单推送到一台手机约用 6 次，转发再加 3 次，所以每天约能处理 1,100 到 1,600 单。
