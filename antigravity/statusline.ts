#!/usr/bin/env bun
/**
 * statusline.ts - Decorated Antigravity CLI status bar + hibernate.hook.ts bridge
 *
 * Responsive 4-mode layout matching claude/statusline/statusline.ts:
 *   nano (<35), micro (35-54), mini (55-79), normal (80+)
 *
 * Reuses claude/statusline/git.ts and claude/statusline/refresh.ts for
 * zero-subprocess steady-state git, location, weather, and quote data, and
 * republishes agy's native `quota` JSON to /tmp/agy-statusline-usage-$USER.json
 * so hibernate.hook.ts checks 5h quota without launching subprocesses.
 */
import { spawn } from "node:child_process";
import { readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { gitInfo, lastCommit } from "../claude/statusline/git.ts";
import { CACHE_DIR, type Item, type Shared, isDue, lockHeld, readShared } from "../claude/statusline/refresh.ts";
import { bucketForModel, type QuotaBucket } from "./hibernate.hook.ts";

const HOME = process.env.HOME ?? "";
const TZ = process.env.STATUSLINE_TZ || Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";

// ─── Colors (matching claude/statusline/statusline.ts) ────────────────────────
const RESET = "\x1b[0m";
const rgb = (r: number, g: number, b: number) => `\x1b[38;2;${r};${g};${b}m`;
const SLATE_300 = rgb(203, 213, 225);
const SLATE_400 = rgb(148, 163, 184);
const SLATE_600 = rgb(71, 85, 105);
const EMERALD = rgb(74, 222, 128);
const ROSE = rgb(251, 113, 133);
const ORANGE = rgb(251, 146, 60);
const AMBER = rgb(251, 191, 36);
const DARK_RED = rgb(180, 40, 40);
const GIT_PRIMARY = rgb(56, 189, 248);
const GIT_VALUE = rgb(186, 230, 253);
const GIT_DIR = rgb(147, 197, 253);
const GIT_STASH = rgb(165, 180, 252);
const GIT_AGE = rgb(96, 165, 250);
const CTX_PRIMARY = rgb(129, 140, 248);
const CTX_SECONDARY = rgb(165, 180, 252);
const CTX_EMPTY = rgb(75, 82, 95);
const USAGE_PRIMARY = rgb(194, 139, 62);
const USAGE_LABEL = rgb(168, 113, 50);
const USAGE_RESET = rgb(148, 163, 184);
const QUOTE_PRIMARY = rgb(252, 211, 77);
const QUOTE_AUTHOR = rgb(180, 140, 60);
const BRAND = rgb(59, 130, 246);
const HDR_CITY = rgb(37, 99, 235);
const HDR_STATE = rgb(125, 211, 252);
const HDR_TIME = rgb(96, 165, 250);
const HDR_WEATHER = rgb(135, 206, 235);
const HDR_SESSION = rgb(120, 135, 160);
const BAR = ` ${SLATE_600}│${RESET} `;

const usageColor = (pct: number) => (pct >= 80 ? ROSE : pct >= 60 ? ORANGE : pct >= 40 ? AMBER : EMERALD);

function userKey(): string {
	return process.env.USER ?? "anon";
}

function usagePath(): string {
	return process.env.AGY_USAGE_FILE || `/tmp/agy-statusline-usage-${userKey()}.json`;
}

function statePath(): string {
	return process.env.AGY_HIBERNATE_STATE || `/tmp/agy-hibernate-${userKey()}`;
}

// ─── Time formatting ─────────────────────────────────────────────────────────
const zoneParts = new Intl.DateTimeFormat("en-US", {
	timeZone: TZ,
	year: "numeric",
	month: "short",
	day: "numeric",
	weekday: "short",
	hour: "2-digit",
	minute: "2-digit",
	hourCycle: "h23",
});

function zoned(epoch: number): Record<string, string> {
	return Object.fromEntries(zoneParts.formatToParts(new Date(epoch * 1000)).map((p) => [p.type, p.value]));
}

function formatResetTime(epoch: number, nowSec: number): string {
	if (epoch <= nowSec) return "now";
	const r = zoned(epoch);
	const t = zoned(nowSec);
	const hhmm = `${r.hour}${r.minute}`;
	if (r.year === t.year && r.month === t.month && r.day === t.day) return `TODAY@${hhmm}`;
	if (epoch - nowSec >= 6 * 86400) return `${r.month.toUpperCase()}${r.day}@${hhmm}`;
	return `${r.weekday.toUpperCase()}@${hhmm}`;
}

function toEpoch(ts: string | number | undefined, resetInSec: number | undefined, nowSec: number): number {
	if (ts !== undefined && ts !== "") {
		if (typeof ts === "number" || /^\d+$/.test(ts)) {
			const n = Number(ts);
			return String(ts).length >= 13 ? Math.floor(n / 1000) : n;
		}
		const ms = Date.parse(/(Z|[+-]\d\d:?\d\d)$/.test(ts) ? ts : `${ts}Z`);
		if (!Number.isNaN(ms)) return Math.floor(ms / 1000);
	}
	if (typeof resetInSec === "number" && Number.isFinite(resetInSec) && resetInSec > 0) {
		return nowSec + Math.round(resetInSec);
	}
	return 0;
}

function flag(cc: string): string {
	if (!/^[A-Z]{2}$/.test(cc)) return "🌐";
	return String.fromCodePoint(...[...cc].map((c) => 0x1f1e6 + c.charCodeAt(0) - 65));
}

function contextBar(width: number, pct: number): string {
	const filled = Math.max(0, Math.floor((pct * width) / 100));
	const m1 = Math.floor(width / 3);
	const m2 = Math.floor((2 * width) / 3);
	const cells: string[] = [];
	for (let i = 1; i <= width; i++) {
		const color =
			i === m1 ? ORANGE : i === m2 ? DARK_RED : i > filled ? CTX_EMPTY : i < m1 ? EMERALD : i < m2 ? ORANGE : DARK_RED;
		cells.push(`${color}⛁${RESET}`);
	}
	return cells.join(width <= 20 ? " " : "");
}

// ─── Quota normalization + publishing ────────────────────────────────────────
export function normalizeQuota(quota: unknown): Record<string, QuotaBucket> {
	if (!quota || typeof quota !== "object" || Array.isArray(quota)) return {};
	const buckets: Record<string, QuotaBucket> = {};
	for (const [id, raw] of Object.entries(quota as Record<string, unknown>)) {
		if (!raw || typeof raw !== "object") continue;
		const b = raw as Record<string, unknown>;
		const entry: QuotaBucket = {};
		if (typeof b.remaining_fraction === "number" && Number.isFinite(b.remaining_fraction)) {
			entry.remaining_fraction = b.remaining_fraction;
		}
		if (typeof b.reset_time === "string" || typeof b.reset_time === "number") {
			entry.reset_time = b.reset_time;
		}
		if (typeof b.reset_in_seconds === "number" && Number.isFinite(b.reset_in_seconds)) {
			entry.reset_in_seconds = b.reset_in_seconds;
		}
		if (Object.keys(entry).length > 0) buckets[id] = entry;
	}
	return buckets;
}

export function publishQuota(quota: unknown, nowSec: number, path = usagePath()): boolean {
	const buckets = normalizeQuota(quota);
	if (Object.keys(buckets).length === 0) return false;

	const tmp = `${path}.${process.pid}`;
	try {
		writeFileSync(tmp, JSON.stringify({ buckets, ts: nowSec, source: "statusline" }));
		renameSync(tmp, path);
		return true;
	} catch {
		try {
			unlinkSync(tmp);
		} catch {
			/* best-effort */
		}
		return false;
	}
}

export function renderHibernationBanner(
	rawState: string | undefined,
	nowSec: number,
	termWidth: number,
	isAlive: (pid: number) => boolean = (pid) => {
		try {
			process.kill(pid, 0);
			return true;
		} catch {
			return false;
		}
	},
): string | undefined {
	if (!rawState) return undefined;
	const [untilS = "", pctS = "", bucketS = "", pidS = ""] = rawState.trim().split(/\s+/);
	if (!/^\d+$/.test(untilS) || !/^\d+$/.test(pidS) || Number(pidS) <= 0) return undefined;
	if (!isAlive(Number(pidS))) return undefined;

	const left = Number(untilS) - nowSec;
	if (left <= 0 || left > 18000) return undefined;

	const pct = /^\d+$/.test(pctS) ? pctS : "?";
	const bucket = /^[a-z0-9-]+$/i.test(bucketS) ? bucketS : "5h";
	const h = Math.floor(left / 3600);
	const m = Math.floor((left % 3600) / 60);
	const eta = h > 0 ? `${h}h${m}m` : left < 60 ? "<1m" : `${m}m`;

	if (termWidth >= 78) {
		return (
			`${QUOTE_PRIMARY}HIBERNATING${RESET}${BAR}` +
			`${USAGE_PRIMARY}${bucket} ${pct}%${RESET} ${SLATE_600}·${RESET} ` +
			`${QUOTE_PRIMARY}resumes in ${eta}${RESET} ${SLATE_600}(${formatResetTime(Number(untilS), nowSec)})${RESET} ` +
			`${SLATE_600}· no action needed${RESET}`
		);
	}
	return `${QUOTE_PRIMARY}HIBERNATING${RESET} ${SLATE_600}·${RESET} ${QUOTE_PRIMARY}${eta}${RESET}`;
}

export interface AgyStatusInput {
	cwd?: string;
	conversation_title?: string;
	model?: { id?: string; display_name?: string; effort?: string } | null;
	workspace?: { current_dir?: string; project_dir?: string };
	context_window?: { used_percentage?: number; context_window_size?: number };
	quota?: Record<string, QuotaBucket>;
	cycle_mode?: string;
	sandbox?: { enabled?: boolean };
	subagents?: Array<{ status?: string }>;
	artifact_count?: number;
	task_count?: number;
	pending_input_count?: number;
	tool_confirmation_pending?: boolean;
	plan_tier?: string;
	email?: string;
	terminal_width?: number;
}

function formatCommandsRow(termWidth: number): string {
	const cmd = (name: string, cue?: string) =>
		cue ? `${CTX_SECONDARY}${name}${RESET} ${SLATE_600}${cue}${RESET}` : `${CTX_SECONDARY}${name}${RESET}`;
	const dot = ` ${SLATE_600}·${RESET} `;
	const items =
		termWidth >= 102
			? [
					cmd("/boost", "deep"),
					cmd("/goal", "auto"),
					cmd("/swarm", "peers"),
					cmd("/teamwork"),
					cmd("/run-workflow"),
					cmd("/plan"),
					cmd("/grill-me"),
					cmd("/effort"),
				]
			: termWidth >= 88
				? [
						cmd("/boost"),
						cmd("/goal"),
						cmd("/swarm"),
						cmd("/teamwork"),
						cmd("/run-workflow"),
						cmd("/plan"),
						cmd("/grill-me"),
						cmd("/effort"),
					]
				: [cmd("/boost"), cmd("/goal"), cmd("/swarm"), cmd("/run-workflow"), cmd("/plan"), cmd("/grill-me"), cmd("/effort")];
	return `${SLATE_400}CMDS:${RESET} ${items.join(dot)}`;
}

export function renderStatusLine(
	input: AgyStatusInput,
	opts: { nowSec: number; shared: Shared; rawHibernate?: string; isAlive?: (pid: number) => boolean },
): string {
	const { nowSec, shared, rawHibernate, isAlive } = opts;
	const currentDir = input.workspace?.current_dir || input.cwd || ".";
	const modelRaw = input.model?.display_name || input.model?.id || "";
	const modelDisp = modelRaw || "—";
	const contextPct = Number.isFinite(input.context_window?.used_percentage)
		? Number(input.context_window!.used_percentage)
		: 0;
	const cwd = HOME && currentDir.startsWith(HOME) ? `~${currentDir.slice(HOME.length)}` : currentDir;

	const cols =
		typeof input.terminal_width === "number" && input.terminal_width > 0
			? Math.floor(input.terminal_width)
			: Math.floor(Number(process.env.COLUMNS));
	const termWidth = cols > 0 ? cols : 80;
	const mode = termWidth < 35 ? "nano" : termWidth < 55 ? "micro" : termWidth < 80 ? "mini" : "normal";
	const contentWidth = Math.max(10, Math.min(termWidth, 72));
	const sepSolid = `${SLATE_600}${"─".repeat(contentWidth)}${RESET}`;
	const sepDashed = `${SLATE_600}${"┄".repeat(contentWidth)}${RESET}`;

	const accountBase = process.env.STATUSLINE_ACCOUNT || input.email || "agy";
	const label =
		!process.env.STATUSLINE_ACCOUNT && input.email && input.plan_tier
			? `${input.email} (${input.plan_tier})`
			: accountBase;

	const loc = shared.location;
	const city = mode === "mini" || mode === "normal" ? (loc ? loc.city.toUpperCase() : "UNKNOWN") : "";
	const state = loc?.region.toUpperCase() ?? "";
	const weather = shared.weather?.text ?? "—";

	const pad2 = (n: number) => String(n).padStart(2, "0");
	const d = new Date(nowSec * 1000);
	const clock = `${pad2(d.getHours())}:${pad2(d.getMinutes())} ${SLATE_600}${pad2(d.getUTCHours())}:${pad2(d.getUTCMinutes())} UTC`;

	const out: string[] = [];
	const banner = renderHibernationBanner(rawHibernate, nowSec, termWidth, isAlive);
	if (banner) out.push(banner);

	const confirmBadge = input.tool_confirmation_pending ? `${ROSE}CONFIRM${RESET}` : "";
	const git = gitInfo(currentDir, CACHE_DIR);
	const pctInt = Math.trunc(contextPct);
	const pctColor = usageColor(pctInt);

	if (mode !== "normal") {
		let age = "";
		if (git && mode !== "nano") {
			const commit = lastCommit(git, CACHE_DIR);
			const s = nowSec - commit;
			if (commit > 0) {
				age = s < 60 ? "now" : s < 3600 ? `${Math.floor(s / 60)}m` : s < 86400 ? `${Math.floor(s / 3600)}h` : `${Math.floor(s / 86400)}d`;
			}
		}
		const ageSeg = age ? ` ${GIT_AGE}${age}${RESET}` : "";
		const brandPct = `${confirmBadge ? `${confirmBadge} ` : ""}${BRAND}${label}${RESET} ${CTX_PRIMARY}◉${RESET}${pctColor}${pctInt}%${RESET}`;
		if (mode === "nano") {
			out.push(brandPct);
			if (git) out.push(`${GIT_PRIMARY}◈${RESET}${GIT_VALUE}${git.branch}${RESET}`);
		} else if (mode === "micro") {
			out.push(brandPct, `${GIT_PRIMARY}◈${RESET}${GIT_VALUE}${git?.branch || "—"}${RESET}${ageSeg}`);
		} else {
			out.push(
				`${confirmBadge ? `${confirmBadge}${BAR}` : ""}${SLATE_300}${modelDisp}${RESET}${BAR}${GIT_DIR}${cwd}${RESET}`,
				`${BRAND}${label}${RESET}${BAR}${HDR_CITY}${city}${RESET}${BAR}${HDR_TIME}${clock}${RESET}${BAR}${HDR_WEATHER}${weather}${RESET}`,
				`${CTX_PRIMARY}◉${RESET} ${contextBar(20, pctInt)} ${pctColor}${pctInt}%${RESET}`,
				`${GIT_PRIMARY}◈${RESET} ${GIT_VALUE}${git?.branch || "—"}${RESET}${ageSeg}${git && git.stash > 0 ? ` ${GIT_STASH}⊡${git.stash}${RESET}` : ""}`,
			);
		}
	} else {
		const maxLen = Number(process.env.STATUSLINE_SESSION_MAX_LEN || 32);
		const chars = [...(input.conversation_title ?? "").toUpperCase()];
		const title = chars.length > maxLen ? `${chars.slice(0, maxLen - 1).join("")}…` : chars.join("");

		out.push(
			`${confirmBadge ? `${confirmBadge}${BAR}` : ""}${SLATE_300}${modelDisp}${RESET}${title ? `${BAR}${HDR_SESSION}${title}${RESET}` : ""}${BAR}${GIT_DIR}${cwd}${RESET}` +
				(git ? `${BAR}${GIT_PRIMARY}◈${RESET}${GIT_VALUE}${git.branch}${RESET}` : ""),
		);

		let hdrLoc = "";
		if (city) {
			hdrLoc = `${loc ? flag(loc.cc) : "🌐"} ${HDR_CITY}${city}${RESET}`;
			if (state) hdrLoc += `${SLATE_600}, ${RESET}${HDR_STATE}${state}${RESET}`;
		}
		out.push(`${BRAND}${label}${RESET}${BAR}${hdrLoc}  ${HDR_TIME}${clock}${RESET}  ${HDR_WEATHER}${weather}${RESET}`, sepDashed);

		const barWidth = Math.max(16, contentWidth - 11 - (String(pctInt).length + 2));
		out.push(`${CTX_SECONDARY}CONTEXT:${RESET} ${contextBar(barWidth, pctInt)} ${pctColor}${pctInt}%${RESET}`, sepSolid);

		// ─── Usage & session row ─────────────────────────────────────────────
		const buckets = normalizeQuota(input.quota);
		const target5h = bucketForModel(input.model?.id || input.model?.display_name) ?? "gemini-5h";
		const is3p = target5h === "3p-5h";
		const b5 = buckets[target5h];
		const b7 = buckets[is3p ? "3p-weekly" : "gemini-weekly"];

		const fmtReset = (b: QuotaBucket | undefined) => {
			const e = toEpoch(b?.reset_time, b?.reset_in_seconds, nowSec);
			if (e <= 0) return `${USAGE_LABEL}—${RESET}`;
			const [day, time] = formatResetTime(e, nowSec).split("@");
			return time ? `${USAGE_LABEL}${day}${RESET}${SLATE_600}@${RESET}${USAGE_LABEL}${time}${RESET}` : `${USAGE_LABEL}${day}${RESET}`;
		};

		const segments: string[] = [];
		if (b5?.remaining_fraction !== undefined || b7?.remaining_fraction !== undefined) {
			const parts: string[] = [];
			if (b5?.remaining_fraction !== undefined) {
				const u5 = Math.round((1 - b5.remaining_fraction) * 100);
				parts.push(`${USAGE_RESET}USE: 5HR:${RESET} ${usageColor(u5)}${u5}%${RESET} ${USAGE_RESET}↻${RESET}${fmtReset(b5)}`);
			}
			if (b7?.remaining_fraction !== undefined) {
				const u7 = Math.round((1 - b7.remaining_fraction) * 100);
				const prefix = parts.length === 0 ? `${USAGE_RESET}USE: WEEK:${RESET}` : `${USAGE_RESET}WEEK:${RESET}`;
				parts.push(`${prefix} ${usageColor(u7)}${u7}%${RESET} ${USAGE_RESET}↻${RESET}${fmtReset(b7)}`);
			}
			const poolTag = is3p ? "3P" : "GEMINI";
			segments.push(`${parts.join(BAR)} ${SLATE_600}(${RESET}${USAGE_PRIMARY}${poolTag}${RESET}${SLATE_600})${RESET}`);
		}

		const meta: string[] = [];
		if (input.cycle_mode) meta.push(`${USAGE_PRIMARY}${input.cycle_mode}${RESET}`);
		if (input.sandbox?.enabled) meta.push(`${EMERALD}sandbox${RESET}`);
		const runningSubs = (input.subagents ?? []).filter((s) => s.status === "running").length;
		if (runningSubs > 0) meta.push(`${USAGE_PRIMARY}${runningSubs}${RESET} ${USAGE_RESET}subagent${runningSubs === 1 ? "" : "s"}${RESET}`);
		if ((input.task_count ?? 0) > 0) meta.push(`${USAGE_PRIMARY}${input.task_count}${RESET} ${USAGE_RESET}task${input.task_count === 1 ? "" : "s"}${RESET}`);
		if ((input.artifact_count ?? 0) > 0) meta.push(`${USAGE_PRIMARY}${input.artifact_count}${RESET} ${USAGE_RESET}artifact${input.artifact_count === 1 ? "" : "s"}${RESET}`);
		if ((input.pending_input_count ?? 0) > 0) meta.push(`${AMBER}${input.pending_input_count} queued${RESET}`);
		if (meta.length > 0) segments.push(meta.join(` ${SLATE_600}•${RESET} `));

		if (segments.length > 0) out.push(segments.join(BAR), sepSolid);

		// ─── Power-command reminders ─────────────────────────────────────────
		out.push(formatCommandsRow(termWidth));

		// ─── Quote ───────────────────────────────────────────────────────────
		const q = shared.quote;
		if (q?.text && typeof q.author === "string") {
			out.push(sepDashed);
			const width = Math.min(termWidth, 120);
			if (q.text.length + q.author.length + 6 <= width) {
				out.push(`${SLATE_400}"${q.text}"${RESET} ${QUOTE_AUTHOR}—${q.author}${RESET}`);
			} else {
				let at = Math.min(Math.max(width - 8, 40), q.text.length);
				while (at > 10 && q.text[at] !== " ") at--;
				out.push(
					`${SLATE_400}"${q.text.slice(0, at)}${RESET}`,
					`  ${SLATE_400}${q.text.slice(at + 1)}"${RESET} ${QUOTE_AUTHOR}—${q.author}${RESET}`,
				);
			}
		}
	}

	return `${out.join("\n")}\n`;
}

async function main(): Promise<void> {
	let input: AgyStatusInput = {};
	try {
		const raw = await Bun.stdin.text();
		if (raw.trim()) input = JSON.parse(raw);
	} catch {
		/* render from defaults */
	}

	const nowSec = Math.floor(Date.now() / 1000);
	// Republish quota before any rendering/width branching so narrow panes still feed hibernate.hook.ts.
	publishQuota(input.quota, nowSec);

	const shared = readShared();
	const cols =
		typeof input.terminal_width === "number" && input.terminal_width > 0
			? Math.floor(input.terminal_width)
			: Math.floor(Number(process.env.COLUMNS));
	const termWidth = cols > 0 ? cols : 80;
	const mode = termWidth < 35 ? "nano" : termWidth < 55 ? "micro" : termWidth < 80 ? "mini" : "normal";

	const wants: Item[] = [];
	if (mode === "mini" || mode === "normal") wants.push("location", "weather");
	if (mode === "normal") wants.push("quote");
	const due = wants.filter((i) => isDue(i, shared, nowSec));
	if (due.length > 0 && process.env.STATUSLINE_OFFLINE !== "1" && !lockHeld(nowSec)) {
		const refresher = join(import.meta.dir, "..", "claude", "statusline", "refresh.ts");
		spawn(process.execPath, [refresher, ...due], { detached: true, stdio: "ignore" }).unref();
	}

	let rawHibernate: string | undefined;
	try {
		rawHibernate = readFileSync(statePath(), "utf8");
	} catch {
		/* not hibernating */
	}

	process.stdout.write(renderStatusLine(input, { nowSec, shared, rawHibernate }));
}

if (import.meta.main) {
	await main();
}
