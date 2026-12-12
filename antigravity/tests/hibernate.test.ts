import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	bucketForModel,
	decideSleepSec,
	parseUsageCliOutput,
	type UsageSnapshot,
} from "../hibernate.hook.ts";
import { publishQuota, renderHibernationBanner, renderStatusLine } from "../statusline.ts";
import { formatTitle } from "../title.ts";

const NOW = 1_800_000_000_000;
const NOW_SEC = Math.floor(NOW / 1000);
const HOOK_PATH = join(import.meta.dir, "..", "hibernate.hook.ts");
const STATUSLINE_PATH = join(import.meta.dir, "..", "statusline.ts");

const ENV_KEYS = [
	"HIBERNATE_OFF",
	"HIBERNATE_PCT",
	"HIBERNATE_BUFFER_SEC",
	"HIBERNATE_MAX_SLEEP_SEC",
	"HIBERNATE_STALE_SEC",
	"HIBERNATE_POLL_SEC",
] as const;

const savedEnv = new Map<string, string | undefined>();
let tempDirs: string[] = [];

function makeTempDir(): string {
	const dir = mkdtempSync(join(tmpdir(), "agy-hibernate-test-"));
	tempDirs.push(dir);
	return dir;
}

beforeEach(() => {
	for (const key of ENV_KEYS) {
		savedEnv.set(key, process.env[key]);
		delete process.env[key];
	}
});

afterEach(() => {
	for (const key of ENV_KEYS) {
		const value = savedEnv.get(key);
		if (value === undefined) delete process.env[key];
		else process.env[key] = value;
	}
	savedEnv.clear();
	for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
	tempDirs = [];
});

function snapshotWith(
	bucket: string,
	remainingFraction: number | undefined,
	resetTime: string | number | undefined,
	extra: { ts?: number; resetInSeconds?: number } = {},
): UsageSnapshot {
	return {
		ts: extra.ts ?? NOW_SEC,
		buckets: {
			[bucket]: {
				...(remainingFraction !== undefined ? { remaining_fraction: remainingFraction } : {}),
				...(resetTime !== undefined ? { reset_time: resetTime } : {}),
				...(extra.resetInSeconds !== undefined ? { reset_in_seconds: extra.resetInSeconds } : {}),
			},
		},
	};
}

describe("bucketForModel", () => {
	test("maps Gemini and Orchestrator models to gemini-5h", () => {
		expect(bucketForModel("gemini-4-neon-high")).toBe("gemini-5h");
		expect(bucketForModel("gemini-4-carbon-medium")).toBe("gemini-5h");
		expect(bucketForModel("gemini-4-hydrogen-low")).toBe("gemini-5h");
		expect(bucketForModel("gemini-pro-orchestrator-neon")).toBe("gemini-5h");
		expect(bucketForModel("Orchestrator (Carbon)")).toBe("gemini-5h");
	});

	test("maps third-party Claude and GPT models to 3p-5h", () => {
		expect(bucketForModel("claude-opus-5-5-high")).toBe("3p-5h");
		expect(bucketForModel("claude-sonnet-5-5-medium")).toBe("3p-5h");
		expect(bucketForModel("gpt-5")).toBe("3p-5h");
		expect(bucketForModel("o3-mini")).toBe("3p-5h");
	});

	test("returns undefined for unknown or auto models", () => {
		expect(bucketForModel(undefined)).toBeUndefined();
		expect(bucketForModel("")).toBeUndefined();
		expect(bucketForModel("auto")).toBeUndefined();
		expect(bucketForModel("mystery-model")).toBeUndefined();
	});
});

describe("parseUsageCliOutput", () => {
	test("parses agy usage --json output", () => {
		const raw = JSON.stringify({
			status: "SUCCESS",
			command: {
				name: "usage",
				data: {
					groups: [
						{
							name: "Gemini Models",
							buckets: [
								{
									id: "gemini-weekly",
									window: "weekly",
									remaining_fraction: 0.43,
									reset_time: "2026-12-14T14:51:27Z",
								},
								{
									id: "gemini-5h",
									window: "5h",
									remaining_fraction: 0.02,
									reset_time: "2026-12-10T07:23:59Z",
								},
							],
						},
						{
							name: "Claude and GPT models",
							buckets: [{ id: "3p-5h", window: "5h", remaining_fraction: 1 }],
						},
					],
				},
			},
		});
		const parsed = parseUsageCliOutput(raw);
		expect(parsed).toEqual({
			"gemini-weekly": { remaining_fraction: 0.43, reset_time: "2026-12-14T14:51:27Z" },
			"gemini-5h": { remaining_fraction: 0.02, reset_time: "2026-12-10T07:23:59Z" },
			"3p-5h": { remaining_fraction: 1 },
		});
	});

	test("returns undefined on non-success or malformed JSON", () => {
		expect(parseUsageCliOutput("not json")).toBeUndefined();
		expect(parseUsageCliOutput(JSON.stringify({ status: "ERROR" }))).toBeUndefined();
	});
});

