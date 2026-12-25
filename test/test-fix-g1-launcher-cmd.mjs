#!/usr/bin/env node
/**
 * test-fix-g1-launcher-cmd.mjs — 1.2.5 G1/A-03 回归：dsh-launcher.cmd 不再被路径/pid 文件内容命令注入。
 *
 * 原问题（审计 A-03，P2）：bin/open-boot.mjs:3196/3197/3201/3203/3206/3207 生成的 dsh-launcher.cmd
 * 在 `if not exist ... echo ... %NODE% & endlocal` 里未加括号/引号展开 %NODE%/%BOOT%/%PIDFILE%/%LPID%，
 * 路径或 pid 文件里的 `& | < > ^` 可切断命令；LPID 直接被拼进 PowerShell 过滤器与 taskkill /PID。
 * 修复后：
 *   - 嵌入 cmd 的路径统一 % 双写（%%）+ 拒绝引号/换行；
 *   - 所有 `if ... echo ... & exit` 改成括号块 + 路径加引号；
 *   - LPID 先经 PowerShell 正则 `^[0-9]+$` 校验后才输出，非数字 → LPID 未定义 → 显式拒绝。
 *
 * 用法：node test/test-fix-g1-launcher-cmd.mjs
 * 退出码：0 = 全绿；1 = 有 FAIL。
 */
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ensureLauncherCmd } from "../bin/open-boot.mjs";

const failures = [];
let checks = 0;
const ok = (name, cond, detail = "") => {
	checks++;
	if (cond) { console.log(`[OK  ] ${name}${detail ? ` — ${detail}` : ""}`); return; }
	failures.push(`${name}${detail ? ` — ${detail}` : ""}`);
	console.error(`[FAIL] ${name}${detail ? ` — ${detail}` : ""}`);
};

