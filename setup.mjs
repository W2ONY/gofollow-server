// 一条命令装好：建数据库和队列、建表、发布、确认能用。可以重复运行。
// One command: creates the database and queues, publishes the server and checks it. Safe to run again.
//
//   npm run setup              名称用 gofollow / named gofollow
//   npm run setup -- second    名称用 gofollow-second，不影响已有的那台 / leaves an existing server alone
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const root = import.meta.dirname;
const suffix = process.argv[2] ?? "";
if (suffix && !/^[a-z0-9]{1,20}$/.test(suffix)) stop("名称只能用小写字母和数字 / Use lowercase letters and digits only");
if (Number(process.versions.node.split(".")[0]) < 22) stop("需要 Node.js 22 或更新的版本 / Node.js 22 or newer is required");

const named = (base) => (suffix ? `${base}-${suffix}` : base);
const cli = join(root, "node_modules/wrangler/bin/wrangler.js");
const outputFile = join(mkdtempSync(join(tmpdir(), "gofollow-")), "wrangler.ndjson");

/** 直接显示给用户，需要时可以回答它的提问 */
function show(...args) {
  const { status } = spawnSync(process.execPath, [cli, ...args], { cwd: root, stdio: "inherit", env: { ...process.env, WRANGLER_HIDE_BANNER: "true", WRANGLER_OUTPUT_FILE_PATH: outputFile } });
  if (status !== 0) stop(`这一步没有成功 / This step failed: wrangler ${args.join(" ")}`);
}
/** 只取结果 */
function read(...args) {
  const { status, stdout, stderr } = spawnSync(process.execPath, [cli, ...args], { cwd: root, encoding: "utf8" });
  return { ok: status === 0, text: stdout, all: `${stdout}\n${stderr}` };
}
function step(text) { console.log(`\n▸ ${text}`); }
function stop(text) { console.error(`\n✗ ${text}`); process.exit(1); }
function check(result) {
  if (result.ok) return result;
  if (/more than one account/i.test(result.all)) stop(`${result.all.trim()}\n\n登录的账户不止一个，请选一个编号再运行 / More than one account. Pick an ID and run again:\nCLOUDFLARE_ACCOUNT_ID=<id> npm run setup`);
  stop(result.all.trim());
}

step("登录 Cloudflare / Sign in to Cloudflare");
if (/not authenticated/i.test(read("whoami").all)) show("login");

// 每次从模板生成配置，这样升级代码时不会和本地改动冲突
const config = join(root, "wrangler.jsonc");
const write = (id) => writeFileSync(config, readFileSync(join(root, "wrangler.template.jsonc"), "utf8")
  .replace('"name": "gofollow"', `"name": "${named("gofollow")}"`)
  .replace('"database_name": "gofollow"', `"database_name": "${named("gofollow")}"`)
  .replaceAll('"gofollow-jobs"', `"${named("gofollow-jobs")}"`)
  .replaceAll('"gofollow-forwards"', `"${named("gofollow-forwards")}"`)
  .replace("DATABASE_ID", id));
write("00000000-0000-0000-0000-000000000000");

step("数据库 / Database");
const find = () => JSON.parse(check(read("d1", "list", "--json")).text).find((db) => db.name === named("gofollow"))?.uuid;
let id = find();
if (!id) { check(read("d1", "create", named("gofollow"))); id = find(); }
if (!id) stop("数据库没有建成 / The database was not created");
write(id);
console.log(`  ${named("gofollow")} ✓`);

step("队列 / Queues");
for (const queue of [named("gofollow-jobs"), named("gofollow-forwards")]) {
  const made = read("queues", "create", queue);
  if (!made.ok && !/already (taken|exists)/i.test(made.all)) check(made);
  console.log(`  ${queue} ✓`);
}

step("建表 / Tables");
check(read("d1", "migrations", "apply", "DB", "--remote"));
console.log("  ✓");

step("发布 / Publish");
show("deploy");
const deployed = readFileSync(outputFile, "utf8").trim().split("\n").map((line) => JSON.parse(line)).findLast((line) => line.type === "deploy");
const address = deployed?.targets?.find((target) => target.startsWith("https://"));
if (!address) stop("已发布，但没有读到网址，请到 Cloudflare 后台的 Workers 里查看 / Published, but no URL was reported. Look it up under Workers in the Cloudflare dashboard");

step("确认能用 / Check");
// 新网址要等一会儿才能访问
for (let attempt = 1; ; attempt++) {
  const about = await fetch(address, { signal: AbortSignal.timeout(10_000) }).then((response) => response.json()).catch(() => null);
  if (about?.service === "gofollow") break;
  if (attempt === 20) stop(`网址暂时打不开，过几分钟再试 / Not reachable yet, try again in a few minutes:\n${address}`);
  await new Promise((resolve) => setTimeout(resolve, 3000));
}
console.log(`\n✓ 装好了。把这个地址填进够追 / Done. Enter this address in GoFollow:\n\n${address}\n`);
