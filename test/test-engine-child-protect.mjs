#!/usr/bin/env node
/**
 * test-engine-child-protect.mjs — 1.3.0 真机事故回归（2026-12-24 15:39）：
 * 从 3081 重启引擎时，stopEngine 的树杀把 open-boot 启动器/守护也连坐结束
 * → 3081 消失、新引擎无人拉起、重启请求 ECONNRESET。
 * 断言：engineChildKillVerdict 只允许 kill「node 且命令行含 profile 路径」的子进程，
 * 且任何 open-boot.mjs 启动器/守护进程一律保护。只读、离线、不 spawn。
 */
import { engineChildKillVerdict } from "../lib/enginectl.mjs";

let checks = 0;
function ok(condition, message) {
	checks += 1;
	if (!condition) throw new Error(message);
}

const profile = "C:\\Users\\Nonentity303\\.dsh\\profiles\\web";
// 1) open-boot 守护（--supervise）即使命令行带 profile 路径也不得杀
{
	const v = engineChildKillVerdict({
		ProcessId: 17164,
		Name: "node.exe",
		CommandLine: `node "C:\\x\\dsh-drydock\\bin\\open-boot.mjs" --supervise --profile "C:\\Users\\Nonentity303\\.dsh\\profiles\\web" --port 3081`
	}, profile);
	ok(v.pid === 17164 && v.kill === false, "守护（open-boot --supervise）必须保护，不得随引擎结束");
	ok(/open-boot/.test(v.reason || ""), `守护被跳过时应说明是 open-boot（实际：${v.reason}）`);
}
// 2) open-boot 3081 网页入口（正向斜杠路径 + --port）
{
	const v = engineChildKillVerdict({
		ProcessId: 17796,
		Name: "node.exe",
		CommandLine: `node C:/proj/dsh-drydock/bin/open-boot.mjs --profile ${profile} --port 3081`
	}, profile);
	ok(v.kill === false, "3081 网页入口（open-boot）必须保护");
	ok(/open-boot/.test(v.reason || ""), "3081 入口被跳过时应说明是 open-boot");
}
// 3) 普通 node 子进程（命令行带 profile 路径）仍然要杀——树杀收敛的原有能力不能退化
{
	const v = engineChildKillVerdict({
		ProcessId: 10164,
		Name: "node.exe",
		CommandLine: `node "C:\\x\\dsh-subprocess-runner.mjs" --profile "C:\\Users\\Nonentity303\\.dsh\\profiles\\web"`
	}, profile);
	ok(v.kill === true, "node 且命令行含 profile 路径的普通子进程应可结束");
	ok(v.reason === null, "可杀的子进程 reason 应为 null");
}
// 4) 命令行不含 profile 路径的 node / 非 node 映像都不杀
{
	const a = engineChildKillVerdict({ ProcessId: 2001, Name: "node.exe", CommandLine: "node server.js --port 9999" }, profile);
	ok(a.kill === false && /profile/.test(a.reason || ""), "不含 profile 路径的 node 子进程应跳过");
	const b = engineChildKillVerdict({ ProcessId: 2002, Name: "cmd.exe", CommandLine: `cmd /c dsh web --profile ${profile}` }, profile);
	ok(b.kill === false && /node/.test(b.reason || ""), "非 node 映像（cmd.exe）应跳过");
}
// 5) 非法 pid 直接忽略
{
	const v = engineChildKillVerdict({ ProcessId: "abc", Name: "node.exe", CommandLine: "node x" }, profile);
	ok(v.pid === null && v.kill === false, "非法 pid 应返回 pid:null、kill:false");
}
// 6) 空/缺失 profileDir 时，inProfile 恒 false（不能因空字符串 whereas 匹配一切）
{
	const v = engineChildKillVerdict({ ProcessId: 3001, Name: "node.exe", CommandLine: "node x.mjs --profile " + profile }, "");
	ok(v.kill === false, "profileDir 为空时不应 kill（空串不得匹配一切）");
}

console.log(`ENGINE CHILD PROTECT OK: ${checks} checks`);
