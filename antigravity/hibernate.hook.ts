#!/usr/bin/env bun
/**
 * hibernate.hook.ts - Hibernate near Antigravity's 5-hour usage limit (PreInvocation)
 *
 * Before each model invocation, reads the active model group's 5-hour quota
 * (`gemini-5h` or `3p-5h`). At HIBERNATE_PCT% used, sleeps in place at zero
 * token cost until the window resets + buffer, then returns `{}` so the
 * pending invocation proceeds automatically.
 *
 * SIGNAL SOURCES (in order):
 * 1. /tmp/agy-statusline-usage-$USER.json written by antigravity/statusline.ts
 *    from agy's native `statusLine` stdin payload (zero subprocesses).
 * 2. Throttled fallback to `agy usage --json` cached in
 *    /tmp/agy-usage-poll-$USER.json (covers headless `agy -p`, Antigravity App,
 *    or sessions where statusLine omits 5h buckets).
 *
 * CONFIG (env; all optional — ON by default):
 * - HIBERNATE_OFF           : "1" disables entirely.
 * - HIBERNATE_PCT           : hibernate at this 5h utilization % (default 97).
 * - HIBERNATE_BUFFER_SEC    : extra seconds past reset (default 30).
 * - HIBERNATE_MAX_SLEEP_SEC : cap on a single sleep (default 17700 < 18000s hook timeout).
 * - HIBERNATE_STALE_SEC     : ignore usage older than this (default 300).
 * - HIBERNATE_POLL_SEC      : min seconds between `agy usage --json` fallbacks (default 60).
 *
 * FAIL-OPEN: every error path prints `{}` and exits 0. Never terminates a turn.
 */
import { existsSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";

const LOG = "[hibernate]";

export interface QuotaBucket {
	remaining_fraction?: number;
	reset_time?: string | number;
	reset_in_seconds?: number;
}

export interface UsageSnapshot {
	buckets?: Record<string, QuotaBucket>;
	ts?: number;
	attemptedAt?: number;
	source?: string;
}

export interface HibernateDecision {
	sleepSec: number;
	pct: number;
	bucket: string;
	resetMs: number;
}

interface HookInput {
	modelName?: string;
}

function log(msg: string): void {
	process.stderr.write(`${LOG} ${msg}\n`);
}

function envNum(name: string, fallback: number): number {
	const raw = process.env[name];
	if (raw === undefined || raw === "") return fallback;
	const n = Number(raw);
	return Number.isFinite(n) ? n : fallback;
}

function userKey(): string {
	return process.env.USER ?? "anon";
}

export function statuslineUsagePath(): string {
	return process.env.AGY_USAGE_FILE || `/tmp/agy-statusline-usage-${userKey()}.json`;
}

export function pollCachePath(): string {
	return process.env.AGY_POLL_CACHE_FILE || `/tmp/agy-usage-poll-${userKey()}.json`;
}

export function statePath(): string {
	return process.env.AGY_HIBERNATE_STATE || `/tmp/agy-hibernate-${userKey()}`;
}

/**
 * Map an Antigravity model ID or display name to its 5-hour quota bucket.
 * Returns undefined for unrecognized models so we fail open instead of guessing.
 */
export function bucketForModel(modelName: string | undefined): "gemini-5h" | "3p-5h" | undefined {
	if (!modelName) return undefined;
	const m = modelName.trim().toLowerCase();
	if (!m || m === "auto") return undefined;
	if (m.includes("gemini") || m.includes("orchestrator")) return "gemini-5h";
	if (m.includes("claude") || m.includes("gpt") || /^o[134](?:\b|-)/.test(m)) return "3p-5h";
	return undefined;
}

function parseResetMs(v: string | number | undefined): number {
	if (v === undefined || v === "") return NaN;
	const s = String(v).trim();
	if (/^\d+$/.test(s)) {
		const n = Number(s);
		return s.length >= 13 ? n : n * 1000;
	}
	return Date.parse(/(Z|[+-]\d\d:?\d\d)$/.test(s) ? s : `${s}Z`);
}

/**
 * Parse `agy usage --json` stdout into normalized quota buckets keyed by bucket id.
 */
export function parseUsageCliOutput(raw: string): Record<string, QuotaBucket> | undefined {
	let parsed: unknown;
	try {
		parsed = JSON.parse(raw);
	} catch {
		return undefined;
	}
	const data = (parsed as { status?: string; command?: { data?: { groups?: unknown[] } } }) ?? {};
	if (data.status && data.status !== "SUCCESS") return undefined;
	const groups = data.command?.data?.groups;
	if (!Array.isArray(groups)) return undefined;

	const buckets: Record<string, QuotaBucket> = {};
	for (const group of groups) {
		const list = (group as { buckets?: unknown[] })?.buckets;
		if (!Array.isArray(list)) continue;
		for (const item of list) {
			const b = item as {
				id?: unknown;
				remaining_fraction?: unknown;
				reset_time?: unknown;
				reset_in_seconds?: unknown;
			};
			if (typeof b.id !== "string" || !b.id) continue;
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
			buckets[b.id] = entry;
		}
	}
	return Object.keys(buckets).length > 0 ? buckets : undefined;
}

/**
 * Pure decision: given a usage snapshot, active model name, and current epoch ms,
 * decide whether to hibernate and for how many seconds.
 */
export function decideSleepSec(
	snapshot: UsageSnapshot,
	modelName: string | undefined,
	nowMs: number,
): HibernateDecision | undefined {
	const bucketId = bucketForModel(modelName);
	if (!bucketId) return undefined;

	const staleSec = envNum("HIBERNATE_STALE_SEC", 300);
	const ts = Number(snapshot.ts ?? 0);
	if (!Number.isFinite(ts) || ts <= 0 || nowMs / 1000 - ts > staleSec) return undefined;

	const bucket = snapshot.buckets?.[bucketId];
	if (!bucket) return undefined;

	const rem = Number(bucket.remaining_fraction ?? NaN);
	if (!Number.isFinite(rem) || rem < 0 || rem > 1) return undefined;

	const pct = Math.round((1 - rem) * 1e6) / 1e4;
	const pctThreshold = envNum("HIBERNATE_PCT", 97);
	if (pct < pctThreshold) return undefined;

	let resetMs = parseResetMs(bucket.reset_time);
	if (!Number.isFinite(resetMs)) {
		const inSec = Number(bucket.reset_in_seconds ?? NaN);
		if (Number.isFinite(inSec) && inSec > 0) resetMs = ts * 1000 + inSec * 1000;
	}
	if (!Number.isFinite(resetMs)) return undefined;

	const bufferSec = envNum("HIBERNATE_BUFFER_SEC", 30);
	const maxSleepSec = envNum("HIBERNATE_MAX_SLEEP_SEC", 17700);
	let sleepSec = (resetMs - nowMs) / 1000 + bufferSec;
	if (sleepSec <= 0) return undefined;
	if (sleepSec > maxSleepSec) sleepSec = maxSleepSec;
	return { sleepSec, pct, bucket: bucketId, resetMs };
}

function readJsonFile(path: string): UsageSnapshot | undefined {
	try {
		return JSON.parse(readFileSync(path, "utf8")) as UsageSnapshot;
	} catch {
		return undefined;
	}
}

function writeJsonAtomic(path: string, value: UsageSnapshot): void {
	const tmp = `${path}.${process.pid}`;
	try {
		writeFileSync(tmp, JSON.stringify(value));
		renameSync(tmp, path);
	} catch {
		try {
			unlinkSync(tmp);
		} catch {
			/* ignore */
		}
	}
}

function resolveAgyBin(): string {
	if (process.env.AGY_BIN) return process.env.AGY_BIN;
	const local = `${process.env.HOME ?? ""}/.local/bin/agy`;
	if (existsSync(local)) return local;
	return "agy";
}

function readFreshSnapshot(bucketId: string, nowMs: number): UsageSnapshot | undefined {
	const nowSec = Math.floor(nowMs / 1000);
	const staleSec = envNum("HIBERNATE_STALE_SEC", 300);

	// 1. Live statusLine file (fast path: zero subprocesses).
	const live = readJsonFile(statuslineUsagePath());
	if (
		live &&
		typeof live.ts === "number" &&
		nowSec - live.ts <= staleSec &&
		live.buckets?.[bucketId]?.remaining_fraction !== undefined
	) {
		return live;
	}

	// 2. Throttled `agy usage --json` fallback (App, headless `agy -p`, or statusLine without 5h bucket).
	const pollSec = envNum("HIBERNATE_POLL_SEC", 60);
	const pollPath = pollCachePath();
	const cached = readJsonFile(pollPath);
	if (cached && typeof cached.attemptedAt === "number" && nowSec - cached.attemptedAt < pollSec) {
		return cached;
	}

	// Stamp attemptedAt before returning so failing probes are still throttled.
	let buckets: Record<string, QuotaBucket> | undefined;
	try {
		const res = Bun.spawnSync([resolveAgyBin(), "usage", "--json"], {
			stdout: "pipe",
			stderr: "ignore",
			timeout: 15_000,
			env: { ...process.env, HIBERNATE_OFF: "1" },
		});
		if (res.exitCode === 0) {
			buckets = parseUsageCliOutput(res.stdout.toString());
		}
	} catch {
		/* fail open */
	}

	const next: UsageSnapshot = buckets
		? { buckets, ts: nowSec, attemptedAt: nowSec, source: "agy-usage" }
		: { buckets: cached?.buckets, ts: cached?.ts, attemptedAt: nowSec, source: cached?.source };
	writeJsonAtomic(pollPath, next);
	return next;
}

export function publishState(wakeAtSec: number, pct: number, bucket: string, pid = process.pid): void {
	const path = statePath();
	const tmp = `${path}.${pid}`;
	try {
		writeFileSync(tmp, `${Math.round(wakeAtSec)} ${Math.round(pct)} ${bucket} ${pid}\n`);
		renameSync(tmp, path);
	} catch {
		try {
			unlinkSync(tmp);
		} catch {
			/* banner is courtesy only */
		}
	}
}

export function clearState(pid = process.pid): void {
	const path = statePath();
	try {
		const parts = readFileSync(path, "utf8").trim().split(/\s+/);
		if (parts[3] === String(pid)) unlinkSync(path);
	} catch {
		/* already gone or owned by another sleeping hook */
	}
}

async function main(): Promise<void> {
	let input: HookInput = {};
	try {
		const raw = await Bun.stdin.text();
		if (raw.trim()) input = JSON.parse(raw) as HookInput;
	} catch {
		/* fail open */
	}

	if (process.env.HIBERNATE_OFF === "1") return;

	const bucketId = bucketForModel(input.modelName);
	if (!bucketId) return;

	const nowMs = Date.now();
	const snapshot = readFreshSnapshot(bucketId, nowMs);
	if (!snapshot) return;

	const decision = decideSleepSec(snapshot, input.modelName, nowMs);
	if (!decision) return;

	const resetLocal = new Date(decision.resetMs).toLocaleTimeString();
	const mins = Math.round(decision.sleepSec / 60);
	const pctStr = Math.round(decision.pct);
	log(
		`Antigravity is hibernating — ${decision.bucket} hit ${pctStr}% ` +
			`(limit ${envNum("HIBERNATE_PCT", 97)}%). ` +
			`Pausing ~${mins} min until ${resetLocal}, then resuming automatically.`,
	);

	const wakeAtSec = Date.now() / 1000 + decision.sleepSec;
	publishState(wakeAtSec, decision.pct, decision.bucket);

	const onSignal = () => {
		clearState();
		process.stdout.write("{}\n");
		process.exit(0);
	};
	for (const sig of ["SIGINT", "SIGTERM", "SIGHUP"] as const) {
		process.once(sig, onSignal);
	}

	await new Promise((resolve) => setTimeout(resolve, decision.sleepSec * 1000));

	clearState();
	log(`Woke after ${decision.bucket} reset (${resetLocal}); resuming.`);
}

if (import.meta.main) {
	try {
		await main();
	} catch {
		/* fail open */
	}
	process.stdout.write("{}\n");
	process.exit(0);
}
