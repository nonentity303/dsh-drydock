// test-backup-detect.mjs —— 1.2.0 E3：备份能力探测与外部快照联动（离线、注入式）
// 用法：node test/test-backup-detect.mjs
//
// 覆盖施工方案 §3.7.5 的三条验收：
//   1) 无备份目录时：显示「未安装」、零报错、零 spawn；
//   2) 造假 marker 目录（rescue.mjs + auto.json）→ 探测命中、ageHours 正确；
//   3) 假 rescue.mjs 调用参数可观测；非 0 退出码不阻断主流程、回执含原因。

import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	BACKUP_DETECT_SCHEMA,
	backupDirCandidates,
	defaultBackupDirCandidates,
	detectBackupCapability,
	externalSnapshotCommand,
	probeBackupDir,
	runExternalSnapshot
} from "../lib/backup-detect.mjs";

const root = mkdtempSync(join(tmpdir(), "drydock-backup-detect-"));
let failed = 0;
let total = 0;
function check(name, fn) {
	total += 1;
	try {
		const detail = fn();
		console.log(`PASS ${name}${detail ? ` — ${detail}` : ""}`);
	} catch (error) {
		failed += 1;
		console.error(`FAIL ${name}\n     原因：${error instanceof Error ? error.message : String(error)}`);
	}
}
function assert(cond, message) {
	if (!cond) throw new Error(message);
}
function makeDir(name) {
	const dir = join(root, name);
	mkdirSync(dir, { recursive: true });
	return dir;
}
const NOW = Date.parse("2026-12-07T12:00:00Z");

