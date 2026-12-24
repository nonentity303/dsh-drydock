#!/usr/bin/env node
/**
 * release-ready.mjs —— 发布就绪检查（1.1.5）。**只读：不发布、不打 tag、不推送。**
 *
 * 为什么需要它：本项目的发布链出过几类"人记不住"的事故——
 *   · 用错通道（预发布发到 latest）；
 *   · 手工 webauth 发出无 attestation 的包，事后才发现；
 *   · 打 tag 前忘了 tag 与 package.json 版本必须逐字一致（CI 会中止发布）；
 *   · tarball 里混进不该发的文件（compat 备份、测试、tools）。
 * 这条命令把前置条件一次核对掉，最后打印"接下来要敲什么"。
 *
 * 用法：
 *   node tools/dev/release-ready.mjs [--tgz <包路径>] [--offline] [--json]
 * 退出码：0 = 可以发布 / 1 = 有阻塞 / 2 = 用法错误
 */
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { basename, dirname, isAbsolute, join } from "node:path";
import { fileURLToPath } from "node:url";
import { extractReleaseBody } from "./release-body.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, "..", "..");

const args = process.argv.slice(2);
let tgzArg = null;
let offline = false;
let json = false;
for (let i = 0; i < args.length; i += 1) {
	const a = args[i];
	if (a === "--tgz") {
		tgzArg = args[++i];
		if (tgzArg === void 0 || tgzArg.startsWith("-")) {
			console.error("用法错误：--tgz 需要包路径");
			process.exit(2);
		}
	} else if (a === "--offline") offline = true;
	else if (a === "--json") json = true;
	else if (a === "--help" || a === "-h") {
		console.log("用法：node tools/dev/release-ready.mjs [--tgz <包路径>] [--offline] [--json]\n退出码：0 可发布 / 1 有阻塞 / 2 用法错误");
		process.exit(0);
	} else {
		console.error(`用法错误：未知参数 ${a}`);
		process.exit(2);
	}
}

const checks = [];
const add = (id, ok, title, detail = "") => checks.push({ id, ok: ok === true, title, detail });

const run = (cmd, argv, opts = {}) => {
	const r = spawnSync(cmd, argv, { cwd: ROOT, encoding: "utf8", timeout: 60000, ...opts });
	return { code: r.status, out: (r.stdout ?? "").trim(), err: (r.stderr ?? "").trim() };
};

const pkg = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8"));
const version = String(pkg.version);
const name = String(pkg.name);
const isPrerelease = version.includes("-");
const tag = `v${version}`;

// 1. 工作区干净
const status = run("git", ["status", "--porcelain"]);
add("worktree-clean", status.code === 0 && status.out === "", "工作区干净", status.out === "" ? "无未提交改动" : `${status.out.split("\n").length} 个改动未提交`);

// 2. 已推送
const head = run("git", ["rev-parse", "HEAD"]);
const upstream = run("git", ["rev-parse", "origin/master"]);
add("pushed", head.code === 0 && upstream.code === 0 && head.out === upstream.out, "HEAD 已推送到 origin/master", head.out === upstream.out ? head.out.slice(0, 12) : `HEAD=${head.out.slice(0, 12)} origin/master=${upstream.out.slice(0, 12)}（先 push）`);

// 3. 版本一致性
const readme = readFileSync(join(ROOT, "README.md"), "utf8");
const readmeEn = readFileSync(join(ROOT, "README.en.md"), "utf8");
const changelog = readFileSync(join(ROOT, "CHANGELOG.md"), "utf8");
const releaseDoc = join(ROOT, "docs", "releases", `${version}.md`);
const esc = version.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const readmeHit = new RegExp(`本页对应版本[：:]\\s*${esc}`).test(readme);
const readmeEnHit = new RegExp(`Current version[：:]\\s*${esc}`, "i").test(readmeEn);
add("readme-version", readmeHit && readmeEnHit, "README / README.en 版本行与 package.json 一致", `README=${readmeHit} README.en=${readmeEnHit} → ${version}`);
const clHit = changelog.includes(`## [${version}]`);
add("changelog-entry", clHit, "CHANGELOG 含本版条目", clHit ? `## [${version}]` : `缺少 ## [${version}]（先 node tools/dev/gen-changelog.mjs）`);
add("release-doc", existsSync(releaseDoc), `docs/releases/${version}.md 存在`, existsSync(releaseDoc) ? "存在" : "缺失");
// 3bis. 发布说明公开正文格式（公开区 / 内部状态区以 <!-- drydock:internal --> 分隔）
let releaseBodyOk = false;
let releaseBodyDetail = "缺失";
if (existsSync(releaseDoc)) {
	try {
		const body = extractReleaseBody(readFileSync(releaseDoc, "utf8"), { version });
		releaseBodyOk = true;
		releaseBodyDetail = `公开正文 ${body.length} 字符（内部状态区不进入 GitHub Release）`;
	} catch (error) {
		releaseBodyDetail = error instanceof Error ? error.message : String(error);
	}
}
add("release-body", releaseBodyOk, `docs/releases/${version}.md 公开正文格式合格`, releaseBodyDetail);

// 4. tag 不存在
const localTag = run("git", ["tag", "--list", tag]);
add("tag-absent-local", localTag.out === "", `本地无 tag ${tag}`, localTag.out === "" ? "无" : `已存在（同版本不能重发；要发新版本就升版本号）`);
if (!offline) {
	const remoteTag = run("git", ["ls-remote", "--tags", "origin", tag]);
	add("tag-absent-remote", remoteTag.code === 0 && !remoteTag.out.includes(`refs/tags/${tag}`), `远端无 tag ${tag}`, remoteTag.out.includes(`refs/tags/${tag}`) ? "远端已有同名 tag" : "无");
}

