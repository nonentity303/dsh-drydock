/**
 * shadow-budget.mjs — 更新预演（shadow boot）与自更新共用的预算常量（1.2.5 性能修复）。
 *
 * 施工前口径（来自审计报告 2026-12-22）：
 * - 默认预演预算 180 s（UI / CLI / worker 对齐；worker 旧默认 90 s 是 P2-1）。
 * - 进入启动阶段前至少留 15 s，否则不 spawn 引擎，直接以 budget-exhausted 收口（P1-5）。
 * - stop/cleanup 预留 15 s，计入总预算，避免“180 s 到了再花 0.5 s 收尾”的边界（P1-5）。
 * - 已通过预演的结果最多复用 10 min；spec 变化 / 失败 / 过期一律 fail-closed 重跑（P1-1）。
 */
export const SHADOW_DEFAULT_TIMEOUT_MS = 180000;
export const SHADOW_MIN_START_MS = 15000;
export const SHADOW_CLEANUP_RESERVE_MS = 15000;
export const SHADOW_REUSE_TTL_MS = 10 * 60 * 1000;