describe("decideSleepSec", () => {
	const inOneHourIso = new Date(NOW + 3_600_000).toISOString();

	test("sleeps at 97% used until reset plus buffer", () => {
		const decision = decideSleepSec(snapshotWith("gemini-5h", 0.03, inOneHourIso), "gemini-4-neon-high", NOW);
		expect(decision?.sleepSec).toBeCloseTo(3630, 5);
		expect(decision?.pct).toBeCloseTo(97, 5);
		expect(decision?.bucket).toBe("gemini-5h");
	});

	test("proceeds below 97% used", () => {
		expect(decideSleepSec(snapshotWith("gemini-5h", 0.031, inOneHourIso), "gemini-4-neon-high", NOW)).toBeUndefined();
	});

	test("handles binary float boundaries like 1 - 0.07 cleanly", () => {
		process.env.HIBERNATE_PCT = "93";
		const decision = decideSleepSec(snapshotWith("gemini-5h", 0.07, inOneHourIso), "gemini-4-neon-high", NOW);
		expect(decision?.pct).toBe(93);
		expect(decision?.sleepSec).toBe(3630);
	});

	test("routes third-party models only to 3p-5h and ignores gemini-5h", () => {
		expect(decideSleepSec(snapshotWith("gemini-5h", 0.01, inOneHourIso), "claude-opus-5-5-high", NOW)).toBeUndefined();
		const decision = decideSleepSec(snapshotWith("3p-5h", 0.01, inOneHourIso), "claude-opus-5-5-high", NOW);
		expect(decision?.bucket).toBe("3p-5h");
		expect(decision?.sleepSec).toBeCloseTo(3630, 5);
	});

	test("ignores weekly bucket", () => {
		expect(decideSleepSec(snapshotWith("gemini-weekly", 0.0, inOneHourIso), "gemini-4-neon-high", NOW)).toBeUndefined();
	});

	test("ignores stale snapshot", () => {
		const stale = snapshotWith("gemini-5h", 0.01, inOneHourIso, { ts: NOW_SEC - 301 });
		expect(decideSleepSec(stale, "gemini-4-neon-high", NOW)).toBeUndefined();
	});

	test("proceeds after reset plus buffer elapses, sleeps remainder inside buffer", () => {
		const elapsed = new Date(NOW - 30_000).toISOString();
		expect(decideSleepSec(snapshotWith("gemini-5h", 0.01, elapsed), "gemini-4-neon-high", NOW)).toBeUndefined();
		const insideBuffer = new Date(NOW - 20_000).toISOString();
		expect(decideSleepSec(snapshotWith("gemini-5h", 0.01, insideBuffer), "gemini-4-neon-high", NOW)?.sleepSec).toBe(10);
	});

	test("falls back to reset_in_seconds when reset_time is missing", () => {
		const decision = decideSleepSec(
			snapshotWith("gemini-5h", 0.01, undefined, { resetInSeconds: 1200 }),
			"gemini-4-neon-high",
			NOW,
		);
		expect(decision?.sleepSec).toBe(1230);
	});

	test("fails open on missing or garbage reset or out-of-range fraction", () => {
		expect(decideSleepSec(snapshotWith("gemini-5h", 0.01, undefined), "gemini-4-neon-high", NOW)).toBeUndefined();
		expect(decideSleepSec(snapshotWith("gemini-5h", 0.01, "garbage"), "gemini-4-neon-high", NOW)).toBeUndefined();
		expect(decideSleepSec(snapshotWith("gemini-5h", -0.1, inOneHourIso), "gemini-4-neon-high", NOW)).toBeUndefined();
		expect(decideSleepSec(snapshotWith("gemini-5h", 1.1, inOneHourIso), "gemini-4-neon-high", NOW)).toBeUndefined();
	});

	test("caps sleep at 17700s below the 18000s hook timeout", () => {
		const threeDaysOut = new Date(NOW + 3 * 86_400_000).toISOString();
		const decision = decideSleepSec(snapshotWith("gemini-5h", 0.01, threeDaysOut), "gemini-4-neon-high", NOW);
		expect(decision?.sleepSec).toBe(17700);
		expect(decision!.sleepSec).toBeLessThan(18000);
	});
});

