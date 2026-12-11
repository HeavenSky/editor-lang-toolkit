/**
 * TOML 语言服务器进程的入口。
 *
 * taplo 的 WebAssembly 构建不是一个 stdio 服务器, 而是一个消息式对象: 用 `send()` 投递
 * 请求, 用 `onMessage` 回调收响应。这里把它接到 Node IPC 上 —— 父进程 (vscode-languageclient
 * 的 ipc 传输) 用 `process.send` / `process.on('message')` 收发, 与 stdio 完全隔离,
 * 因此 taplo 往 stderr 写的 tracing 日志不会污染协议流。
 *
 * WASM 的加载是惰性的: 动态 import 让 esbuild 把这段编译成惰性 require, 扩展宿主加载同一个
 * bundle 时不会实例化那 25 MB 的模块。
 */
import { readFile, writeFile } from "node:fs/promises";
import { accessSync, globSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { fileURLToPath } from "node:url";

import type { TaploRpcMessage } from "../../vendor/taplo-lsp.cjs";
import { patchTaploJson } from "../shared/taploCompat";

/** taplo 会沿目录树向上找这两个文件名; 顺序即优先级。 */
const CONFIG_FILE_NAMES = [".taplo.toml", "taplo.toml"];

function findConfigFile(from: string): string | undefined {
	for (const name of CONFIG_FILE_NAMES) {
		const candidate = join(from, name);
		try {
			accessSync(candidate);
			return candidate;
		} catch {
			// 换下一个候选名。
		}
	}
	return undefined;
}

const COMPAT_MAX_BYTES = 2 * 1024 * 1024;
const SCHEMA_FETCH_TIMEOUT_MS = 20_000;

// 非 `file:` URL 只来自 taplo 为工作区外文档保留的合成工作区根 `root:///`. 拉取配置后 taplo 会对
// 全部工作区重新加载配置, 调用到这里时抛错会让 wasm 侧 panic, 语言服务进程随即退出. 这里沿用
// taplo 官方客户端的截取写法, `root:///` 因此得到 `/`.
export function urlToFilePath(url: string, windows = process.platform === "win32"): string {
	if (!url.startsWith("file:")) {
		const path = decodeURIComponent(url).slice("file://".length);
		return windows && path.startsWith("/") ? path.slice(1) : path;
	}
	return fileURLToPath(url, { windows });
}

// 旧 schema 缓存和本地 schema 也需要兼容改写。
export async function readTaploFile(path: string): Promise<Buffer> {
	const content = await readFile(path);
	const patched = patchTaploJson(content.toString("utf8"));
	return patched === undefined ? content : Buffer.from(patched, "utf8");
}

function replaceResponseBody(response: Response, body: BodyInit, patched = false): Response {
	const headers = new Headers(response.headers);
	if (patched) {
		headers.delete("content-length");
		headers.delete("content-encoding");
	}
	const replacement = new Response(body, {
		status: response.status,
		statusText: response.statusText,
		headers,
	});
	// wasm 侧用 URL 缓存响应, 新建的 Response 没有原网络响应的元数据。
	return Object.defineProperties(replacement, {
		url: { value: response.url },
		redirected: { value: response.redirected },
		type: { value: response.type },
	});
}

function replayBody(
	chunks: Uint8Array<ArrayBuffer>[],
	reader: ReadableStreamDefaultReader<Uint8Array<ArrayBuffer>>
): ReadableStream<Uint8Array<ArrayBuffer>> {
	let index = 0;
	return new ReadableStream({
		async pull(controller) {
			if (index < chunks.length) {
				controller.enqueue(chunks[index++]!);
				if (index === chunks.length) chunks.length = 0;
				return;
			}
			try {
				const next = await reader.read();
				if (next.done) {
					reader.releaseLock();
					controller.close();
				} else {
					controller.enqueue(next.value);
				}
			} catch (error) {
				reader.releaseLock();
				throw error;
			}
		},
		async cancel(reason) {
			chunks.length = 0;
			try {
				await reader.cancel(reason);
			} finally {
				reader.releaseLock();
			}
		},
	});
}

/** 网络响应进入 wasm 前按 `patchTaploJson` 改写, 原因见 `shared/taploCompat`。 */
export function withTaploCompat(base: typeof fetch): typeof fetch {
	return async (input, init) => {
		const caller =
			init?.signal === undefined && input instanceof Request ? input.signal : init?.signal;
		const timeout = AbortSignal.timeout(SCHEMA_FETCH_TIMEOUT_MS);
		const signal = caller ? AbortSignal.any([caller, timeout]) : timeout;
		const response = await base(input, { ...init, signal });
		if (!response.ok || !response.body) return response;
		if (Number(response.headers.get("content-length")) > COMPAT_MAX_BYTES) return response;

		const reader = response.body.getReader();
		const chunks: Uint8Array<ArrayBuffer>[] = [];
		let bytes = 0;
		try {
			while (true) {
				const next = await reader.read();
				if (next.done) break;
				chunks.push(next.value);
				bytes += next.value.byteLength;
				// 没有可靠长度的响应也只读取到上限附近, 超限时归还已读前缀并继续流式读取。
				if (bytes > COMPAT_MAX_BYTES)
					return replaceResponseBody(response, replayBody(chunks, reader));
			}
		} catch (error) {
			reader.releaseLock();
			throw error;
		}
		reader.releaseLock();
		const original = Buffer.concat(chunks, bytes);
		const patched = patchTaploJson(original.toString("utf8"));
		return patched === undefined
			? replaceResponseBody(response, original)
			: replaceResponseBody(response, patched, true);
	};
}

export async function run(): Promise<void> {
	// Node 自带全局 fetch 时 taplo 直接用它而不看 `environment.fetch`, 所以两处都要换。
	const compatFetch = withTaploCompat(globalThis.fetch);
	globalThis.fetch = compatFetch;

	const { TaploLsp } = await import("../../vendor/taplo-lsp.cjs");

	const environment = {
		cwd: () => process.cwd(),
		envVar: (name: string) => process.env[name],
		envVars: () => Object.entries(process.env),
		findConfigFile,
		glob: (pattern: string) => globSync(pattern),
		isAbsolute,
		now: () => new Date(),
		readFile: readTaploFile,
		writeFile: (path: string, content: Uint8Array) => writeFile(path, content),
		stderr: process.stderr,
		stdErrAtty: () => process.stderr.isTTY === true,
		stdin: process.stdin,
		stdout: process.stdout,
		urlToFilePath,
		fetch: {
			fetch: compatFetch,
			Headers: globalThis.Headers,
			Request: globalThis.Request,
			Response: globalThis.Response,
		},
	};

	const lsp = await TaploLsp.initialize(environment, {
		onMessage: (message: TaploRpcMessage) => {
			process.send?.(message);
		},
	});

	process.on("message", (message: TaploRpcMessage) => {
		if (message.method === "exit") {
			lsp.dispose();
			process.exit(0);
		}
		lsp.send(message);
	});

	// wasm-bindgen 把 Rust 的 panic 转成被拒绝的 Promise; 不重新抛出就会被静默吞掉,
	// 服务器看起来"还活着"但已经不再响应。
	process.on("unhandledRejection", reason => {
		throw reason;
	});
}
