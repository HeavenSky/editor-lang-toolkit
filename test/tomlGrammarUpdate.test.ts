import { fileURLToPath } from "node:url";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type * as vscode from "vscode";

import bundled from "../syntaxes/toml.tmLanguage.json";
import { grammarDigest } from "../src/shared/grammar";
import { restoreTomlGrammar, updateTomlGrammar } from "../src/features/tomlGrammar";

const host = vi.hoisted(() => ({
	inspect: vi.fn(),
	readFile: vi.fn(),
	writeFile: vi.fn(),
	rename: vi.fn(),
	delete: vi.fn(),
}));

vi.mock("vscode", () => {
	const uri = (path: string) => ({
		path,
		toString: () => path,
		with: (change: { path: string }) => uri(change.path),
	});
	return {
		Uri: {
			joinPath: (base: { path: string }, ...parts: string[]) =>
				uri([base.path, ...parts].join("/")),
		},
		ExtensionMode: { Production: 1, Development: 2 },
		workspace: { getConfiguration: () => ({ inspect: host.inspect }), fs: host },
	};
});
vi.mock("../src/shared/output", () => ({
	getOutput: () => ({ debug() {}, warn() {}, info() {} }),
}));

describe("TOML 语法更新", () => {
	const target = "/extension/syntaxes/toml.tmLanguage.json";
	const origin = "https://example.test/toml.json";
	const original = Buffer.from(JSON.stringify(bundled));
	const state = new Map<string, unknown>();
	const disk = new Map<string, Uint8Array>();
	const fetchGrammar = vi.fn<typeof fetch>();
	const context = {
		extensionUri: { path: "/extension" },
		extensionMode: 1,
		asAbsolutePath: () =>
			fileURLToPath(
				new URL("../node_modules/vscode-oniguruma/release/onig.wasm", import.meta.url)
			),
		globalState: {
			get: (key: string) => state.get(key),
			update: async (key: string, value: unknown) => {
				state.set(key, value);
			},
		},
	} as unknown as vscode.ExtensionContext;

	beforeEach(() => {
		vi.resetAllMocks();
		vi.stubGlobal("fetch", fetchGrammar);
		state.clear();
		disk.clear();
		disk.set(target, original);
		host.inspect.mockImplementation((key: string) =>
			key.endsWith(".url")
				? {
						defaultValue: origin,
						workspaceValue: "https://workspace.example.test/toml.json",
					}
				: { defaultValue: true, workspaceValue: false }
		);
		host.readFile.mockImplementation(async (uri: vscode.Uri) => {
			const bytes = disk.get(uri.path);
			if (!bytes) throw new Error("missing");
			return bytes;
		});
		host.writeFile.mockImplementation(async (uri: vscode.Uri, bytes: Uint8Array) => {
			disk.set(uri.path, bytes);
		});
		host.rename.mockImplementation(async (source: vscode.Uri, destination: vscode.Uri) => {
			disk.set(destination.path, disk.get(source.path)!);
			disk.delete(source.path);
		});
		host.delete.mockImplementation(async (uri: vscode.Uri) => {
			disk.delete(uri.path);
		});
	});

	afterEach(() => vi.unstubAllGlobals());

	it("开发宿主跳过自动更新, 正式宿主只用用户或默认设置", async () => {
		fetchGrammar.mockResolvedValueOnce(new Response(original));
		const dev = { ...context, extensionMode: 2 };
		expect(await updateTomlGrammar(dev, { force: false })).toEqual({ kind: "disabled" });
		expect(fetchGrammar).not.toHaveBeenCalled();
		expect(await updateTomlGrammar(context, { force: false })).toEqual({ kind: "unchanged" });
		expect(fetchGrammar.mock.calls[0]?.[0]).toBe(origin);
	});

	it("自动和手动更新按目标排队, 临时文件独立且 ETag 与最终内容一致", async () => {
		const first = Buffer.from(JSON.stringify({ ...bundled, version: "first" }));
		const second = Buffer.from(JSON.stringify({ ...bundled, version: "second" }));
		let finishFirst!: (response: Response) => void;
		const waiting = new Promise<Response>(resolve => {
			finishFirst = resolve;
		});
		fetchGrammar
			.mockReturnValueOnce(waiting)
			.mockResolvedValueOnce(new Response(second, { headers: { etag: '"second"' } }));
		const automatic = updateTomlGrammar(context, { force: false });
		const manual = updateTomlGrammar(context, { force: true });
		await vi.waitFor(() => expect(fetchGrammar).toHaveBeenCalledTimes(1));
		finishFirst(new Response(first, { headers: { etag: '"first"' } }));
		expect(await Promise.all([automatic, manual])).toEqual([
			{ kind: "updated" },
			{ kind: "updated" },
		]);
		expect(new Set(host.writeFile.mock.calls.map(([uri]) => uri.path)).size).toBe(2);
		expect(disk.size).toBe(1);
		expect(disk.get(target)).toEqual(second);
		expect(state.get("tomlGrammar.etagRecord")).toMatchObject({
			etag: '"second"',
			sha256: grammarDigest(second),
		});
	});

	it("校验失败不替换现有语法, 恢复命令使用随包副本并清除 ETag", async () => {
		const installed = Buffer.from(JSON.stringify({ ...bundled, version: "installed" }));
		disk.set(target, installed);
		state.set("tomlGrammar.etagRecord", { etag: '"installed"' });
		fetchGrammar.mockResolvedValueOnce(
			new Response(
				JSON.stringify({ scopeName: "source.toml", patterns: [{ include: "#missing" }] })
			)
		);
		expect((await updateTomlGrammar(context, { force: true })).kind).toBe("failed");
		expect(host.writeFile).not.toHaveBeenCalled();
		expect(disk.get(target)).toEqual(installed);
		expect(await restoreTomlGrammar(context)).toEqual({ kind: "updated" });
		expect(JSON.parse(Buffer.from(disk.get(target)!).toString())).toEqual(bundled);
		expect(state.get("tomlGrammar.etagRecord")).toBeUndefined();
		expect(await restoreTomlGrammar(context)).toEqual({ kind: "unchanged" });
	});
});
