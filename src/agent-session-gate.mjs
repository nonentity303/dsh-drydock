/**
 * 1.3.1-rc.2：活跃 Agent 会话的客户端门禁界面。
 *
 * 宿主在真正写入 profile / 重启引擎前拒绝，客户端只在收到带 code 的拒绝后弹出选择：
 * 「等待当前会话结束」会轮询宿主实时注册表；「强制打断」调用宿主取消实时 Agent。
 * 这样纯读、纯预览、仅生成下载链接等不会写入的调用无需弹窗，也不会漏掉写入点。
 */

export const AGENT_GATE_CODES = new Set(["agent-sessions-active", "agent-sessions-unknown"]);

/** 从结构化错误或跨进程丢失 code 的错误文案中识别门禁拒绝。 */
export function sessionGateCode(error) {
	const code = typeof error?.code === "string" ? error.code : "";
	if (AGENT_GATE_CODES.has(code)) return code;
	const match = /^(agent-sessions-(?:active|unknown))\s*:/.exec(String(error?.message ?? ""));
	return match ? match[1] : "";
}

export function isSessionGateCancelled(error) {
	return error?.sessionGateCancelled === true || error?.code === "agent-sessions-cancelled";
}

export class AgentSessionGateCancelled extends Error {
	constructor(message) {
		super(message);
		this.name = "AbortError";
		this.code = "agent-sessions-cancelled";
		this.sessionGateCancelled = true;
	}
}

/**
 * 只在调用真的被门禁拒绝后请求选择，并在等待/打断结束后重试同一调用。
 * 每次重试宿主都会重新检查实时状态；若窗口期又有新会话开始，会再次询问而不是强行写入。
 */
export async function runWithAgentSessionGate(call, request) {
	while (true) {
		try {
			return await call();
		} catch (error) {
			if (!sessionGateCode(error)) throw error;
			await request();
		}
	}
}

const BUTTON_BASE = {
	border: "1px solid color-mix(in srgb, CanvasText 24%, transparent)",
	borderRadius: "8px",
	padding: "8px 14px",
	font: "inherit",
	fontSize: "13px",
	lineHeight: "18px",
	cursor: "pointer",
	color: "ButtonText",
	background: "ButtonFace"
};
const DANGER_BUTTON = { ...BUTTON_BASE, color: "#fff", background: "#b42318", borderColor: "#b42318" };
const PRIMARY_BUTTON = { ...BUTTON_BASE, color: "#fff", background: "#2563eb", borderColor: "#2563eb" };
const QUIET_BUTTON = { ...BUTTON_BASE, background: "transparent" };
const DISABLED_BUTTON = { ...BUTTON_BASE, opacity: "0.45", cursor: "not-allowed" };

/**
 * @param {{ t: (key: string) => string, invoke: (method: "agentSessionStatus" | "interruptAgentSessions") => Promise<any>,
 *   pollMs?: number, document?: Document, schedule?: typeof setTimeout, cancelSchedule?: typeof clearTimeout }} options
 */
