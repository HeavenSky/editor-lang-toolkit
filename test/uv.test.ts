import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { delimiter, join, posix, win32 } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it, onTestFinished } from "vitest";

import { findUv } from "../src/shared/uv";

const home = "/home/me";
const lookup = (present: string[], path?: string, configured?: string) =>
	findUv({
		configured,
		path,
		home,
		platform: "darwin",
		isExecutable: file => present.includes(file),
	});

describe("findUv", () => {
	it("显式配置优先, 且不检查是否存在", () => {
		expect(lookup([], "/usr/bin", "/custom/uv")).toBe("/custom/uv");
	});

	it("优先使用 PATH 中靠前的那个", () => {
		const path = ["/a", "/b"].join(posix.delimiter);
		expect(lookup(["/b/uv", "/a/uv"], path)).toBe("/a/uv");
	});

	it("PATH 里没有时回退到常见安装位置", () => {
		expect(lookup([posix.join(home, ".local", "bin", "uv")], "/usr/bin")).toBe(
			posix.join(home, ".local", "bin", "uv")
		);
		expect(lookup(["/opt/homebrew/bin/uv"], undefined)).toBe("/opt/homebrew/bin/uv");
	});

	it("哪里都没有时返回 undefined, 由调用方给出可读提示", () => {
		expect(lookup([], "/usr/bin")).toBeUndefined();
	});

	it.skipIf(process.platform === "win32")("跳过同名目录和没有执行权限的文件", () => {
		const cache = fileURLToPath(new URL("../.ai-ctx/cache/uv-tests/", import.meta.url));
		mkdirSync(cache, { recursive: true });
		const root = mkdtempSync(join(cache, "lookup-"));
		onTestFinished(() => rmSync(root, { recursive: true, force: true }));
		const dirs = ["first", "second", "third"].map(name => join(root, name));
		for (const dir of dirs) mkdirSync(dir);
		const [directory, nonExecutable, executable] = dirs.map(dir => join(dir, "uv"));
		mkdirSync(directory!);
		writeFileSync(nonExecutable!, "", { mode: 0o644 });
		writeFileSync(executable!, "", { mode: 0o755 });
		expect(findUv({ home: root, path: dirs.join(delimiter), platform: process.platform })).toBe(
			executable
		);
	});

	it("Windows 下找 uv.exe", () => {
		const found = findUv({
			path: "C:\\bin;D:\\tools",
			home: "C:\\users\\me",
			platform: "win32",
			isExecutable: file => file === win32.join("D:\\tools", "uv.exe"),
		});
		expect(found).toBe(win32.join("D:\\tools", "uv.exe"));
	});
});
