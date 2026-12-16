// W13（1.2.4）：市场页外链规范化纯函数的独立单测。
// 覆盖：多种 GitHub 仓库形态 / 非 GitHub 主页 / 非法 scheme 与凭据拒绝 / npm 包名兜底 / 市场卡片优先级。
import assert from "node:assert/strict";
import {
	DRYDOCK_README_URL,
	DRYDOCK_REPO_URL,
	MARKET_PROMO_DISMISSED,
	MARKET_PROMO_STORAGE_KEY,
	isMarketNpmName,
	marketLinkForItem,
	normalizeMarketUrl
} from "../lib/market-links.mjs";

let checks = 0;
const eq = (actual, expected, label) => {
	assert.deepEqual(actual, expected, label);
	checks++;
};

// ---- 常量
eq(MARKET_PROMO_STORAGE_KEY, "dsh-drydock.marketPromo.v1", "promo storage key");
eq(MARKET_PROMO_DISMISSED, "dismissed", "promo dismissed value");
eq(DRYDOCK_REPO_URL, "https://github.com/nonentity303/dsh-drydock", "repo url");
eq(DRYDOCK_README_URL, "https://github.com/nonentity303/dsh-drydock#readme", "readme url");

// ---- npm 包名
for (const name of ["dsh-foo", "dsh-theme-zen", "@scope/dsh-foo", "a", "a.b_c-d~e"]) {
	eq(isMarketNpmName(name), true, `valid npm name ${name}`);
}
for (const name of [null, undefined, 42, "", "owner/repo", "dsh foo", "@scope", "dsh/", ".hidden", "javascript:alert(1)", "dsh*foo"]) {
	eq(isMarketNpmName(name), false, `invalid npm name ${String(name)}`);
}

// ---- normalizeMarketUrl：合法 GitHub 形态 → 规范到 https://github.com/<owner>/<repo>#readme
const githubForms = [
	"https://github.com/owner/repo",
	"https://github.com/owner/repo/",
	"https://github.com/owner/repo.git",
	"https://github.com/owner/repo/tree/main",
	"http://github.com/owner/repo",
	"git+https://github.com/owner/repo.git",
	"git+http://github.com/owner/repo",
	"git@github.com:owner/repo.git",
	"ssh://git@github.com/owner/repo",
	"ssh://git@github.com:22/owner/repo.git",
	"https://www.github.com/owner/repo"
];
for (const raw of githubForms) {
	eq(normalizeMarketUrl(raw), { href: "https://github.com/owner/repo#readme", kind: "github" }, `github form ${raw}`);
}

// ---- 非 GitHub：https 原样保留，http 升级为 https
eq(normalizeMarketUrl("https://example.com/home?x=1"), { href: "https://example.com/home?x=1", kind: "url" }, "https non-github");
eq(normalizeMarketUrl("http://example.com/plugins"), { href: "https://example.com/plugins", kind: "url" }, "http upgraded");
eq(normalizeMarketUrl("https://docs.example.com/a/b#c"), { href: "https://docs.example.com/a/b#c", kind: "url" }, "https with hash");

// ---- 非法 / 不安全：一律 null
const badUrls = [
	null,
	undefined,
	42,
	"",
	"   ",
	"github.com/owner/repo",
	"javascript:alert(1)",
	"JavaScript:alert(1)",
	"data:text/html,<b>x</b>",
	"file:///etc/passwd",
	"ftp://example.com/x",
	"git://github.com/owner/repo",
	"https://user:pass@github.com/owner/repo",
	"https://user@github.com/owner/repo",
	"https://github.com/",
	"https://github.com/owner",
	"https://github.com/owner/repo\n",
	"https://github.com/owner/repo\uff0e",
	"https://example.com/a\u0000b",
	`https://example.com/${"a".repeat(2048)}`
];
for (const raw of badUrls) {
	eq(normalizeMarketUrl(raw), null, `reject ${String(raw).slice(0, 40)}`);
}
// 超长输入（2048 以内但 > 上限）
eq(normalizeMarketUrl(`https://github.com/owner/${"r".repeat(2040)}`), null, "over-long github url");
// GitHub 非法 owner/repo
eq(normalizeMarketUrl("https://github.com/-bad/repo"), null, "owner starting with dash");
eq(normalizeMarketUrl("https://github.com/owner/.."), null, "dotdot repo");

// ---- marketLinkForItem 优先级
eq(
	marketLinkForItem({
		name: "dsh-market",
		npm: "dshmarket",
		repository: "https://github.com/dsh-market/dsh-market",
		homepage: "https://example.com"
	}),
	{ href: "https://github.com/dsh-market/dsh-market#readme", labelKind: "github", source: "repository" },
	"github repository wins"
);
eq(
	marketLinkForItem({ name: "x", npm: "x", repository: null, homepage: "https://github.com/o/r" }),
	{ href: "https://github.com/o/r#readme", labelKind: "github", source: "homepage" },
	"github homepage"
);
eq(
	marketLinkForItem({ name: "x", npm: "x", repository: "https://example.com/repo", homepage: "https://example.com/home" }),
	{ href: "https://example.com/repo", labelKind: "repo", source: "repository" },
	"non-github repository preferred over homepage"
);
eq(
	marketLinkForItem({ name: "x", npm: "x", repository: "javascript:alert(1)", homepage: "https://example.com/home" }),
	{ href: "https://example.com/home", labelKind: "homepage", source: "homepage" },
	"unsafe repository falls back to homepage"
);
eq(
	marketLinkForItem({ name: "dsh-theme-zen", npm: "dsh-theme-zen", repository: null, homepage: null }),
	{ href: "https://www.npmjs.com/package/dsh-theme-zen#readme", labelKind: "npm", source: "npm" },
	"npm fallback"
);
eq(
	marketLinkForItem({ name: "dsh-by-name", npm: null, repository: null, homepage: null }),
	{ href: "https://www.npmjs.com/package/dsh-by-name#readme", labelKind: "npm", source: "npm" },
	"npm fallback by name"
);
eq(
	marketLinkForItem({ name: "dsh-by-name", npm: "bad name!", repository: null, homepage: null }),
	{ href: "https://www.npmjs.com/package/dsh-by-name#readme", labelKind: "npm", source: "npm" },
	"invalid npm field falls back to valid name"
);
eq(
	marketLinkForItem({ name: "owner/repo", npm: null, repository: "javascript:alert(1)", homepage: "data:text/html,x" }),
	null,
	"no safe entry and no valid npm name"
);
eq(marketLinkForItem(null), null, "null item");
eq(marketLinkForItem("dsh-x"), null, "non-object item");

console.log(`W13 MARKET LINKS OK: ${checks} checks`);
