// W14（1.2.4）：市场安装预演 —— 宿主状态机（prepareMarketTarget → 隔离预演 → 通过才 commit）
// 纯本地测试：不碰外网/pnpm，用注入桩驱动生产方法路径。
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { PluginManagerPro } from "../lib/index.js";
import { TYPERT_REMOTE } from "../lib/remote.js";

let checks = 0;
const ok = (value, label) => {
	assert.ok(value, label);
	checks += 1;
};

const profileDir = mkdtempSync(join(tmpdir(), "pm-w14-"));
writeFileSync(join(profileDir, "package.json"), JSON.stringify({ name: "pm-w14-profile", private: true, dependencies: {} }, null, 2), "utf8");
const ctx = {
	loader: {
		ctx: { baseUrl: pathToFileURL(profileDir + "/").href },
		entries: () => [],
		resolve: () => undefined
	},
	on: () => {},
	inject: (servs, okCb, failCb) => { if (typeof failCb === "function") failCb(); },
	logger: { info: () => {} },
	reflect: { provide: () => {} }
};
const svc = new PluginManagerPro(ctx, { protectedEntries: [], settleTimeoutMs: 100, preheat: false });

// —— 1. 描述符：三个新 RPC 已在宿主 schema 里 ——
const descriptorNames = TYPERT_REMOTE.descriptors.map((d) => d.method);
for (const name of ["marketRehearse", "marketRehearseStatus", "marketCommitInstall"]) {
	ok(descriptorNames.includes(name), `descriptor exists: ${name}`);
}
const rehearseDescriptor = TYPERT_REMOTE.descriptors.find((d) => d.method === "marketRehearse");
ok(rehearseDescriptor.parameters.length === 1 && rehearseDescriptor.parameters[0].name === "target", "marketRehearse takes target");
ok(rehearseDescriptor.parameters[0].codec.schema.safeParse({ name: "x", npm: "x", url: "", version: "1.2.3" }).success === true, "marketTarget accepts version");
const statusDescriptor = TYPERT_REMOTE.descriptors.find((d) => d.method === "marketRehearseStatus");
ok(statusDescriptor.parameters.length === 1 && statusDescriptor.parameters[0].name === "key", "marketRehearseStatus takes key");
const commitDescriptor = TYPERT_REMOTE.descriptors.find((d) => d.method === "marketCommitInstall");
ok(commitDescriptor.parameters.length === 1 && commitDescriptor.parameters[0].name === "key", "marketCommitInstall takes key");

// —— 2. prepareMarketTarget 白名单校验（不需要网络的分支）——
const badEmpty = await svc.prepareMarketTarget({ name: "", npm: "", url: "" });
ok(badEmpty.ok === false && badEmpty.result.code === "unsupported-source", "prepare rejects empty target");
const badSource = await svc.prepareMarketTarget({ name: "x", npm: "", url: "https://example.com/x" });
ok(badSource.ok === false && badSource.result.code === "unsupported-source", "prepare rejects unsupported source");

// —— 3. 预演状态机：prepare → 隔离预演 → pass → commit 同一份制品 ——
const preparedCalls = [];
const commitCalls = [];
let bootSpec = null;
let bootTag = null;
let releaseBoot = null;
const fakePrepared = (target) => ({
	packageName: target.name,
	realName: target.name,
	method: "npm",
	version: "1.2.3",
	url: `https://registry.npmjs.org/${target.npm}`,
	sourceUrl: `https://registry.npmjs.org/${target.npm}`,
	installSpec: `${target.npm}@1.2.3`,
	artifactPath: null,
	stagedFiles: [],
	target
});
const boot = async (state, spec, opts, tag) => {
	bootSpec = spec;
	bootTag = tag;
	if (typeof releaseBoot === "function") await new Promise((resolve) => { releaseBoot = resolve; });
	else await new Promise((resolve) => setTimeout(resolve, 5));
	state.phase = "cleanup";
	state.state = "pass";
	state.ok = true;
	state.steps = [{ phase: "cleanup", ok: true, ms: 10 }];
};
svc.prepareMarketTarget = async (target) => {
	preparedCalls.push(target);
	return { ok: true, prepared: fakePrepared(target) };
};
svc.runShadowBootTest = boot;
svc.installPreparedMarketTarget = async (prepared) => {
	commitCalls.push(prepared);
	return { status: "installed", packageName: prepared.packageName, url: prepared.url, method: prepared.method, message: "installed ok" };
};
svc.cleanupPreparedMarketTarget = async () => {};

const start = await svc.marketRehearse({ name: "pkg-a", npm: "pkg-a", url: "" });
ok(typeof start.key === "string" && start.key !== "", "rehearse returns key");
await new Promise((resolve) => setTimeout(resolve, 30));
const statusA = await svc.marketRehearseStatus(start.key);
ok(statusA.state === "pass" && statusA.ok === true, "rehearsal reaches pass");
ok(statusA.packageName === "pkg-a" && statusA.method === "npm", "project carries packageName/method");
ok(bootSpec === "pkg-a@1.2.3", `full exact version pinned for rehearsal spec (got ${bootSpec})`);
ok(bootTag === "marketRehearse", `rehearse logs under marketRehearse (got ${bootTag})`);
ok(commitCalls.length === 0, "pass alone does not install");

const committed = await svc.marketCommitInstall(start.key);
ok(committed.status === "installed" && committed.packageName === "pkg-a" && committed.message === "installed ok", "commit installs same prepared artifact");
ok(commitCalls.length === 1 && commitCalls[0].installSpec === "pkg-a@1.2.3", "commit uses the rehearsed exact spec");
const second = await svc.marketCommitInstall(start.key);
ok(second.status === "failed" && second.code === "rehearsal-stale", "second commit rejected (prepared consumed)");
ok(commitCalls.length === 1, "no duplicate install");