try {
	check("E3-01 无备份目录：未安装、零报错、candidates 非空", () => {
		const result = detectBackupCapability({ env: {}, homeDir: join(root, "empty-home"), platform: "linux", now: () => NOW });
		assert(result.schema === BACKUP_DETECT_SCHEMA, `schema 应为 ${BACKUP_DETECT_SCHEMA}`);
		assert(result.detected === false, "不存在时 detected 必须为 false");
		assert(result.dir === null, "不存在时 dir 必须为 null");
		assert(Array.isArray(result.candidates) && result.candidates.length > 0, "candidates 必须非空");
		assert(result.candidates.every((item) => item.detected === false), "所有候选都必须 detected=false");
		return `${result.candidates.length} 个候选均未命中`;
	});

	check("E3-02 假 marker（rescue.mjs + auto.json）：命中且 ageHours 正确", () => {
		const dir = makeDir("backup-a");
		writeFileSync(join(dir, "rescue.mjs"), "// fake rescue\n");
		writeFileSync(join(dir, "auto.json"), JSON.stringify({ lastAutoAt: "2026-12-07T10:00:00Z", hours: 12 }));
		const result = detectBackupCapability({ env: { DSH_BACKUP_DIR: dir }, homeDir: join(root, "empty-home"), platform: "linux", now: () => NOW });
		assert(result.detected === true, "应命中");
		assert(result.dir === dir, `dir 应等于 ${dir}`);
		assert(result.lastArchiveAt === "2026-12-07T10:00:00.000Z", `lastArchiveAt 不对：${result.lastArchiveAt}`);
		assert(result.ageHours === 2, `ageHours 应为 2（10:00 → 12:00），实得 ${result.ageHours}`);
		assert(result.scheduleHours === 12, `scheduleHours 应为 12，实得 ${result.scheduleHours}`);
		return `dir=${result.dir.split(/[\\/]/).pop()} age=${result.ageHours}h every=${result.scheduleHours}h`;
	});

	check("E3-02b DSH_BACKUP_DIR 优先于默认候选", () => {
		const dir = makeDir("backup-a");
		const candidates = backupDirCandidates({ env: { DSH_BACKUP_DIR: dir }, homeDir: join(root, "empty-home"), platform: "linux" });
		assert(candidates[0] === dir, `首个候选应为 DSH_BACKUP_DIR，实得 ${candidates[0]}`);
		assert(new Set(candidates).size === candidates.length, "候选必须去重");
		return `${candidates.length} 个候选（首位为环境变量）`;
	});

	check("E3-03 只有 rescue.mjs：不命中并给出原因", () => {
		const dir = makeDir("backup-b");
		writeFileSync(join(dir, "rescue.mjs"), "// fake\n");
		const probe = probeBackupDir(dir, { now: () => NOW });
		assert(probe.rescue === true && probe.detected === false, "只有 rescue.mjs 不能判定为有备份能力");
		assert(/auto\.json/.test(probe.reason ?? ""), `reason 应提到 auto.json：${probe.reason}`);
		return probe.reason;
	});

	check("E3-04 无 auto.json 时用最新 *.tar.gz.sha256 的 mtime 判新鲜度", () => {
		const dir = makeDir("backup-c");
		writeFileSync(join(dir, "rescue.mjs"), "// fake\n");
		const archive = join(dir, "dsh-backup-20261207.tar.gz.sha256");
		writeFileSync(archive, "deadbeef  dsh-backup.tar.gz\n");
		// 时钟取「归档 mtime + 1 小时」，避免测试机器真实时间与固定 NOW 不一致造成假失败
		const clock = () => statSync(archive).mtimeMs + 3_600_000;
		const result = probeBackupDir(dir, { now: clock });
		assert(result.detected === true, "有归档清单也应算探测命中");
		assert(result.auto === false && result.archives === 1, "应识别 1 份归档清单");
		assert(result.ageHours === 1, `ageHours 应为 1，实得 ${result.ageHours}`);
		return `archives=1 age=${result.ageHours}h`;
	});

	check("E3-05 externalSnapshotCommand：有 rescue.mjs 才给命令", () => {
		const dir = makeDir("backup-a");
		const command = externalSnapshotCommand({ dir });
		assert(command !== null, "应给出命令");
		assert(command.args[0] === join(dir, "rescue.mjs"), "args[0] 应为 rescue.mjs 绝对路径");
		assert(command.args[1] === "--snapshot", "args[1] 应为 --snapshot");
		assert(externalSnapshotCommand({ dir: makeDir("backup-empty") }) === null, "缺 rescue.mjs 必须返回 null");
		return command.args.slice(1).join(" ");
	});

	check("E3-06 未探测到备份能力：跳过且不调用执行器（零 spawn）", () => {
		let calls = 0;
		const result = runExternalSnapshot({ detect: { detected: false, dir: null }, run: () => { calls += 1; return { status: 0 }; }, now: () => NOW });
		assert(result.skipped === true && result.code === "not-detected", "应 skipped/not-detected");
		assert(calls === 0, "未命中时绝不能调用执行器");
		return result.message;
	});

	check("E3-07 假 rescue.mjs 收到 --snapshot，退出码 0 → 快照成功", () => {
		const dir = makeDir("backup-a");
		const seen = [];
		const result = runExternalSnapshot({
			detect: { detected: true, dir },
			run: (cmd, args) => { seen.push({ cmd, args }); return { status: 0, stdout: "snapshot done\n" }; },
			now: () => NOW
		});
		assert(result.ok === true && result.code === "snapshot-ok", `应 snapshot-ok，实得 ${result.code}`);
		assert(seen.length === 1 && seen[0].args.includes("--snapshot"), "必须以 --snapshot 调用一次");
		return "exit 0";
	});

	check("E3-08 外部快照非 0 退出：不阻断，回执含退出码与原因", () => {
		const dir = makeDir("backup-a");
		const result = runExternalSnapshot({
			detect: { detected: true, dir },
			run: () => ({ status: 3, stderr: "权限不足：无法写入目标目录\n" }),
			now: () => NOW
		});
		assert(result.ok === false, "非 0 退出应 ok=false");
		assert(result.code === "snapshot-failed", `code 应为 snapshot-failed，实得 ${result.code}`);
		assert(result.exitCode === 3, `exitCode 应为 3，实得 ${result.exitCode}`);
		assert(result.message.includes("3"), `message 应包含退出码：${result.message}`);
		assert(result.message.includes("权限不足"), "message 应带 stderr 尾段");
		return result.message;
	});

	check("E3-09 执行器抛错：返回 spawn-error，不向上抛", () => {
		const dir = makeDir("backup-a");
		const result = runExternalSnapshot({
			detect: { detected: true, dir },
			run: () => { throw new Error("spawn EPERM"); },
			now: () => NOW
		});
		assert(result.ok === false && result.code === "spawn-error", `应 spawn-error，实得 ${result.code}`);
		assert(result.message.includes("EPERM"), "message 应带原始错误");
		return result.code;
	});

	check("E3-10 探测结果不含凭据/归档内容（只读口径）", () => {
		const dir = makeDir("backup-d");
		writeFileSync(join(dir, "rescue.mjs"), "// fake\n");
		writeFileSync(join(dir, "auto.json"), JSON.stringify({ lastAutoAt: "2026-12-07T09:30:00Z", hours: 12, token: "sk-should-not-leak" }));
		writeFileSync(join(dir, "dsh-backup-20261207.tar.gz"), "BINARY-ARCHIVE-CONTENT");
		const result = detectBackupCapability({ env: { DSH_BACKUP_DIR: dir }, homeDir: join(root, "empty-home"), platform: "linux", now: () => NOW });
		const text = JSON.stringify(result);
		assert(!text.includes("sk-should-not-leak"), "探测结果不得带出 auto.json 里的凭据字段");
		assert(!text.includes("BINARY-ARCHIVE-CONTENT"), "探测结果不得读取归档内容");
		assert(result.candidates.length > 0, "candidates 应保留");
		return "0 敏感字节";
	});

	check("E3-11 默认候选目录形状（home 展开、Windows 额外盘符）", () => {
		const linux = defaultBackupDirCandidates({ homeDir: "C:\\Users\\u", platform: "linux" });
		assert(linux.length >= 3, "至少 3 个默认候选");
		assert(linux.every((dir) => dir.startsWith("C:\\Users\\u")), "默认候选必须落在 home 下");
		const win = defaultBackupDirCandidates({ homeDir: "C:\\Users\\u", platform: "win32" });
		assert(win.length > linux.length, "Windows 应额外给盘符候选");
		return `linux=${linux.length} win=${win.length}`;
	});

	// ── E4：救援页「数据恢复（外部备份）」区块 + 拉起接口（只拉起，不代理） ──────────────
	const { rescuePageHtml, handleApi } = await import("../bin/rescue-daemon.mjs");
	const backupInfo = { detected: true, dir: "E:\\DSH-Backups", lastArchiveAt: "2026-12-07T10:00:00.000Z", ageHours: 2, scheduleHours: 12 };

	check("E4-01 无 marker 时救援页不渲染恢复区块", () => {
		const html = rescuePageHtml({});
		assert(!html.includes("数据恢复（外部备份）"), "无探测结果时不得渲染恢复区块");
		const htmlNull = rescuePageHtml({ backup: { detected: false } });
		assert(!htmlNull.includes("数据恢复（外部备份）"), "detected=false 时不得渲染恢复区块");
		return "区块不渲染";
	});

	check("E4-02 有 marker 时救援页渲染目录/最近备份/按钮", () => {
		const html = rescuePageHtml({ backup: backupInfo });
		assert(html.includes("数据恢复（外部备份）"), "应渲染恢复区块");
		assert(html.includes("E:\\DSH-Backups"), "应显示备份目录");
		assert(html.includes("2026-12-07T10:00:00.000Z"), "应显示最近备份时间");
		assert(html.includes("2 小时前"), "应显示新鲜度");
		assert(html.includes("每 12 小时自动"), "应显示周期");
		assert(html.includes("启动外部恢复程序"), "应有拉起按钮");
		assert(html.includes("不读取备份内容"), "应声明不读取备份内容");
		return "区块完整";
	});

	check("E4-03 演习模式下恢复区块按钮 disabled（服务端仍会 409）", () => {
		const html = rescuePageHtml({ preview: true, backup: backupInfo });
		assert(html.includes('name="dsh-preview"'), "演习页应有 preview meta");
		assert(/启动外部恢复程序<\/button>/.test(html), "按钮存在");
		assert(html.includes("disabled title=\"演习模式不拉起外部程序\""), "演习模式按钮必须 disabled");
		return "disabled 在位";
	});

	function fakeRes() {
		const state = { code: null, headers: null, body: "" };
		return {
			state,
			writeHead(code, headers) { state.code = code; state.headers = headers; },
			end(body) { state.body = body ?? ""; }
		};
	}
	async function callRestore(ctx) {
		const res = fakeRes();
		await handleApi("/api/backup-restore", "POST", { headers: {} }, res, new URL("http://127.0.0.1/api/backup-restore"), ctx);
		return { code: res.state.code, body: JSON.parse(res.state.body || "{}") };
	}

	check("E4-04 命中时 POST /api/backup-restore 只拉起一次、返回命令", async () => {
		const calls = [];
		const { code, body } = await callRestore({
			profile: "p", port: 1, backup: backupInfo,
			launchBackupRestore: ({ dir }) => { calls.push(dir); return { ok: true, command: `${dir}\\点我恢复.bat`, pid: 1234 }; }
		});
		assert(code === 200 && body.ok === true, `应 200/ok，实得 ${code}/${JSON.stringify(body)}`);
		assert(calls.length === 1 && calls[0] === backupInfo.dir, "必须以探测到的目录调用一次");
		assert(String(body.command).includes("点我恢复.bat"), "应回传命令");
		return body.command;
	});

	check("E4-05 未探测到备份：409 且不拉起任何程序", async () => {
		let calls = 0;
		const { code, body } = await callRestore({ profile: "p", port: 1, backup: null, launchBackupRestore: () => { calls += 1; return { ok: true }; } });
		assert(code === 409 && body.code === "backup-not-detected", `应 409/backup-not-detected，实得 ${code}/${JSON.stringify(body)}`);
		assert(calls === 0, "未探测到时不得调用拉起函数");
		return body.code;
	});

	check("E4-06 演习模式：不走拉起（409 preview-noop）", async () => {
		let calls = 0;
		const { code, body } = await callRestore({ profile: "p", port: 1, previewOnly: true, backup: backupInfo, launchBackupRestore: () => { calls += 1; return { ok: true }; } });
		assert(code === 409 && body.code === "preview-noop", `应 409/preview-noop，实得 ${code}/${JSON.stringify(body)}`);
		assert(calls === 0, "演习模式不得拉起程序");
		return body.code;
	});

	check("E4-07 拉起函数抛错：500 + 可读原因，不向上抛", async () => {
		const { code, body } = await callRestore({ profile: "p", port: 1, backup: backupInfo, launchBackupRestore: () => { throw new Error("spawn EPERM"); } });
		assert(code === 500 && body.ok === false, `应 500/ok=false，实得 ${code}/${JSON.stringify(body)}`);
		assert(body.message.includes("EPERM"), "原因应带原始错误");
		return body.message;
	});
} finally {
	try { rmSync(root, { recursive: true, force: true }); } catch { /* 清理失败不影响结论 */ }
}

console.log(`\n${failed === 0 ? "全部通过" : "测试失败"}：${total - failed}/${total} 项通过`);
process.exit(failed === 0 ? 0 : 1);
