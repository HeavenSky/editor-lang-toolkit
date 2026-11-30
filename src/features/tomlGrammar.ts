import { randomUUID } from "node:crypto";

import * as vscode from "vscode";

import bundledGrammar from "../../syntaxes/toml.tmLanguage.json";
import {
	canTokenizeTomlGrammar,
	type EtagRecord,
	etagForRequest,
	GRAMMAR_UPDATE_INTERVAL_MS,
	grammarDigest,
	shouldCheckForUpdate,
} from "../shared/grammar";
import { getOutput } from "../shared/output";

const LAST_CHECKED_KEY = "tomlGrammar.lastCheckedAt";
/** 旧版本只存 ETag 字符串, 不知道对应哪份磁盘内容; 读到即清掉, 不再使用。 */
const LEGACY_ETAG_KEY = "tomlGrammar.etag";
const ETAG_RECORD_KEY = "tomlGrammar.etagRecord";

const GRAMMAR_RELATIVE_PATH = ["syntaxes", "toml.tmLanguage.json"];
const BUNDLED_GRAMMAR = JSON.stringify(bundledGrammar);
const queuedUpdates = new Map<string, Promise<UpdateOutcome>>();

export type UpdateOutcome =
	| { kind: "disabled" }
	| { kind: "throttled" }
	| { kind: "unchanged" }
	| { kind: "updated" }
	| { kind: "failed"; reason: string };

function grammarUri(context: vscode.ExtensionContext): vscode.Uri {
	return vscode.Uri.joinPath(context.extensionUri, ...GRAMMAR_RELATIVE_PATH);
}

/**
 * 后台更新内置的 TOML 语法文件。
 *
 * 三条硬约束, 都是这个功能能安全存在的前提:
 *
 * 1. **不阻塞。** 调用方永远不 await 它 (手动命令除外), 网络慢或不通都不影响扩展可用性。
 * 2. **不写坏。** 下载内容先验证语法和分词, 再写临时文件, 最后 rename ——
 *    半个文件或一段 HTML 错误页落到语法路径上会让 TOML 高亮整体失效, 且用户无从察觉。
 * 3. **不即时生效。** `contributes.grammars.path` 是清单里的静态声明, VS Code 在加载扩展时
 *    读取, 运行时替换文件必须重载窗口才生效 —— 这是宿主机制, 无法绕过, 因此只在手动触发时
 *    提示重载, 自动更新一律安静落盘。
 *
 * 扩展目录在部分安装形态下只读 (企业管控, 某些远程场景), 写入失败按普通失败处理并保留旧文件。
 */
export function updateTomlGrammar(
	context: vscode.ExtensionContext,
	options: { force: boolean }
): Promise<UpdateOutcome> {
	return queueUpdate(context, target => updateGrammar(context, target, options.force));
}

export function restoreTomlGrammar(context: vscode.ExtensionContext): Promise<UpdateOutcome> {
	return queueUpdate(context, async target => {
		const current = await readIfExists(target);
		let matches = false;
		if (current) {
			try {
				matches = JSON.stringify(JSON.parse(current.toString("utf8"))) === BUNDLED_GRAMMAR;
			} catch {
				// 已损坏的语法同样可以恢复。
			}
		}
		if (!matches) await replaceGrammar(target, Buffer.from(`${BUNDLED_GRAMMAR}\n`));
		await rememberState(context, ETAG_RECORD_KEY, undefined);
		await rememberState(context, LEGACY_ETAG_KEY, undefined);
		await rememberState(context, LAST_CHECKED_KEY, Date.now());
		return { kind: matches ? "unchanged" : "updated" };
	});
}

function queueUpdate(
	context: vscode.ExtensionContext,
	run: (target: vscode.Uri) => Promise<UpdateOutcome>
): Promise<UpdateOutcome> {
	const target = grammarUri(context);
	const key = target.toString();
	const previous = queuedUpdates.get(key) ?? Promise.resolve();
	const queued = previous.then(async (): Promise<UpdateOutcome> => {
		try {
			return await run(target);
		} catch (error) {
			const reason = error instanceof Error ? error.message : String(error);
			getOutput().warn(`TOML grammar operation failed: ${reason}`);
			return { kind: "failed", reason };
		}
	});
	queuedUpdates.set(key, queued);
	return queued.finally(() => {
		if (queuedUpdates.get(key) === queued) queuedUpdates.delete(key);
	});
}

