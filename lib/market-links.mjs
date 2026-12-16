/**
 * W13（1.2.4）：市场页外链规范化（纯函数，无 I/O、无网络）。
 *
 * 输入来自 npm 元数据（`repository` / `homepage` / 包名），可能很脏：
 * 有 `git+https://…`、`git@github.com:owner/repo.git`、`ssh://git@…`、`http://…`、带 `/tree/...`、
 * 甚至 `javascript:` / `data:` 之类的异常 scheme。这里只生成/放行安全的外链（始终 https）。
 *
 * 范围：只被 drydock 自管市场页（src/client.jsx 的 MarketPanel）使用；不改宿主 marketSearch 契约。
 */

/** 自荐提示「不再提示」的浏览器本地持久化键（值固定为 MARKET_PROMO_DISMISSED）。 */
export const MARKET_PROMO_STORAGE_KEY = "dsh-drydock.marketPromo.v1";
export const MARKET_PROMO_DISMISSED = "dismissed";

/** drydock 自己的仓库与 README（自荐提示条的外链，固定 https）。 */
export const DRYDOCK_REPO_URL = "https://github.com/nonentity303/dsh-drydock";
export const DRYDOCK_README_URL = "https://github.com/nonentity303/dsh-drydock#readme";

/** 合法 npm 包名（与 src/client.jsx 的 marketNpmNameRe 同款语法）。 */
const NPM_NAME_RE = /^(@[a-z0-9-~][a-z0-9-._~]*\/)?[a-z0-9-~][a-z0-9-._~]*$/;

/** URL 长度上限：超过一律拒绝（不截断成半截链接）。 */
const MAX_URL_LENGTH = 2048;

const GITHUB_HOSTS = new Set(["github.com", "www.github.com"]);
const GITHUB_OWNER_RE = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,37}[A-Za-z0-9])?$/;
const GITHUB_REPO_RE = /^[A-Za-z0-9._-]{1,100}$/;

/** 该包名是否可作为 npm 包页兜底（只接受合法 npm 包名）。 */
export function isMarketNpmName(name) {
	return typeof name === "string" && NPM_NAME_RE.test(name);
}

/** 把 GitHub 仓库地址规范成 https://github.com/<owner>/<repo>（可选 README 锚点）。 */
function githubRepoHref(owner, repo) {
	const cleanRepo = repo.replace(/\.git$/i, "");
	if (!GITHUB_OWNER_RE.test(owner)) return null;
	if (!GITHUB_REPO_RE.test(cleanRepo) || cleanRepo === "." || cleanRepo === "..") return null;
	return `https://github.com/${owner}/${cleanRepo}#readme`;
}

/**
 * 规范化一个可能的仓库 / 主页 URL。
 * @param {unknown} raw npm 元数据里的 repository / homepage 值
 * @returns {{ href: string, kind: "github" | "url" } | null} 非法/不安全返回 null
 */
export function normalizeMarketUrl(raw) {
	if (typeof raw !== "string" || raw.length === 0 || raw.length > MAX_URL_LENGTH) return null;
	// 空白与控制字符（含换行、制表、\u0000-\u001f、\u007f）一律拒绝
	if (/[\s\u0000-\u001f\u007f]/.test(raw)) return null;

	let candidate = raw;
	let pre = null;
	if (/^git\+https:\/\//i.test(candidate)) {
		candidate = `https://${candidate.slice("git+https://".length)}`;
	} else if (/^git\+http:\/\//i.test(candidate)) {
		candidate = `https://${candidate.slice("git+http://".length)}`;
	} else if (/^http:\/\//i.test(candidate)) {
		candidate = `https://${candidate.slice("http://".length)}`;
	} else if (/^https:\/\//i.test(candidate)) {
		// 保持不变
	} else if (/^git@github\.com:/i.test(candidate)) {
		pre = candidate.slice("git@github.com:".length);
		candidate = `https://github.com/${pre}`;
	} else if (/^ssh:\/\/(?:git@)?github\.com(?::\d+)?\//i.test(candidate)) {
		pre = candidate.replace(/^ssh:\/\/(?:git@)?github\.com(?::\d+)?\//i, "");
		candidate = `https://github.com/${pre}`;
	} else {
		// 异常 scheme（javascript:/data:/file:/git://…）或无 scheme → 拒绝
		return null;
	}

	// 凭据（https://user:pass@… 或 https://user@…）拒绝；ssh 的 git@ 已在上面剥掉
	const afterScheme = candidate.slice(candidate.indexOf("://") + 3);
	const authority = afterScheme.split(/[/?#]/, 1)[0];
	if (authority.includes("@")) return null;

	let url;
	try {
		url = new URL(candidate);
	} catch {
		return null;
	}
	if (url.protocol !== "https:") return null;
	if (url.username !== "" || url.password !== "") return null;

	const host = url.hostname.toLowerCase();
	if (GITHUB_HOSTS.has(host)) {
		const segments = url.pathname.split("/").filter((segment) => segment.length > 0);
		if (segments.length < 2) return null;
		// GitHub 仓库地址规范到根（丢弃 /tree/… 等子路径与 .git 后缀）
		const href = githubRepoHref(segments[0], segments[1]);
		if (href === null) return null;
		return { href, kind: "github" };
	}
	// 非 GitHub：用它本身（https；http 已升级），不主动请求
	const href = url.href;
	return { href, kind: "url" };
}

/**
 * 市场卡片入口：按优先级挑一个安全外链。
 * 1) repository 或 homepage 规范化后是 GitHub → GitHub README；
 * 2) 其他 https 的 repository / homepage → 原样外链（homepage 排在 repository 之后）；
 * 3) 都没有 → npm 包页（README）兜底；
 * 4) 连合法 npm 名都没有 → null（不渲染坏按钮）。
 *
 * @param {{ name?: unknown, npm?: unknown, repository?: unknown, homepage?: unknown }} item
 * @returns {{ href: string, labelKind: "github" | "repo" | "homepage" | "npm", source: string } | null}
 */
export function marketLinkForItem(item) {
	if (item === null || typeof item !== "object") return null;
	const repoLink = normalizeMarketUrl(item.repository);
	const homepageLink = normalizeMarketUrl(item.homepage);

	if (repoLink?.kind === "github") return { href: repoLink.href, labelKind: "github", source: "repository" };
	if (homepageLink?.kind === "github") return { href: homepageLink.href, labelKind: "github", source: "homepage" };
	if (repoLink !== null) return { href: repoLink.href, labelKind: "repo", source: "repository" };
	if (homepageLink !== null) return { href: homepageLink.href, labelKind: "homepage", source: "homepage" };

	const npmName = isMarketNpmName(item.npm) ? item.npm : isMarketNpmName(item.name) ? item.name : null;
	if (npmName !== null) {
		return { href: `https://www.npmjs.com/package/${npmName}#readme`, labelKind: "npm", source: "npm" };
	}
	return null;
}
