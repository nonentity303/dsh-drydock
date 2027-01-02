/**
 * readme-intro.js — 从插件包提取一句话简介（纯函数，无外部依赖，可单测）。
 *
 * 摘要来源优先级（1.3.2 起）：官方插件显示元数据 locale/*.json 的 meta.description → 现有兜底
 * （README.zh.md 第一段 → package.json.description → README.md 第一段）。locale 是**按界面语言**选择的
 * 文本（descriptionByLocale / descriptionFullByLocale），旧的一对 description / descriptionFull 仍保留为
 * 无 locale 元数据 / 旧客户端的默认摘要（有 locale 时取 zh，其次 en，沿用原先 zh 优先的兜底口径）。
 *
 * locale 读取对齐 DSH `readPluginMeta`（dsh-app-boot/lib/index.js）的语义：
 *   - 只有包内 `locale/en.json` 存在才启用字典（它是官方发现入口）；
 *   - 读 **同一目录** 下文件名是小写语言 id（BCP 47 样式）的 *.json；
 *   - 只取 `meta.description`，必须是非空字符串；
 *   - 映射总是补 en：locale/en.json 的 description 优先，否则 package.json.description；
 *     （官方对无 description 的子路径用空串兜底；本读取器不产生空串项，让调用方回退旧摘要。）
 * 一个坏 JSON / 非法文件名只会被跳过，不让整份插件列表失败（官方 metaOf 会抛错并降级为仅 error，
 * 本管理器不展示官方 error 投影，所以采用更保守的逐文件容错）。
 * 结果按 `文件路径@mtime` 缓存（包更新后 mtime 变化自动失效）。
 */
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";

const MAX_LEN = 80;
const CACHE = new Map();
/** 与 DSH 官方 locale 文件名语言 id 规范一致（BCP 47 的宽松样式；大小写不敏感后归一为小写键）。 */
const LOCALE_ID_PATTERN = /^[A-Za-z]{2,8}(?:-[A-Za-z0-9]{1,8})*$/u;

/** 清理一行 markdown：图片/链接/行内代码/加粗/斜体/引用/列表标记。 */
function stripMarkdown(line) {
	return line
		.replace(/!\[[^\]]*\]\([^)]*\)/g, "")   // 图片
		.replace(/\[([^\]]*)\]\([^)]*\)/g, "$1") // 链接 -> 文本
		.replace(/`([^`]*)`/g, "$1")            // 行内代码
		.replace(/\*\*([^*]+)\*\*/g, "$1")      // 加粗
		.replace(/\*([^*]+)\*/g, "$1")          // 斜体
		.replace(/^>\s?/, "")                   // 引用
		.replace(/^[-*+]\s+/, "")               // 列表项
		.trim();
}

/** 从 markdown 全文提取第一句像样的简介（不截断；截断只属于短简介展示）。 */
function firstIntroLine(markdown) {
	if (typeof markdown !== "string" || markdown.trim() === "") return null;
	const lines = markdown.split(/\r?\n/);
	for (const raw of lines) {
		const line = raw.trim();
		if (line === "") continue;
		if (/^#{1,6}\s/.test(line)) continue;      // 标题
		if (/^```/.test(line)) continue;          // 代码块
		if (/^<!--/.test(line)) continue;         // 注释
		if (/^!\[/.test(line)) continue;          // 图片行
		if (/^\|/.test(line) && /\|$/.test(line)) continue; // 表格行
		if (/^[\s|:\-]+$/.test(line)) continue;   // 表格分隔线
		if (/^\[[^\]]*\]\([^)]*\)$/.test(line)) continue; // 纯链接行（导航）
		const cleaned = stripMarkdown(line);
		if (cleaned.length < 8) continue;         // 太短（徽章、单字）
		return cleaned;
	}
	return null;
}

function shortIntro(text) {
	return text.length > MAX_LEN ? `${text.slice(0, MAX_LEN)}…` : text;
}

/** 从 markdown 全文提取第一句像样的简介（短简介：最多 80 字 + 省略号，供紧凑列表使用）。 */
export function extractIntro(markdown) {
	const cleaned = firstIntroLine(markdown);
	return cleaned === null ? null : shortIntro(cleaned);
}

/** 完整的第一句简介（不截断）；卡片的「展开摘要」用它，不再只展开同一个被截断的字符串。 */
export function extractIntroFull(markdown) {
	return firstIntroLine(markdown);
}

/** 包在某个 node_modules 根下的相对目录（支持 @scope/pkg）。 */
function relDir(packageName) {
	return packageName.startsWith("@")
		? packageName.split("/").slice(0, 2).join("/")
		: packageName;
}

function cached(file, read) {
	try {
		const mtime = statSync(file).mtimeMs;
		const key = `${file}@${mtime}`;
		if (CACHE.has(key)) return CACHE.get(key);
		const value = read();
		CACHE.set(key, value);
		return value;
	} catch {
		return null;
	}
}