async function updateGrammar(
	context: vscode.ExtensionContext,
	target: vscode.Uri,
	force: boolean
): Promise<UpdateOutcome> {
	const output = getOutput();
	if (!force && context.extensionMode !== vscode.ExtensionMode.Production)
		return { kind: "disabled" };

	const config = vscode.workspace.getConfiguration("langToolkit");
	const userSetting = <T>(key: string): T | undefined => {
		const setting = config.inspect<T>(key);
		return setting?.globalValue ?? setting?.defaultValue;
	};
	if (!force && !userSetting<boolean>("toml.grammarUpdate.enabled")) {
		return { kind: "disabled" };
	}

	const lastCheckedAt = context.globalState.get<number>(LAST_CHECKED_KEY);
	if (!force && !shouldCheckForUpdate(lastCheckedAt, Date.now(), GRAMMAR_UPDATE_INTERVAL_MS)) {
		return { kind: "throttled" };
	}

	const url = userSetting<string>("toml.grammarUpdate.url")?.trim() ?? "";
	if (url.length === 0) return { kind: "failed", reason: "the update URL is empty" };

	// 无论成功失败都记一次时间戳: 否则上游持续不可达时每次激活都会重试。
	await rememberState(context, LAST_CHECKED_KEY, Date.now());

	const headers: Record<string, string> = { accept: "application/json, text/plain" };
	if (context.globalState.get(LEGACY_ETAG_KEY) !== undefined)
		await rememberState(context, LEGACY_ETAG_KEY, undefined);
	const onDisk = await readIfExists(target);
	const urlDigest = grammarDigest(Buffer.from(url, "utf8"));
	const etag = etagForRequest(
		context.globalState.get<unknown>(ETAG_RECORD_KEY),
		onDisk ? grammarDigest(onDisk) : undefined,
		urlDigest
	);
	// 手动检查总是下载完整内容, 允许修复本地文件。
	if (etag && !force) headers["if-none-match"] = etag;

	const response = await fetch(url, { headers, signal: AbortSignal.timeout(20_000) });
	if (response.status === 304 && headers["if-none-match"]) {
		output.debug("TOML grammar is up to date (304).");
		return { kind: "unchanged" };
	}
	if (!response.ok) {
		const reason = `HTTP ${response.status}`;
		output.warn(`TOML grammar update failed: ${reason}`);
		return { kind: "failed", reason };
	}

	const text = await response.text();
	if (!(await canTokenizeTomlGrammar(text, context.asAbsolutePath("out/onig.wasm")))) {
		const reason = "the downloaded content is not a usable TOML TextMate grammar";
		output.warn(`TOML grammar update rejected: ${reason}`);
		return { kind: "failed", reason };
	}

	const next = Buffer.from(text, "utf8");
	const changed = !onDisk?.equals(next);
	if (changed) await replaceGrammar(target, next);
	const responseEtag = response.headers.get("etag");
	const record: EtagRecord | undefined = responseEtag
		? { etag: responseEtag, sha256: grammarDigest(next), urlDigest }
		: undefined;
	await rememberState(context, ETAG_RECORD_KEY, record);
	if (changed) output.info("TOML grammar updated. Reload the window to apply it.");
	return { kind: changed ? "updated" : "unchanged" };
}

async function replaceGrammar(target: vscode.Uri, next: Uint8Array): Promise<void> {
	const temporary = target.with({ path: `${target.path}.${randomUUID()}.tmp` });
	try {
		await vscode.workspace.fs.writeFile(temporary, next);
		await vscode.workspace.fs.rename(temporary, target, { overwrite: true });
	} catch (error) {
		await safeDelete(temporary);
		throw error;
	}
}

async function rememberState(
	context: vscode.ExtensionContext,
	key: string,
	value: unknown
): Promise<void> {
	try {
		await context.globalState.update(key, value);
	} catch (error) {
		getOutput().warn(`Failed to save TOML grammar state (${key}): ${String(error)}`);
	}
}

async function readIfExists(uri: vscode.Uri): Promise<Buffer | undefined> {
	try {
		return Buffer.from(await vscode.workspace.fs.readFile(uri));
	} catch {
		return undefined;
	}
}

async function safeDelete(uri: vscode.Uri): Promise<void> {
	try {
		await vscode.workspace.fs.delete(uri);
	} catch {
		// 临时文件本来就可能不存在, 清理失败不值得让整个流程失败。
	}
}
