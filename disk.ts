/**
 * Disk space of the filesystems an agent writes to, the warning levels, and
 * which root agent is told at each level.
 */
import fs from "node:fs";
import path from "node:path";

const GiB = 1024 ** 3;

export type Space = {
	/** Mount point of the filesystem (the highest directory on the same device). */
	mount: string;
	/** Device id, the same for every path on one filesystem. */
	dev: number;
	total: number;
	/** Bytes an unprivileged process can still write. */
	free: number;
};

/** The mount point of `p`: walk up while the parent is on the same device. */
export function mountPoint(p: string, dev: number): string {
	let dir = path.resolve(p);
	for (;;) {
		const parent = path.dirname(dir);
		if (parent === dir) return dir;
		try {
			if (fs.statSync(parent).dev !== dev) return dir;
		} catch {
			return dir;
		}
		dir = parent;
	}
}

/** Space of the filesystem holding `p` (or its nearest existing ancestor). */
export function space(p: string): Space | undefined {
	let dir = path.resolve(p);
	while (!fs.existsSync(dir)) {
		const parent = path.dirname(dir);
		if (parent === dir) return undefined;
		dir = parent;
	}
	try {
		const dev = fs.statSync(dir).dev;
		const s = fs.statfsSync(dir);
		return { mount: mountPoint(dir, dev), dev, total: s.blocks * s.bsize, free: s.bavail * s.bsize };
	} catch {
		return undefined;
	}
}

/** Spaces of several paths, one per filesystem, least free share first. */
export function spaces(paths: string[]): Space[] {
	const byDev = new Map<number, Space>();
	for (const p of paths) {
		const s = space(p);
		if (s && !byDev.has(s.dev)) byDev.set(s.dev, s);
	}
	return [...byDev.values()].sort((a, b) => freeShare(a) - freeShare(b));
}

export const freeShare = (s: Pick<Space, "free" | "total">) => (s.total > 0 ? s.free / s.total : 1);

/**
 * Warning levels by free share: level 1 below 20%, 2 below 10%, 3 below 5%,
 * 4 below 2%. Levels 1 and 2 are told to one root agent at a time; levels 3
 * and 4 to every root agent.
 */
export const THRESHOLDS = [0.2, 0.1, 0.05, 0.02];
/** Free share above a threshold needed to leave its level, so a level does not flap. */
export const HYSTERESIS = 0.02;
/** Highest level told to one root agent at a time. */
export const SHARED_MAX_LEVEL = 2;

export function level(share: number, prev = 0): number {
	let l = 0;
	for (let i = 0; i < THRESHOLDS.length; i++) {
		const t = THRESHOLDS[i];
		// Staying at a level already reached needs the share back above the threshold plus the margin.
		if (share < t || (prev > i && share < t + HYSTERESIS)) l = i + 1;
	}
	return l;
}

/**
 * Who on a host was told about the current level of one filesystem. Kept in
 * a file shared by every pi session on the host.
 */
export type Shared = {
	level: number;
	/** Session keys already told at this level, in order. */
	told: string[];
	/** When the latest session was told. */
	toldAt: number;
};

/** Time before the next root agent is told, when the level has not gone down. */
export const NEXT_AGENT_MS = 10 * 60_000;

/**
 * Whether session `me` should be told about `lvl` now, and the shared state
 * after that. Levels 1 and 2 go to one root agent, then to the next one
 * every NEXT_AGENT_MS while the level stays; each agent is told once per level.
 */
export function decide(
	prev: Shared | undefined,
	lvl: number,
	me: string,
	now: number,
): { tell: boolean; next: Shared } {
	const state: Shared = prev && prev.level === lvl ? prev : { level: lvl, told: [], toldAt: 0 };
	if (lvl === 0 || state.told.includes(me)) return { tell: false, next: state };
	if (state.told.length > 0 && now - state.toldAt < NEXT_AGENT_MS) return { tell: false, next: state };
	return { tell: true, next: { level: lvl, told: [...state.told, me], toldAt: now } };
}

export const gib = (bytes: number) => {
	const g = bytes / GiB;
	if (g < 1) return `${Math.round(bytes / 1024 ** 2)} MiB`;
	return g >= 100 ? `${Math.round(g)} GiB` : `${g.toFixed(1)} GiB`;
};

export const pct = (share: number) => `${(share * 100).toFixed(share < 0.1 ? 1 : 0)}%`;

export function describe(s: Space): string {
	return `${s.mount}: ${gib(s.free)} free of ${gib(s.total)} (${pct(freeShare(s))})`;
}

/** Footer text: the filesystem with the least free share. */
export function statusText(s: Space, lvl: number): string {
	return `${lvl > 0 ? "⚠ " : ""}disk ${s.mount} ${gib(s.free)} free (${pct(freeShare(s))})`;
}

/** The note to a root agent at level `lvl` (1 to 4). */
export function noteText(s: Space, lvl: number): string {
	const head = `[disk: ${describe(s)}. Every agent on this host shares it; when it is full, babysit cannot start sessions and builds fail.`;
	const clean =
		"Remove your own finished work: workspaces whose PRs have landed and build outputs (such as target/) you no longer need. Keep uncommitted changes and anything still in use, and do not delete other agents' work.";
	switch (lvl) {
		case 1:
		case 2:
			return `${head} ${clean} Other root agents are told one at a time.]`;
		case 3:
			return `${head} Free space now. ${clean}]`;
		default:
			return `${head} Do not start large writes (builds, bakes, renders, copies) until space is freed. ${clean}]`;
	}
}