/** package.json 的 description（trim 过；无效 / 空白 / 读不到 = null）。 */
function manifestDescription(dir) {
	const file = join(dir, "package.json");
	if (!existsSync(file)) return null;
	return cached(file, () => {
		try {
			const manifest = JSON.parse(readFileSync(file, "utf8"));
			return typeof manifest?.description === "string" && manifest.description.trim() !== "" ? manifest.description.trim() : null;
		} catch {
			return null;
		}
	});
}

/**
 * 从包目录读取官方 locale 字典的 meta.description，返回各语言的完整 / 短摘要。
 * 只有 locale/en.json 存在（官方发现入口）才扫描同目录；只收非空 string 的 meta.description。
 * @returns {{ short: Record<string,string>, full: Record<string,string> } | null}
 */
function localeIntros(dir) {
	const localeDir = join(dir, "locale");
	if (!existsSync(join(localeDir, "en.json"))) return null;
	let files;
	try {
		files = readdirSync(localeDir, { withFileTypes: true });
	} catch {
		return null;
	}
	const full = {};
	for (const file of files) {
		if (!file.name.endsWith(".json")) continue;
		const language = file.name.slice(0, -5);
		if (!LOCALE_ID_PATTERN.test(language)) continue; // 官方会抛错；列表投影逐文件容错
		const id = language.toLowerCase();
		const filePath = join(localeDir, file.name);
		const description = cached(filePath, () => {
			try {
				const parsed = JSON.parse(readFileSync(filePath, "utf8"));
				const meta = parsed?.meta;
				if (meta === null || typeof meta !== "object" || Array.isArray(meta)) return null;
				const text = meta.description;
				return typeof text === "string" && text.trim() !== "" ? text : null;
			} catch {
				return null;
			}
		});
		if (typeof description === "string" && description.trim() !== "") full[id] = description;
	}
	if (Object.keys(full).length === 0) return null;
	// 官方 localizedText 的 en 兜底：en 字典没写 description 时用 package.json.description。
	if (full.en === undefined) {
		const fallback = manifestDescription(dir);
		if (fallback !== null) full.en = fallback;
	}
	const short = {};
	for (const [id, text] of Object.entries(full)) short[id] = shortIntro(text);
	return { short, full };
}

/** 默认摘要语言（旧客户端 / 无 locale 上下文）：沿用旧中文优先口径，有 zh 用 zh，否则 en / 首个可用项。 */
function defaultLocaleOf(full) {
	if (Object.prototype.hasOwnProperty.call(full, "zh")) return "zh";
	if (Object.prototype.hasOwnProperty.call(full, "en")) return "en";
	return Object.keys(full)[0];
}

/**
 * 提取包简介。
 * @param packageName - 包名（支持 @scope/pkg）。
 * @param roots - node_modules 根目录候选列表（profile node_modules 等），按序查找。
 * @returns 简介文本或 null（超长时截为 80 字 + 省略号，保留既有紧凑列表语义）。
 */
export function readmeIntro(packageName, roots) {
	return readmeIntroInfo(packageName, roots)?.short ?? null;
}

/**
 * 完整简介（不截断）：README 第一句 / package.json.description 原文。
 * 与 readmeIntro 共用同一来源优先级和「文件@mtime」缓存；展开摘要依赖它。
 */
export function readmeIntroFull(packageName, roots) {
	return readmeIntroInfo(packageName, roots)?.full ?? null;
}

/**
 * 同一份简介的短 / 全两个视图，避免调用方为了同时得到两者而重复探测磁盘。
 * 有官方 locale meta.description 时另带 `locales: { short, full }`（各语言 map）；没有该字段即旧兜底来源。
 * @returns {{short: string, full: string, locales?: {short: Record<string,string>, full: Record<string,string>}} | null}
 */
export function readmeIntroInfo(packageName, roots) {
	if (typeof packageName !== "string" || packageName === "") return null;
	for (const root of roots ?? []) {
		const dir = join(root, relDir(packageName));
		// 0) 官方插件显示元数据 locale/*.json → meta.description（按语言）。
		//    优先于 README / package.json，避免 585 字英文 package description 压过官方精炼文案。
		const localized = localeIntros(dir);
		if (localized !== null) {
			const locale = defaultLocaleOf(localized.full);
			const full = localized.full[locale];
			return { short: shortIntro(full), full, locales: localized };
		}
		// 1) README.zh.md 第一段（中文简介最佳）
		for (const name of ["README.zh.md", "README.zh-CN.md", "README_zh.md"]) {
			const file = join(dir, name);
			if (!existsSync(file)) continue;
			const intro = cached(file, () => extractIntroFull(readFileSync(file, "utf8")));
			if (intro !== null) return { short: shortIntro(intro), full: intro };
		}
		// 2) package.json description（npm 包自带精炼描述）
		const desc = manifestDescription(dir);
		if (desc !== null) return { short: shortIntro(desc), full: desc };
		// 3) README.md 第一段
		for (const name of ["README.md", "readme.md"]) {
			const file = join(dir, name);
			if (!existsSync(file)) continue;
			const intro = cached(file, () => extractIntroFull(readFileSync(file, "utf8")));
			if (intro !== null) return { short: shortIntro(intro), full: intro };
		}
	}
	return null;
}