describe("statusline bridge", () => {
	test("publishes quota buckets atomically", () => {
		const dir = makeTempDir();
		const path = join(dir, "usage.json");
		const ok = publishQuota(
			{
				"gemini-5h": {
					remaining_fraction: 0.42,
					reset_time: "2026-12-10T07:23:59Z",
					reset_in_seconds: 14000,
				},
			},
			NOW_SEC,
			path,
		);
		expect(ok).toBe(true);
		const saved = JSON.parse(readFileSync(path, "utf8"));
		expect(saved.ts).toBe(NOW_SEC);
		expect(saved.buckets["gemini-5h"].remaining_fraction).toBe(0.42);
	});

	test("renders banner only for live pid within 5h window", () => {
		const state = `${NOW_SEC + 3660} 98 gemini-5h 12345`;
		const full = renderHibernationBanner(state, NOW_SEC, 100, () => true);
		expect(full).toContain("HIBERNATING");
		expect(full).toContain("gemini-5h 98%");
		expect(full).toContain("1h1m");

		const narrow = renderHibernationBanner(state, NOW_SEC, 60, () => true);
		expect(narrow).toContain("HIBERNATING");
		expect(narrow).not.toContain("no action needed");

		expect(renderHibernationBanner(state, NOW_SEC, 100, () => false)).toBeUndefined();
		expect(renderHibernationBanner(`${NOW_SEC - 1} 98 gemini-5h 12345`, NOW_SEC, 100, () => true)).toBeUndefined();
		expect(renderHibernationBanner(`${NOW_SEC + 20000} 98 gemini-5h 12345`, NOW_SEC, 100, () => true)).toBeUndefined();
	});

	test("renders decorated 4-mode status bar and republishes quota even in narrow panes", () => {
		const dir = makeTempDir();
		const sampleShared = {
			location: { city: "Oakland", region: "CA", cc: "US", lat: 37.8, lon: -122.27, at: NOW_SEC },
			weather: { text: "☁️ 63°F", at: NOW_SEC },
			quote: { text: "Simplicity is prerequisite for reliability.", author: "Edsger Dijkstra", at: NOW_SEC },
		};
		const baseInput = {
			cwd: "/Users/jp/dotfiles",
			conversation_title: "Hibernate setup",
			model: { id: "gemini-4-neon-high", display_name: "Gemini 4 Neon (High)" },
			context_window: { used_percentage: 24, context_window_size: 1048576 },
			email: "dev@example.com",
			plan_tier: "Pro",
			cycle_mode: "auto",
			sandbox: { enabled: true },
			subagents: [{ status: "running" }, { status: "completed" }],
			task_count: 2,
			quota: {
				"gemini-5h": { remaining_fraction: 0.46, reset_time: new Date((NOW_SEC + 3600) * 1000).toISOString() },
				"gemini-weekly": { remaining_fraction: 0.42, reset_time: new Date((NOW_SEC + 86400) * 1000).toISOString() },
				"3p-5h": { remaining_fraction: 0.9 },
				"3p-weekly": { remaining_fraction: 0.8 },
			},
		};
		const strip = (s: string) => s.replace(/\x1b\[[0-9;]*m/g, "");

		const normal = strip(renderStatusLine({ ...baseInput, terminal_width: 110 }, { nowSec: NOW_SEC, shared: sampleShared }));
		expect(normal).toContain("Gemini 4 Neon (High)");
		expect(normal).toContain("HIBERNATE SETUP");
		expect(normal).toContain("dev@example.com (Pro)");
		expect(normal).toContain("OAKLAND, CA");
		expect(normal).toContain("CONTEXT:");
		expect(normal).toContain("24%");
		expect(normal).toContain("USE: 5HR: 54%");
		expect(normal).toContain("WEEK: 58%");
		expect(normal).toContain("(GEMINI)");
		expect(normal).toContain("auto • sandbox • 1 subagent • 2 tasks");
		expect(normal).toContain("CMDS: /boost deep · /goal auto · /swarm peers · /teamwork · /run-workflow · /plan · /grill-me · /effort");
		expect(normal).toContain("Edsger Dijkstra");

		const confirmNormal = strip(
			renderStatusLine(
				{ ...baseInput, terminal_width: 90, tool_confirmation_pending: true, pending_input_count: 2 },
				{ nowSec: NOW_SEC, shared: sampleShared },
			),
		);
		expect(confirmNormal.split("\n")[0]).toContain("CONFIRM");
		expect(confirmNormal).toContain("2 queued");
		expect(confirmNormal).toContain("CMDS: /boost · /goal · /swarm · /teamwork · /run-workflow · /plan · /grill-me · /effort");

		const confirmNano = strip(
			renderStatusLine(
				{ ...baseInput, terminal_width: 30, tool_confirmation_pending: true },
				{ nowSec: NOW_SEC, shared: sampleShared },
			),
		);
		expect(confirmNano).toContain("CONFIRM");

		const claudeModel = strip(
			renderStatusLine(
				{ ...baseInput, terminal_width: 110, model: { id: "claude-opus-5-5-high", display_name: "Claude Opus 5.5 (High)" } },
				{ nowSec: NOW_SEC, shared: sampleShared },
			),
		);
		expect(claudeModel).toContain("USE: 5HR: 10%");
		expect(claudeModel).toContain("WEEK: 20%");
		expect(claudeModel).toContain("(3P)");

		const withBanner = strip(
			renderStatusLine(
				{ ...baseInput, terminal_width: 110 },
				{ nowSec: NOW_SEC, shared: sampleShared, rawHibernate: `${NOW_SEC + 3600} 98 gemini-5h 12345`, isAlive: () => true },
			),
		);
		expect(withBanner.split("\n")[0]).toContain("HIBERNATING");

		const mini = strip(renderStatusLine({ ...baseInput, terminal_width: 65 }, { nowSec: NOW_SEC, shared: sampleShared }));
		expect(mini).toContain("Gemini 4 Neon (High)");
		expect(mini).not.toContain("CONTEXT:");

		const micro = strip(renderStatusLine({ ...baseInput, terminal_width: 45 }, { nowSec: NOW_SEC, shared: sampleShared }));
		expect(micro).toContain("24%");

		const res = Bun.spawnSync(["bun", STATUSLINE_PATH], {
			stdin: new TextEncoder().encode(JSON.stringify({ ...baseInput, terminal_width: 30 })),
			env: {
				...process.env,
				STATUSLINE_OFFLINE: "1",
				AGY_USAGE_FILE: join(dir, "usage.json"),
				AGY_HIBERNATE_STATE: join(dir, "state"),
			},
		});
		expect(res.exitCode).toBe(0);
		expect(strip(res.stdout.toString())).toContain("24%");
		expect(existsSync(join(dir, "usage.json"))).toBe(true);
	});
});

describe("title.ts", () => {
	test("formats workspace, state prefixes, confirmation, and hibernation priority", () => {
		const base = { cwd: "/Users/jp/dotfiles", conversation_title: "Antigravity setup" };
		expect(formatTitle({ ...base, agent_state: "idle" }, { nowSec: NOW_SEC })).toBe("dotfiles — Antigravity setup");
		expect(formatTitle({ ...base, agent_state: "working" }, { nowSec: NOW_SEC })).toBe("[*] dotfiles — Antigravity setup");
		expect(formatTitle({ ...base, agent_state: "reviewing" }, { nowSec: NOW_SEC })).toBe("[review] dotfiles — Antigravity setup");
		expect(formatTitle({ ...base, agent_state: "error" }, { nowSec: NOW_SEC })).toBe("[err] dotfiles — Antigravity setup");
		expect(
			formatTitle({ ...base, agent_state: "working", tool_confirmation_pending: true }, { nowSec: NOW_SEC }),
		).toBe("[confirm] dotfiles — Antigravity setup");
		expect(
			formatTitle(
				{ ...base, agent_state: "working", tool_confirmation_pending: true },
				{ nowSec: NOW_SEC, rawHibernate: `${NOW_SEC + 3600} 98 gemini-5h 12345`, isAlive: () => true },
			),
		).toBe("[zzz] dotfiles — Antigravity setup");
		expect(formatTitle({ cwd: "/Users/jp/dotfiles" }, { nowSec: NOW_SEC })).toBe("dotfiles");
	});
});

describe("hibernate.hook.ts subprocess", () => {
	test("sleeps until reset, publishes state while sleeping, and clears on wake", async () => {
		const dir = makeTempDir();
		const usageFile = join(dir, "usage.json");
		const stateFile = join(dir, "state");
		const nowSec = Math.floor(Date.now() / 1000);
		writeFileSync(
			usageFile,
			JSON.stringify({
				ts: nowSec,
				buckets: {
					"gemini-5h": {
						remaining_fraction: 0.01,
						reset_time: new Date(Date.now() + 1200).toISOString(),
					},
				},
			}),
		);

		const start = Date.now();
		const proc = Bun.spawn(["bun", HOOK_PATH], {
			stdin: new TextEncoder().encode(JSON.stringify({ modelName: "gemini-4-neon-high" })),
			stdout: "pipe",
			stderr: "pipe",
			env: {
				...process.env,
				HIBERNATE_BUFFER_SEC: "0",
				AGY_USAGE_FILE: usageFile,
				AGY_POLL_CACHE_FILE: join(dir, "poll.json"),
				AGY_HIBERNATE_STATE: stateFile,
			},
		});

		let sawState = false;
		for (let i = 0; i < 40; i++) {
			if (existsSync(stateFile)) {
				sawState = true;
				break;
			}
			await Bun.sleep(25);
		}
		const exitCode = await proc.exited;
		const elapsed = Date.now() - start;
		const stdout = await new Response(proc.stdout).text();

		expect(exitCode).toBe(0);
		expect(stdout.trim()).toBe("{}");
		expect(sawState).toBe(true);
		expect(elapsed).toBeGreaterThanOrEqual(1000);
		expect(existsSync(stateFile)).toBe(false);
	});

	test("falls back to agy usage --json when statusline file lacks 5h bucket and throttles retries", () => {
		const dir = makeTempDir();
		const fakeAgy = join(dir, "fake-agy");
		const callsFile = join(dir, "calls.txt");
		writeFileSync(
			fakeAgy,
			`#!/usr/bin/env bash
echo call >> "${callsFile}"
printf '%s' '{"status":"SUCCESS","command":{"name":"usage","data":{"groups":[{"name":"Gemini Models","buckets":[{"id":"gemini-5h","window":"5h","remaining_fraction":0.5,"reset_time":"2099-01-01T00:00:00Z"}]}]}}}'
`,
			{ mode: 0o755 },
		);

		const env = {
			...process.env,
			AGY_BIN: fakeAgy,
			AGY_USAGE_FILE: join(dir, "absent-statusline.json"),
			AGY_POLL_CACHE_FILE: join(dir, "poll.json"),
			AGY_HIBERNATE_STATE: join(dir, "state"),
			HIBERNATE_POLL_SEC: "60",
		};
		const stdin = new TextEncoder().encode(JSON.stringify({ modelName: "gemini-4-neon-high" }));

		const first = Bun.spawnSync(["bun", HOOK_PATH], { stdin, env });
		const second = Bun.spawnSync(["bun", HOOK_PATH], { stdin, env });

		expect(first.exitCode).toBe(0);
		expect(first.stdout.toString().trim()).toBe("{}");
		expect(second.exitCode).toBe(0);
		expect(readFileSync(callsFile, "utf8").trim().split("\n")).toHaveLength(1);
	});

	test("cleans up state file on SIGTERM", async () => {
		const dir = makeTempDir();
		const usageFile = join(dir, "usage.json");
		const stateFile = join(dir, "state");
		writeFileSync(
			usageFile,
			JSON.stringify({
				ts: Math.floor(Date.now() / 1000),
				buckets: {
					"gemini-5h": {
						remaining_fraction: 0.01,
						reset_time: new Date(Date.now() + 60_000).toISOString(),
					},
				},
			}),
		);

		const proc = Bun.spawn(["bun", HOOK_PATH], {
			stdin: new TextEncoder().encode(JSON.stringify({ modelName: "gemini-4-neon-high" })),
			stdout: "pipe",
			stderr: "pipe",
			env: {
				...process.env,
				AGY_USAGE_FILE: usageFile,
				AGY_POLL_CACHE_FILE: join(dir, "poll.json"),
				AGY_HIBERNATE_STATE: stateFile,
			},
		});

		for (let i = 0; i < 40 && !existsSync(stateFile); i++) await Bun.sleep(25);
		expect(existsSync(stateFile)).toBe(true);
		proc.kill("SIGTERM");
		expect(await proc.exited).toBe(0);
		expect(existsSync(stateFile)).toBe(false);
	});
});
