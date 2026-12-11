import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { describe, expect, it, onTestFinished, vi } from "vitest";

import { readTaploFile, urlToFilePath, withTaploCompat } from "../src/servers/toml";
import { CATALOG_SCHEMA_NEW, CATALOG_SCHEMA_OLD } from "../src/shared/taploCompat";

describe("Taplo schema 读取", () => {
	it("转换 Windows UNC、盘符和百分号文件名", () => {
		expect(urlToFilePath("file://fileserver/shared/a%2520.json", true)).toBe(
			"\\\\fileserver\\shared\\a%20.json"
		);
		expect(urlToFilePath("file:///C:/project/a%23b.json", true)).toBe("C:\\project\\a#b.json");
	});

	it("taplo 的合成工作区根 root:/// 不抛错", () => {
		expect(urlToFilePath("root:///")).toBe("/");
		expect(urlToFilePath("root:///", true)).toBe("");
	});

	it("通过 file URI 读取并兼容处理带保留字符的本地文件", async () => {
		const cache = fileURLToPath(new URL("../.ai-ctx/cache/taplo-tests/", import.meta.url));
		mkdirSync(cache, { recursive: true });
		const root = mkdtempSync(join(cache, "schema-"));
		onTestFinished(() => rmSync(root, { recursive: true, force: true }));
		const file = join(root, "catalog%20#.json");
		writeFileSync(file, JSON.stringify({ $schema: CATALOG_SCHEMA_NEW }));
		const body = await readTaploFile(urlToFilePath(pathToFileURL(file).href));
		expect(JSON.parse(body.toString()).$schema).toBe(CATALOG_SCHEMA_OLD);
	});

	it("改写有限大小的响应并保留 URL", async () => {
		const response = new Response(JSON.stringify({ $schema: CATALOG_SCHEMA_NEW }), {
			headers: { "content-encoding": "gzip", "content-length": "50" },
		});
		Object.defineProperty(response, "url", { value: "https://example.test/catalog" });
		const result = await withTaploCompat(vi.fn(async () => response))(response.url);
		expect(result.url).toBe(response.url);
		expect(result.headers.has("content-length")).toBe(false);
		expect(result.headers.has("content-encoding")).toBe(false);
		expect(await result.json()).toEqual({ $schema: CATALOG_SCHEMA_OLD });
		expect(response.body?.locked).toBe(false);
	});

	it("长度未知的超限响应保留已读字节并继续流式读取", async () => {
		const prefix = new Uint8Array(2 * 1024 * 1024 + 1).fill(0x20);
		const body = new ReadableStream({
			start(controller) {
				controller.enqueue(prefix);
				controller.enqueue(new TextEncoder().encode("tail"));
				controller.close();
			},
		});
		const base = new Response(body);
		const result = await withTaploCompat(vi.fn(async () => base))(
			"https://example.test/schema"
		);
		const reader = result.body!.getReader();
		expect((await reader.read()).value).toBe(prefix);
		expect(new TextDecoder().decode((await reader.read()).value)).toBe("tail");
		expect((await reader.read()).done).toBe(true);
		expect(base.body?.locked).toBe(false);
	});

	it("读取大响应时将取消传给原始流", async () => {
		const cancel = vi.fn();
		const body = new ReadableStream({
			start: controller => controller.enqueue(new Uint8Array(2 * 1024 * 1024 + 1)),
			cancel,
		});
		const result = await withTaploCompat(vi.fn(async () => new Response(body)))(
			"https://example.test/schema"
		);
		await result.body?.cancel("stop");
		expect(cancel).toHaveBeenCalledWith("stop");
		expect(body.locked).toBe(false);
	});

	it("保留 Request 自带的取消信号", async () => {
		const controller = new AbortController();
		const request = new Request("https://example.test/schema", { signal: controller.signal });
		const base = vi.fn<typeof fetch>(async (_input, init) => {
			expect(init?.signal?.aborted).toBe(false);
			controller.abort();
			expect(init?.signal?.aborted).toBe(true);
			return new Response(null, { status: 404 });
		});
		expect((await withTaploCompat(base)(request)).status).toBe(404);
	});
});
