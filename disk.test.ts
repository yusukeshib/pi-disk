import { describe as group, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { decide, level, NEXT_AGENT_MS, noteText, space, spaces, statusText } from "./disk.ts";
import { isRootAgent } from "./index.ts";

const GiB = 1024 ** 3;

group("level", () => {
	test("thresholds", () => {
		expect(level(0.5)).toBe(0);
		expect(level(0.19)).toBe(1);
		expect(level(0.09)).toBe(2);
		expect(level(0.049)).toBe(3);
		expect(level(0.01)).toBe(4);
		expect(level(0)).toBe(4);
	});

	test("a level is kept until the share is back above its threshold plus the margin", () => {
		expect(level(0.21, 1)).toBe(1);
		expect(level(0.221, 1)).toBe(0);
		expect(level(0.11, 2)).toBe(2);
		expect(level(0.11, 3)).toBe(2);
		expect(level(0.13, 2)).toBe(1);
	});
});

group("decide", () => {
	test("levels 1 and 2 go to one agent, then the next one after the wait", () => {
		const a = decide(undefined, 1, "a", 0);
		expect(a.tell).toBe(true);
		const b = decide(a.next, 1, "b", 1000);
		expect(b.tell).toBe(false);
		expect(decide(b.next, 1, "a", NEXT_AGENT_MS).tell).toBe(false);
		const later = decide(b.next, 1, "b", NEXT_AGENT_MS);
		expect(later.tell).toBe(true);
		expect(later.next.told).toEqual(["a", "b"]);
	});

	test("a new level starts over", () => {
		const a = decide(undefined, 1, "a", 0);
		const deeper = decide(a.next, 2, "b", 1);
		expect(deeper.tell).toBe(true);
		expect(deeper.next.told).toEqual(["b"]);
	});

	test("level 0 tells nobody", () => {
		expect(decide(undefined, 0, "a", 0).tell).toBe(false);
	});
});

group("text", () => {
	const s = { mount: "/home", dev: 1, total: 1024 * GiB, free: 85 * GiB };

	test("status", () => {
		expect(statusText(s, 2)).toBe("⚠ disk /home 85.0 GiB free (8.3%)");
		expect(statusText({ ...s, free: 389 * GiB }, 0)).toBe("disk /home 389 GiB free (38%)");
	});

	test("notes", () => {
		expect(noteText(s, 2)).toStartWith("[disk: /home: 85.0 GiB free of 1024 GiB (8.3%).");
		expect(noteText(s, 2)).toContain("one at a time");
		expect(noteText(s, 4)).toContain("Do not start large writes");
	});
});

group("space", () => {
	test("reads a filesystem and its mount point", () => {
		const s = space(os.tmpdir());
		expect(s).toBeDefined();
		expect(s!.total).toBeGreaterThan(0);
		expect(s!.free).toBeLessThanOrEqual(s!.total);
		expect(os.tmpdir().startsWith(s!.mount) || fs.realpathSync(os.tmpdir()).startsWith(s!.mount)).toBe(true);
	});

	test("a missing path uses its nearest existing ancestor", () => {
		expect(space(path.join(os.tmpdir(), "pi-disk-missing", "a", "b"))?.dev).toBe(space(os.tmpdir())?.dev);
	});

	test("one entry per filesystem", () => {
		expect(spaces([os.tmpdir(), os.tmpdir()]).length).toBe(1);
	});
});

group("isRootAgent", () => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-disk-"));
	const meta = (id: string, parent: string | null) => {
		fs.mkdirSync(path.join(dir, "sessions", id), { recursive: true });
		fs.writeFileSync(path.join(dir, "sessions", id, "meta.json"), JSON.stringify({ id, parent }));
	};
	meta("lead", null);
	meta("worker", "lead");

	test("by the recorded babysit parent", () => {
		expect(isRootAgent({}, dir)).toBe(true);
		expect(isRootAgent({ BABYSIT_SESSION_ID: "lead" }, dir)).toBe(true);
		expect(isRootAgent({ BABYSIT_SESSION_ID: "worker" }, dir)).toBe(false);
		expect(isRootAgent({ BABYSIT_SESSION_ID: "unknown" }, dir)).toBe(true);
	});
});