const savedEnv = {
	DSH_HOME: process.env.DSH_HOME,
	DSH_PM_SCRIPTS_DIR: process.env.DSH_PM_SCRIPTS_DIR,
	DSH_PM_NO_SCRIPTS: process.env.DSH_PM_NO_SCRIPTS
};
const base = mkdtempSync(join(tmpdir(), "dsh-g1-launcher-"));
try {
	const home = join(base, "home-%TEMP%-space & x");
	const scripts = join(base, "scripts");
	const profile = join(base, "profile-%PATH%-space & x");
	mkdirSync(profile, { recursive: true });
	process.env.DSH_HOME = home;
	process.env.DSH_PM_SCRIPTS_DIR = scripts;
	delete process.env.DSH_PM_NO_SCRIPTS;

	const cmdPath = ensureLauncherCmd({ profile, port: 6543, cwd: base });
	ok("ensureLauncherCmd 生成成功并返回 .cmd 绝对路径", typeof cmdPath === "string" && existsSync(cmdPath), String(cmdPath));
	const text = readFileSync(cmdPath, "utf8");

	// ---------------------------------------------------------------- 1. % 双写（% 在批处理里还原成字面 %）
	console.log("== 1. 嵌入路径的 % 双写，不被 cmd 当变量/参数展开 ==");
	const escapedProfile = profile.replace(/%/g, "%%");
	ok("profile 中的 %PATH% 写成 %%PATH%%", text.includes(escapedProfile) && text.includes("%%PATH%%"), escapedProfile);
	ok("profile 里 %PATH% 只以 %%PATH%% 出现（没有单 % 残留）", !text.replaceAll("%%PATH%%", "").includes("%PATH%"));
	ok("DSH_HOME（LOGDIR 来源）里的 %TEMP% 也被双写", text.includes("%%TEMP%%"));
	ok("node/boot/profile/port/workdir/logdir/ps1 六个 set 行仍各自带引号", ["NODE", "BOOT", "PROFILE", "PORT", "WORKDIR", "LOGDIR", "PS1"].every((k) => new RegExp(`set "${k}=[^"]*"`).test(text)));

	// ---------------------------------------------------------------- 2. if 分支：括号块 + 引号
	console.log("== 2. if 分支改为括号块 + 引号（路径/pid 不再裸露在 echo 行） ==");
	const expectedLines = [
		'if not exist "%NODE%" (echo [dsh-launcher] node.exe missing: "%NODE%" & endlocal & exit /b 2)',
		'if not exist "%BOOT%" (echo [dsh-launcher] open-boot.mjs missing: "%BOOT%" & endlocal & exit /b 2)',
		'if not exist "%PIDFILE%" (echo [dsh-launcher] no pid file - launcher not running or already stopped & endlocal & exit /b 0)',
		'if not defined LPID (echo [dsh-launcher] pid file unreadable, remove it manually: "%PIDFILE%" & endlocal & exit /b 1)',
		'if "%OWNER%"=="gone" (echo [dsh-launcher] pid %LPID% already gone - cleaning stale pid file & del /q "%PIDFILE%" >nul 2>&1 & endlocal & exit /b 0)',
		'if not "%OWNER%"=="match" (echo [dsh-launcher] pid %LPID% is NOT a dsh launcher - pid reuse suspected - refusing to kill & endlocal & exit /b 3)'
	];
	for (const line of expectedLines) ok(`生成文本含括号块：${line.slice(0, 62)}…`, text.includes(line));
	ok("不再有 `echo ... %NODE% & endlocal` 这种未括号化的危险行", !/^if not exist "%NODE%" echo/m.test(text) && !/^if not exist "%BOOT%" echo/m.test(text));
	ok("不再有 `if not defined LPID echo` 未括号化行", !/^if not defined LPID echo/m.test(text));
	ok("不再有 `if \"%OWNER%\"==\"gone\" echo` 未括号化行", !/^if "%OWNER%"=="gone" echo/m.test(text));
	ok("不再有 `if not \"%OWNER%\"==\"match\" echo` 未括号化行", !/^if not "%OWNER%"=="match" echo/m.test(text));
	ok("stop 的 echo 行仍在（未破坏原行为）", text.includes("echo [dsh-launcher] stopping launcher, pid %LPID% ...") && text.includes('taskkill /F /PID %LPID% >nul 2>&1'));

	// ---------------------------------------------------------------- 3. LPID 纯数字校验
	console.log("== 3. LPID 只接受纯数字（pid 文件内容不能注入 PowerShell / taskkill） ==");
	const lpidAssignLines = text.split("\r\n").filter((line) => line.includes('set "LPID='));
	ok("LPID 只有一处赋值（源自 for /f 读 PowerShell 输出）", lpidAssignLines.length === 1, lpidAssignLines.join(" | "));
	ok("读取 pid 的 PowerShell 命令先做 ^[0-9]+$ 校验再输出（非数字 → LPID 未定义）",
		lpidAssignLines[0].includes("ConvertFrom-Json") && lpidAssignLines[0].includes("if ($p -match '^[0-9]+$') { $p }"),
		lpidAssignLines[0]);
	ok("LPID 未定义时直接拒绝（if not defined LPID ... exit /b 1）", text.includes('if not defined LPID (echo [dsh-launcher] pid file unreadable'));
	ok("OWNER 校验行里的 %LPID% 位于 LPID 校验之后（文本顺序：LPID 赋值 < LPID 拒绝 < OWNER 查询）",
		text.indexOf('set "LPID=%%p"') < text.indexOf("if not defined LPID") && text.indexOf("if not defined LPID") < text.indexOf("Get-CimInstance Win32_Process -Filter ('ProcessId = ' + %LPID%)"));
	ok("taskkill /PID 的 %LPID% 位于校验之后", text.indexOf("if not defined LPID") < text.indexOf("taskkill /F /PID %LPID%"));

	// ---------------------------------------------------------------- 4. 真实 cmd 解析验证（无 pid 文件 → stop 早退）
	console.log("== 4. 真实 cmd.exe 解析：dsh-launcher.cmd stop（无 pid 文件）= ==");
	if (process.platform !== "win32") {
		// cmd.exe 是 Windows 专属解释器：Linux/macOS 上不存在（ComSpec 也未定义），真实执行无法进行。
		// 这是环境假设而非产品缺陷：生成文本的断言（1-3、5 段）在所有平台照跑，仅本段显式 SKIP。
		console.log("[SKIP] cmd.exe 真实解析只在 Windows 上可验证（非 win32 没有 cmd.exe）");
	} else {
		const comspec = process.env.ComSpec || "cmd.exe";
		const run = spawnSync(comspec, ["/d", "/c", cmdPath, "stop"], { encoding: "utf8", timeout: 20000, windowsHide: true });
		if (run.error && run.error.code === "EPERM") {
			console.log(`[SKIP] cmd.exe spawn EPERM（沙箱限制，交给 lead 在可 spawn 环境复跑）：${run.error.message}`);
		} else if (run.error) {
			ok("cmd.exe 可执行 dsh-launcher.cmd stop", false, run.error.message);
		} else {
			ok("cmd.exe 解析括号块成功，stop 在无 pid 文件时早退（exit 0）", run.status === 0, `status=${run.status}`);
			ok("stop 输出 no pid file 提示（说明 :stop 括号块确实执行）", String(run.stdout || "").includes("no pid file"), String(run.stdout || "") + String(run.stderr || ""));
			ok("没有出现 '此时不应有' / 'was unexpected' 之类解析错误", !/此时不应有|was unexpected|syntax error/i.test(`${run.stdout || ""}\n${run.stderr || ""}`), `${run.stdout || ""}${run.stderr || ""}`);
		}
	}

	// ---------------------------------------------------------------- 5. 含引号的值被拒绝生成（cmdEmbed 闸门）
	console.log("== 5. 含引号的值拒绝写入 cmd（防止提前闭合引号注入） ==");
	const goodBefore = readFileSync(cmdPath, "utf8");
	const originalError = console.error;
	let logged = "";
	console.error = (...args) => { logged += args.map(String).join(" "); };
	const badResult = ensureLauncherCmd({ profile: join(base, 'bad"quote'), port: 6543, cwd: base });
	console.error = originalError;
	ok("含双引号的 profile 导致生成被拒（返回 null）", badResult === null, String(badResult));
	ok("拒绝信息写入日志（含'dsh-launcher.cmd 拒绝嵌入'）", logged.includes("拒绝嵌入含引号/换行"), logged);
	ok("已有好的 cmd 未被坏值覆盖", readFileSync(cmdPath, "utf8") === goodBefore);
} finally {
	process.env.DSH_HOME = savedEnv.DSH_HOME;
	process.env.DSH_PM_SCRIPTS_DIR = savedEnv.DSH_PM_SCRIPTS_DIR;
	if (savedEnv.DSH_PM_NO_SCRIPTS === undefined) delete process.env.DSH_PM_NO_SCRIPTS; else process.env.DSH_PM_NO_SCRIPTS = savedEnv.DSH_PM_NO_SCRIPTS;
	rmSync(base, { recursive: true, force: true });
}

console.log(failures.length === 0 ? `\nALL G1 LAUNCHER-CMD TESTS PASSED (${checks} checks)` : `\n${failures.length}/${checks} FAILED:\n  - ${failures.join("\n  - ")}`);
process.exit(failures.length === 0 ? 0 : 1);