export function createAgentSessionGate(options) {
	const { t, invoke, pollMs = 1000, document: doc = globalThis.document, schedule = setTimeout, cancelSchedule = clearTimeout } = options;
	let flight = null;
	let abortActive = null;

	async function request() {
		if (flight !== null) return flight;
		flight = run().finally(() => { flight = null; });
		return flight;
	}

	function dispose() {
		if (typeof abortActive === "function") abortActive();
		flight = null;
	}

	async function run() {
		if (!doc || !doc.body) throw new Error("当前环境没有可用的 DOM，无法显示 Agent 会话选择框。");
		const root = doc.createElement("div");
		root.dataset.agentSessionGate = "1";
		Object.assign(root.style, {
			position: "fixed", inset: "0", zIndex: "100000", display: "flex", alignItems: "center", justifyContent: "center",
			padding: "24px", boxSizing: "border-box", background: "rgba(0, 0, 0, 0.48)", colorScheme: "light dark"
		});
		const dialog = doc.createElement("div");
		dialog.setAttribute("role", "dialog");
		dialog.setAttribute("aria-modal", "true");
		dialog.setAttribute("aria-labelledby", "dsh-drydock-agent-gate-title");
		Object.assign(dialog.style, {
			width: "min(480px, 100%)", maxHeight: "min(70vh, 560px)", overflow: "auto", boxSizing: "border-box", padding: "22px",
			borderRadius: "16px", border: "1px solid color-mix(in srgb, CanvasText 16%, transparent)",
			background: "Canvas", color: "CanvasText", boxShadow: "0 18px 50px rgba(0, 0, 0, 0.32)", fontSize: "13px", lineHeight: "20px"
		});
		root.append(dialog);
		const previousFocus = doc.activeElement;
		doc.body.append(root);

		let pressEscape = null;
		const onKeyDown = (event) => {
			if (event.key === "Escape" && typeof pressEscape === "function") {
				event.preventDefault();
				pressEscape();
			}
		};
		doc.addEventListener("keydown", onKeyDown);
		abortActive = () => { if (typeof pressEscape === "function") pressEscape(); };

		function button(action, label, style, disabled, onAction) {
			const item = doc.createElement("button");
			item.type = "button";
			item.dataset.agentGateAction = action;
			item.textContent = label;
			Object.assign(item.style, disabled ? DISABLED_BUTTON : style);
			item.disabled = disabled;
			if (!disabled) item.addEventListener("click", () => onAction(action));
			return item;
		}

		function node(tag, text, style = {}) {
			const item = doc.createElement(tag);
			if (text !== undefined) item.textContent = text;
			Object.assign(item.style, style);
			return item;
		}

		/** 重绘弹窗并把按钮 / Esc 映射成同一个 action 回调。 */
		function paint(phase, { title, paragraphs = [], running = [], notice = null, buttons = [], live = "", onAction, onEscape = null }) {
			pressEscape = onEscape;
			root.dataset.agentGatePhase = phase;
			dialog.replaceChildren();
			const heading = node("h2", title, { margin: "0 0 10px", fontSize: "16px", lineHeight: "24px", fontWeight: "650" });
			heading.id = "dsh-drydock-agent-gate-title";
			dialog.append(heading);
			for (const text of paragraphs) dialog.append(node("p", text, { margin: "0 0 10px" }));
			if (running.length > 0) {
				const list = node("ul", undefined, { margin: "0 0 12px", paddingLeft: "20px", maxHeight: "150px", overflow: "auto" });
				for (const session of running) {
					list.append(node("li", session.id, { fontFamily: "ui-monospace, SFMono-Regular, Consolas, monospace", fontSize: "12px", overflowWrap: "anywhere" }));
				}
				dialog.append(list);
			}
			if (notice) dialog.append(node("p", notice, { margin: "0 0 12px", padding: "8px 10px", borderRadius: "8px", background: "color-mix(in srgb, #d97706 14%, transparent)", color: "CanvasText" }));
			if (live) {
				const status = node("p", live, { margin: "0", fontSize: "12px", opacity: "0.75" });
				status.dataset.agentGateLive = "1";
				status.setAttribute("aria-live", "polite");
				dialog.append(status);
			}
			const row = node("div", undefined, { display: "flex", flexWrap: "wrap", justifyContent: "flex-end", gap: "8px", marginTop: "16px" });
			for (const spec of buttons) row.append(button(spec.action, spec.label, spec.style ?? QUIET_BUTTON, spec.disabled === true, onAction));
			dialog.append(row);
			const focus = row.querySelector("button:not([disabled])");
			if (focus) focus.focus();
		}

		function choose(phase, config) {
			return new Promise((resolve) => {
				const settle = (action) => resolve(action);
				paint(phase, { ...config, onAction: settle, onEscape: () => settle("cancel") });
			});
		}

		/** 等待模式下边轮询边保留「取消 / 立即打断」；任何按钮或轮询结果都只结束一次。 */
		function waitForIdle(sessions, notice, canInterrupt) {
			return new Promise((resolve) => {
				let settled = false;
				let pollTimer = null;
				let clockTimer = null;
				const startedAt = Date.now();
				const done = (value) => {
					if (settled) return;
					settled = true;
					if (pollTimer !== null) cancelSchedule(pollTimer);
					if (clockTimer !== null) cancelSchedule(clockTimer);
					pollTimer = null;
					clockTimer = null;
					pressEscape = null;
					resolve(value);
				};
				const buttons = [
					{ action: "force", label: t("agentGateForce"), style: DANGER_BUTTON, disabled: !canInterrupt },
					{ action: "cancel", label: t("agentGateCancel"), style: QUIET_BUTTON }
				];
				const updateLive = () => {
					const live = dialog.querySelector("[data-agent-gate-live]");
					if (live) live.textContent = `${t("agentGateWaiting")} ${Math.max(0, Math.floor((Date.now() - startedAt) / 1000))}s`;
					clockTimer = schedule(updateLive, 1000);
				};
				paint("waiting", {
					title: t("agentGateTitle"),
					paragraphs: [t("agentGateWaitHint")],
					running: sessions,
					notice,
					live: `${t("agentGateWaiting")} 0s`,
					buttons,
					onAction: (action) => done(action === "cancel" ? "cancel" : action === "force" ? "force" : "cancel"),
					onEscape: () => done("cancel")
				});
				clockTimer = schedule(updateLive, 1000);
				const tick = async () => {
					if (settled) return;
					pollTimer = null;
					try {
						const next = await invoke("agentSessionStatus");
						if (settled) return;
						if (next?.state === "idle" || next?.state === "unsupported") { done("idle"); return; }
						if (next?.state !== "active") { done("retry"); return; }
					} catch {
						if (!settled) done("retry");
						return;
					}
					if (!settled) pollTimer = schedule(tick, Math.max(10, pollMs));
				};
				pollTimer = schedule(tick, Math.max(10, pollMs));
			});
		}

		async function interrupt() {
			// 先重绘再发 RPC：宿主 cancel 后还要等 whenIdle，不能让旧按钮留成可重复点击。
			paint("interrupting", {
				title: t("agentGateInterruptingTitle"),
				paragraphs: [t("agentGateInterrupting")],
				onAction: () => {},
				onEscape: null
			});
			let interruptError = "";
			let result = null;
			try {
				result = await invoke("interruptAgentSessions");
			} catch (error) {
				interruptError = String(error?.message ?? error);
			}
			if (interruptError !== "") return { notice: `${t("agentGateInterruptFailed")} ${interruptError}` };
			if (Array.isArray(result?.remaining) && result.remaining.length > 0) {
				return { notice: `${t("agentGateStillRunning")}${result.reason ? ` ${result.reason}` : ""}` };
			}
			if (result?.state === "idle" || result?.state === "unsupported" || (Array.isArray(result?.interrupted) && result.interrupted.length > 0)) {
				return { notice: null };
			}
			return { notice: t("agentGateStillRunning") };
		}

		try {
			let notice = null;
			while (true) {
				let status;
				try {
					status = await invoke("agentSessionStatus");
				} catch (error) {
					const action = await choose("unknown", {
						title: t("agentGateUnknownTitle"),
						paragraphs: [t("agentGateUnknown"), String(error?.message ?? error)],
						notice,
						buttons: [{ action: "retry", label: t("agentGateRetry"), style: PRIMARY_BUTTON }, { action: "cancel", label: t("agentGateCancel"), style: QUIET_BUTTON }]
					});
					if (action === "retry") { notice = null; continue; }
					throw new AgentSessionGateCancelled(t("agentGateCancelled"));
				}
				if (status?.state === "idle" || status?.state === "unsupported") return;
				if (status?.state !== "active") {
					const action = await choose("unknown", {
						title: t("agentGateUnknownTitle"),
						paragraphs: [t("agentGateUnknown"), ...(status?.reason ? [String(status.reason)] : [])],
						notice,
						buttons: [{ action: "retry", label: t("agentGateRetry"), style: PRIMARY_BUTTON }, { action: "cancel", label: t("agentGateCancel"), style: QUIET_BUTTON }]
					});
					if (action === "retry") { notice = null; continue; }
					throw new AgentSessionGateCancelled(t("agentGateCancelled"));
				}
				const sessions = Array.isArray(status.sessions) ? status.sessions : [];
				const canInterrupt = status.canInterrupt === true;
				const choice = await choose("prompt", {
					title: t("agentGateTitle"),
					paragraphs: [t("agentGateIntro"), t("agentGateRunning")],
					running: sessions,
					notice,
					buttons: [
						{ action: "wait", label: t("agentGateWait"), style: PRIMARY_BUTTON },
						{ action: "force", label: t("agentGateForce"), style: DANGER_BUTTON, disabled: !canInterrupt },
						{ action: "cancel", label: t("agentGateCancel"), style: QUIET_BUTTON }
					]
				});
				if (choice === "cancel") throw new AgentSessionGateCancelled(t("agentGateCancelled"));
				if (choice === "wait") {
					const outcome = await waitForIdle(sessions, notice, canInterrupt);
					if (outcome === "cancel") throw new AgentSessionGateCancelled(t("agentGateCancelled"));
					if (outcome === "idle") return;
					if (outcome === "force") {
						notice = (await interrupt()).notice;
					} else {
						notice = null;
					}
					continue;
				}
				if (choice === "force") {
					notice = (await interrupt()).notice;
				}
			}
		} finally {
			pressEscape = null;
			abortActive = null;
			doc.removeEventListener("keydown", onKeyDown);
			root.remove();
			if (previousFocus && typeof previousFocus.focus === "function" && previousFocus.isConnected) previousFocus.focus();
		}
	}
	return { request, dispose };
}
