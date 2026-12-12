#!/usr/bin/env bun
/**
 * title.ts - Dynamic Ghostty/terminal tab title for Antigravity CLI
 *
 * Configured via `title` in ~/.gemini/antigravity-cli/settings.json.
 * Prints one plain-text line showing state (hibernating, waiting on confirmation,
 * working, reviewing, error), workspace folder name, and conversation title.
 */
import { readFileSync } from "node:fs";
import { basename } from "node:path";

export interface AgyTitleInput {
	cwd?: string;
	conversation_title?: string;
	workspace?: { current_dir?: string; project_dir?: string };
	agent_state?: string;
	tool_confirmation_pending?: boolean;
}

function userKey(): string {
	return process.env.USER ?? "anon";
}

function statePath(): string {
	return process.env.AGY_HIBERNATE_STATE || `/tmp/agy-hibernate-${userKey()}`;
}

function isHibernating(
	rawState: string | undefined,
	nowSec: number,
	isAlive: (pid: number) => boolean = (pid) => {
		try {
			process.kill(pid, 0);
			return true;
		} catch {
			return false;
		}
	},
): boolean {
	if (!rawState) return false;
	const [untilS = "", , , pidS = ""] = rawState.trim().split(/\s+/);
	if (!/^\d+$/.test(untilS) || !/^\d+$/.test(pidS) || Number(pidS) <= 0) return false;
	if (!isAlive(Number(pidS))) return false;
	const left = Number(untilS) - nowSec;
	return left > 0 && left <= 18000;
}

export function formatTitle(
	input: AgyTitleInput,
	opts: { nowSec: number; rawHibernate?: string; isAlive?: (pid: number) => boolean },
): string {
	const dir = input.workspace?.current_dir || input.cwd || "";
	const repo = dir ? basename(dir.replace(/\/+$/, "")) || dir : "agy";

	let prefix = "";
	if (isHibernating(opts.rawHibernate, opts.nowSec, opts.isAlive)) {
		prefix = "[zzz] ";
	} else if (input.tool_confirmation_pending) {
		prefix = "[confirm] ";
	} else {
		switch (input.agent_state) {
			case "working":
			case "tool_use":
				prefix = "[*] ";
				break;
			case "reviewing":
				prefix = "[review] ";
				break;
			case "error":
				prefix = "[err] ";
				break;
		}
	}

	const rawTitle = (input.conversation_title ?? "").replace(/[\r\n\t]+/g, " ").trim();
	const chars = [...rawTitle];
	const title = chars.length > 32 ? `${chars.slice(0, 31).join("")}…` : chars.join("");
	return title ? `${prefix}${repo} — ${title}` : `${prefix}${repo}`;
}

async function main(): Promise<void> {
	let input: AgyTitleInput = {};
	try {
		const raw = await Bun.stdin.text();
		if (raw.trim()) input = JSON.parse(raw);
	} catch {
		/* fall back to defaults */
	}

	let rawHibernate: string | undefined;
	try {
		rawHibernate = readFileSync(statePath(), "utf8");
	} catch {
		/* not hibernating */
	}

	process.stdout.write(`${formatTitle(input, { nowSec: Math.floor(Date.now() / 1000), rawHibernate })}\n`);
}

if (import.meta.main) {
	await main();
}