// 5. 通道 / dist-tag（唯一事实源：tools/dev/channels.mjs）
const dt = run(process.execPath, [join(HERE, "channels.mjs"), "--print-dist-tag", "--version", version]);
const distTag = dt.code === 0 && dt.out !== "" ? dt.out.split(/\r?\n/).pop().trim() : null;
add("channel", distTag !== null && !(isPrerelease && distTag === "latest"), "发布通道可解析且不把预发布发到 latest", distTag === null ? `channels.mjs 解析失败：${dt.err || dt.out}` : `${version} → ${distTag}`);

// 6. tarball 白名单
let tarball = null;
if (tgzArg !== null) {
	const abs = isAbsolute(tgzArg) ? tgzArg : join(ROOT, tgzArg);
	if (!existsSync(abs)) {
		add("tgz", false, "tarball 存在", abs);
	} else {
		const sha256 = createHash("sha256").update(readFileSync(abs)).digest("hex");
		const tar = run("tar", ["-tf", abs]);
		const entries = tar.code === 0 ? tar.out.split(/\r?\n/).filter(Boolean) : null;
		// npm 会自动附带 README* 与 LICENSE*（即使 files 白名单只写了 README.md），所以这里按前缀放行。
		// assets/：救援模板（lib/backup-bundle.mjs 在插件缺失时把它们复制进 profile 备份），自 c903b7c 起
		// 用 ASCII 文件名入库；1.2.1 发布时这条白名单漏了它，靠人工放行，1.2.2 起补进白名单。 
		const allowed = /^package\/(lib\/.+\.(js|mjs)|bin\/[^/]+|assets\/[^/]+|cordis\.patch\.yml|compat\/[^/]+|schema\/[^/]+|README[^/]*|LICENSE[^/]*|package\.json)$/;
		const bad = (entries ?? []).filter((entry) => !allowed.test(entry));
		const nameOk = basename(abs) === `${name}-${version}.tgz`;
		add("tgz", nameOk && entries !== null && bad.length === 0, "tarball 文件名/内容符合发布白名单",
			`文件名 ${basename(abs)}${nameOk ? "" : `（期望 ${name}-${version}.tgz）`}；文件 ${entries?.length ?? "?"} 个；越界 ${bad.length} 个${bad.length > 0 ? `：${bad.slice(0, 6).join(", ")}` : ""}；sha256=${sha256}`);
		tarball = { path: abs, sha256, entries: entries?.length ?? null };
	}
}

// 7. 网络项（--offline 跳过）
if (!offline) {
	try {
		const res = await fetch(`https://registry.npmjs.org/${encodeURIComponent(name)}`, { headers: { accept: "application/vnd.npm.install-v1+json" } });
		const body = await res.json();
		const latest = body["dist-tags"]?.latest ?? "?";
		const versions = Object.keys(body.versions ?? {});
		add("npm-latest", true, "registry 可读（当前 latest）", `${name} latest=${latest}；本版 ${version}${latest === version ? " 已是 latest" : " 未发布"}`);
		add("npm-version-free", !versions.includes(version), `registry 上不存在 ${version}`, versions.includes(version) ? "该版本已发布过（npm 不允许重发同版本）" : "未占用");
	} catch (error) {
		add("npm-latest", false, "registry 可读", `网络失败：${error instanceof Error ? error.message : String(error)}`);
	}
	try {
		const ci = run("gh", ["run", "list", "--branch", "master", "--limit", "1", "--json", "conclusion,headSha,workflowName"]);
		const latestRun = ci.code === 0 ? JSON.parse(ci.out || "[]")[0] : null;
		add("ci-green", latestRun?.conclusion === "success", "master 最近一次 CI 为 success",
			latestRun ? `${latestRun.workflowName} ${String(latestRun.headSha).slice(0, 12)} → ${latestRun.conclusion}` : "取不到 CI 结果（gh 不可用或未登录）");
	} catch (error) {
		add("ci-green", false, "master CI 状态", `gh 调用失败：${error instanceof Error ? error.message : String(error)}`);
	}
}

const failed = checks.filter((c) => !c.ok);
const result = { ok: failed.length === 0, package: `${name}@${version}`, version, tag, distTag, tarball, checks };

if (json) {
	console.log(JSON.stringify(result, null, 2));
	process.exit(result.ok ? 0 : 1);
}

console.log(`drydock 发布就绪检查：${name}@${version}${isPrerelease ? "（预发布）" : ""}\n`);
for (const c of checks) console.log(`${c.ok ? "[OK  ]" : "[FAIL]"} ${c.title}${c.detail ? ` — ${c.detail}` : ""}`);
console.log("");
if (result.ok) {
	console.log("结论：可以发布。两条路选一条：");
	console.log("  A) CI（推荐，带 attestation / OIDC）");
	console.log(`       git tag ${tag} && git push origin master && git push origin ${tag}`);
	console.log("       ⚠ 前置：npm 网站已配 Trusted Publisher（nonentity303 / dsh-drydock / release.yml / Environment 留空）");
	console.log("  B) 本机应急（Windows Hello；**无 attestation**，发布说明里必须标注）");
	console.log("       npm run publish:webauth");
	console.log("  发布后：GitHub Release 用 registry 下载的同一份 tgz；再装 3080 做真机复测。");
	process.exit(0);
}
console.log(`结论：有 ${failed.length} 项阻塞 → ${failed.map((c) => c.id).join(", ")}`);
process.exit(1);
