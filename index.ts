/**
 * Shows free disk space in the footer, gives agents a `disk_usage` tool, and
 * tells root agents (pi sessions without a babysit parent) when a filesystem
 * they write to runs low.
 *
 * Checked filesystems: the session's working directory and the babysit state
 * directory (~/.babysit), since babysit cannot start sessions once that one
 * is full. Warning levels by free share are 20%, 10%, 5% and 2% (disk.ts).
 *
 * Below 20% and 10%, one root agent on the host is told at a time, and the
 * next one after NEXT_AGENT_MS while the level stays, so agents do not all
 * start cleaning at once. Who was told lives in a file shared by every pi
 * session on the host. Below 5% and 2%, every root agent is told. Agents
 * with a parent are never told: their root agent decides what to remove.
 *
 * A note goes out as steering when a tool call starts (a model call follows
 * anyway), else with the next run. It never starts a run of its own, so an
 * idle agent sees it when it next works.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import {
	decide,
	describe,
	freeShare,
	level,
	noteText,
	SHARED_MAX_LEVEL,
	type Shared,
	type Space,
	spaces,
	statusText,
	THRESHOLDS,
} from "./disk.ts";

const NOTE_TYPE = "pi-disk";
const STATUS_KEY = "pi-disk";
const CHECK_MS = 60_000;
const LOCK_STALE_MS = 30_000;

const babysitDir = () => process.env.BABYSIT_DIR || path.join(os.homedir(), ".babysit");
const sharedDir = () => path.join(os.homedir(), ".pi", "agent", "cache", "pi-disk");
const sessionKey = () => process.env.BABYSIT_SESSION_ID || `pid:${process.pid}`;

/**
 * Whether this pi is a root agent: not under babysit, or a babysit session
 * whose recorded parent is empty. When the record cannot be read, it counts
 * as root, so a warning is not lost.
 */
export function isRootAgent(env: NodeJS.ProcessEnv = process.env, dir = babysitDir()): boolean {
	const id = env.BABYSIT_SESSION_ID;
	if (!id) return true;
	try {
		const meta = JSON.parse(fs.readFileSync(path.join(dir, "sessions", id, "meta.json"), "utf8"));
		return !meta.parent;
	} catch {
		return true;
	}
}

/**
 * Run `update` on the shared state of one filesystem under a lock file.
 * Returns undefined when the state cannot be read or written (for example on
 * a full disk).
 */
function withShared<T>(dev: number, update: (prev: Shared | undefined) => { result: T; next: Shared }): T | undefined {
	const dir = sharedDir();
	const file = path.join(dir, `${dev}.json`);
	const lock = `${file}.lock`;
	try {
		fs.mkdirSync(dir, { recursive: true });
		try {
			fs.writeFileSync(lock, String(process.pid), { flag: "wx" });
		} catch (e) {
			if ((e as NodeJS.ErrnoException).code !== "EEXIST") return undefined;
			if (Date.now() - fs.statSync(lock).mtimeMs < LOCK_STALE_MS) return undefined;
			fs.rmSync(lock, { force: true });
			fs.writeFileSync(lock, String(process.pid), { flag: "wx" });
		}
		try {
			let prev: Shared | undefined;
			try {
				prev = JSON.parse(fs.readFileSync(file, "utf8"));
			} catch {}
			const { result, next } = update(prev);
			const tmp = `${file}.${process.pid}.tmp`;
			fs.writeFileSync(tmp, JSON.stringify(next));
			fs.renameSync(tmp, file);
			return result;
		} finally {
			fs.rmSync(lock, { force: true });
		}
	} catch {
		return undefined;
	}
}

export default function diskExtension(pi: ExtensionAPI) {
	pi.registerMessageRenderer(NOTE_TYPE, (message, options, theme) => {
		const text =
			typeof message.content === "string"
				? message.content
				: message.content.map((part) => (part.type === "text" ? part.text : "")).join("");
		return new Text(theme.fg("dim", text), options.outputPad, 0);
	});

	let timer: ReturnType<typeof setInterval> | undefined;
	let root = true;
	let cwd = process.cwd();
	/** Level per device as of the last check, for hysteresis. */
	let levels = new Map<number, number>();
	/** Highest level this session was told per device; reset when the level is back to 0. */
	let told = new Map<number, number>();
	let pending: string | undefined;

	const watched = () => spaces([cwd, babysitDir()]);

	const check = (ctx?: ExtensionContext) => {
		try {
			const list = watched();
			let worst: { s: Space; lvl: number } | undefined;
			for (const s of list) {
				const lvl = level(freeShare(s), levels.get(s.dev) ?? 0);
				levels.set(s.dev, lvl);
				if (!worst || lvl > worst.lvl || (lvl === worst.lvl && freeShare(s) < freeShare(worst.s))) worst = { s, lvl };
				if (lvl === 0) told.delete(s.dev);
				if (!root || lvl === 0 || (told.get(s.dev) ?? 0) >= lvl) continue;
				let tell = true;
				if (lvl <= SHARED_MAX_LEVEL) {
					const shared = withShared(s.dev, (prev) => {
						const d = decide(prev, lvl, sessionKey(), Date.now());
						return { result: d.tell, next: d.next };
					});
					// Without the shared file (lock held, or the disk too full to write), wait for the next check.
					tell = shared === true;
				}
				if (tell) {
					told.set(s.dev, lvl);
					pending = noteText(s, lvl);
				}
			}
			if (ctx?.hasUI) ctx.ui.setStatus(STATUS_KEY, worst ? statusText(worst.s, worst.lvl) : undefined);
		} catch {
			// Never let a disk check break the session.
		}
	};

	pi.registerTool({
		name: "disk_usage",
		label: "Disk usage",
		description:
			"Free space of the filesystems this agent writes to: the working directory, the babysit state directory (~/.babysit) and an optional path. Use it before large writes and when a write fails with no space left.",
		parameters: Type.Object({
			path: Type.Optional(Type.String({ description: "Another path whose filesystem to report" })),
		}),
		async execute(_id, params, _signal, _onUpdate, ctx) {
			const list = spaces([ctx.cwd, babysitDir(), ...(params.path ? [params.path] : [])]);
			const lines = list.map((s) => {
				const lvl = level(freeShare(s));
				return `- ${describe(s)}${lvl > 0 ? ` — below ${Math.round(THRESHOLDS[lvl - 1] * 100)}% free` : ""}`;
			});
			const text = lines.length > 0 ? lines.join("\n") : "No filesystem could be read.";
			return { content: [{ type: "text", text }], details: {} };
		},
	});

	const stop = () => {
		clearInterval(timer);
		timer = undefined;
	};

	pi.on("session_start", (_event, ctx) => {
		stop();
		root = isRootAgent();
		cwd = ctx.cwd;
		levels = new Map();
		told = new Map();
		pending = undefined;
		check(ctx);
		timer = setInterval(() => check(ctx), CHECK_MS);
		timer.unref();
	});

	pi.on("before_agent_start", (_event, ctx) => {
		check(ctx);
		if (!pending) return;
		const content = pending;
		pending = undefined;
		return { message: { customType: NOTE_TYPE, content, display: true } };
	});

	pi.on("tool_execution_start", () => {
		if (!pending) return;
		const content = pending;
		pending = undefined;
		pi.sendMessage({ customType: NOTE_TYPE, content, display: true }, { deliverAs: "steer" });
	});

	pi.on("session_shutdown", stop);
}