// —— 4. 过期预演：status 判 stale 并清理，commit 拒绝 ——
let cleaned = 0;
svc.cleanupPreparedMarketTarget = async () => { cleaned += 1; };
bootSpec = null;
const startB = await svc.marketRehearse({ name: "pkg-b", npm: "pkg-b", url: "" });
await new Promise((resolve) => setTimeout(resolve, 30));
const stateB = svc.marketRehearsalStates.get(startB.key);
ok(stateB !== undefined && stateB.state === "pass", "pkg-b pass state exists");
stateB.expiresAt = new Date(Date.now() - 1).toISOString();
const statusB = await svc.marketRehearseStatus(startB.key);
ok(statusB.state === "fail" && statusB.code === "rehearsal-stale", "expired rehearsal reported stale");
ok(statusB.reason.includes("过期"), "stale reason explains re-rehearsal needed");
ok(cleaned >= 1, "expired rehearsal cleanup called");
const commitB = await svc.marketCommitInstall(startB.key);
ok(commitB.status === "failed" && commitB.code === "rehearsal-stale", "commit of expired rehearsal rejected");

// —— 5. 未知 key ——
const unknown = await svc.marketRehearseStatus("no-such-key");
ok(unknown.state === "fail" && unknown.code === "rehearsal-stale", "unknown key is stale/fail");

// —— 6. prepare 失败：直接 fail，不启动隔离预演，不 commit ——
let bootCalls = 0;
svc.runShadowBootTest = async () => { bootCalls += 1; };
svc.prepareMarketTarget = async (target) => ({
	ok: false,
	result: { status: "failed", code: "host-gate-refused", packageName: target.name, url: null, method: "npm", message: "宿主版本不兼容" }
});
const failStart = await svc.marketRehearse({ name: "pkg-d", npm: "pkg-d", url: "" });
ok(failStart.state === "fail" && failStart.ok === false, "prepare failure returns fail");
ok(failStart.code === "host-gate-refused" && failStart.reason === "宿主版本不兼容", "prepare failure carries code/message");
ok(failStart.key !== null && failStart.key !== "", "failed rehearsal still addressable by key");
ok(bootCalls === 0, "prepare failure skips isolated boot");
const failCommit = await svc.marketCommitInstall(failStart.key);
ok(failCommit.status === "failed" && failCommit.code === "rehearsal-stale", "failed rehearsal cannot be committed");

// —— 7. 隔离预演失败：fail 透传原因；超时归类 rehearsal-timeout ——
const failBootSvc = new PluginManagerPro(ctx, { protectedEntries: [], settleTimeoutMs: 100, preheat: false });
failBootSvc.prepareMarketTarget = async (target) => ({ ok: true, prepared: fakePrepared(target) });
failBootSvc.cleanupPreparedMarketTarget = async () => {};
failBootSvc.installPreparedMarketTarget = async () => { throw new Error("must not install"); };
failBootSvc.runShadowBootTest = async (state) => {
	await new Promise((resolve) => setTimeout(resolve, 5));
	state.phase = "start";
	state.state = "fail";
	state.ok = false;
	state.reason = "隔离环境启动失败";
	state.code = "rehearsal-failed";
};
const failR = await failBootSvc.marketRehearse({ name: "pkg-e", npm: "pkg-e", url: "" });
await new Promise((resolve) => setTimeout(resolve, 30));
const failStatus = await failBootSvc.marketRehearseStatus(failR.key);
ok(failStatus.state === "fail" && failStatus.reason === "隔离环境启动失败", "boot failure reason surfaced");
ok(failStatus.code === "rehearsal-failed", "boot failure code is rehearsal-failed");
const failCommit2 = await failBootSvc.marketCommitInstall(failR.key);
ok(failCommit2.status === "failed", "failed rehearsal commit rejected");

failBootSvc.runShadowBootTest = async (state) => {
	await new Promise((resolve) => setTimeout(resolve, 5));
	state.state = "fail";
	state.ok = false;
	state.reason = "预演超时（180s）";
	state.code = null;
};
const timeoutR = await failBootSvc.marketRehearse({ name: "pkg-t", npm: "pkg-t", url: "" });
await new Promise((resolve) => setTimeout(resolve, 30));
const timeoutStatus = await failBootSvc.marketRehearseStatus(timeoutR.key);
ok(timeoutStatus.state === "fail" && timeoutStatus.code === "rehearsal-timeout", "timeout classified as rehearsal-timeout");

// —— 8. 单飞：已有预演 running 时新请求返回 rehearsal-busy（key:null）——
const busySvc = new PluginManagerPro(ctx, { protectedEntries: [], settleTimeoutMs: 100, preheat: false });
busySvc.prepareMarketTarget = async (target) => ({ ok: true, prepared: fakePrepared(target) });
busySvc.cleanupPreparedMarketTarget = async () => {};
busySvc.runShadowBootTest = () => new Promise(() => {});
const running = await busySvc.marketRehearse({ name: "pkg-r", npm: "pkg-r", url: "" });
ok(running.state === "running" && typeof running.key === "string", "first rehearsal running");
const busy = await busySvc.marketRehearse({ name: "pkg-s", npm: "pkg-s", url: "" });
ok(busy.state === "fail" && busy.ok === false, "second rehearsal refused while running");
ok(busy.code === "rehearsal-busy" && busy.key === null, "busy response has key:null + rehearsal-busy");

rmSync(profileDir, { recursive: true, force: true });
console.log(`W14 MARKET REHEARSE OK: ${checks} checks`);
