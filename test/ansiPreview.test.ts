import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type * as vscode from "vscode";

const host = vi.hoisted(() => ({
	onDidChangeTextDocument: vi.fn(),
	onDidCloseTextDocument: vi.fn(),
	onDidChangeVisibleTextEditors: vi.fn(),
	registerTextDocumentContentProvider: vi.fn(),
	openTextDocument: vi.fn(),
	showTextDocument: vi.fn(),
	registerCommand: vi.fn(),
	createDecoration: vi.fn(),
	visibleTextEditors: [] as vscode.TextEditor[],
}));

vi.mock("vscode", () => {
	class EventEmitter<T> {
		private readonly listeners = new Set<(value: T) => void>();
		readonly event = (listener: (value: T) => void) => {
			this.listeners.add(listener);
			return { dispose: () => this.listeners.delete(listener) };
		};
		fire(value: T): void {
			for (const listener of this.listeners) listener(value);
		}
		dispose(): void {
			this.listeners.clear();
		}
	}
	const disposable = () => ({ dispose() {} });
	const parse = (value: string) => {
		const url = new URL(value);
		return {
			path: decodeURIComponent(url.pathname),
			query: decodeURIComponent(url.search.slice(1)),
			scheme: value.slice(0, value.indexOf(":")),
			toString: () => value,
		};
	};
	return {
		EventEmitter,
		ThemeColor: class {
			constructor(readonly id: string) {}
		},
		Uri: {
			parse,
			from: ({
				scheme,
				authority,
				path,
				query,
			}: {
				scheme: string;
				authority: string;
				path: string;
				query: string;
			}) =>
				parse(
					`${scheme}://${authority}${path.split("/").map(encodeURIComponent).join("/")}?${encodeURIComponent(query)}`
				),
		},
		Range: class {
			constructor(
				readonly startLine: number,
				readonly startColumn: number,
				readonly endLine: number,
				readonly endColumn: number
			) {}
		},
		workspace: { ...host, onDidOpenTextDocument: disposable },
		window: {
			visibleTextEditors: host.visibleTextEditors,
			get activeTextEditor() {
				return host.visibleTextEditors[0];
			},
			createTextEditorDecorationType: host.createDecoration,
			onDidChangeVisibleTextEditors: host.onDidChangeVisibleTextEditors,
			onDidChangeTextEditorVisibleRanges: disposable,
			showTextDocument: host.showTextDocument,
		},
		commands: { registerCommand: host.registerCommand },
		ViewColumn: { Active: 1, Beside: 2 },
	};
});

import { Uri } from "vscode";

import { registerAnsi } from "../src/features/ansi";

describe("ANSI 预览更新", () => {
	let subscriptions: vscode.Disposable[];
	let provider: vscode.TextDocumentContentProvider;
	let onChange: (event: { document: vscode.TextDocument }) => void;
	let onClose: (document: vscode.TextDocument) => void;
	let notifications: ReturnType<typeof vi.fn<(uri: vscode.Uri) => void>>;

	beforeEach(() => {
		vi.useFakeTimers();
		vi.clearAllMocks();
		host.visibleTextEditors.length = 0;
		host.onDidChangeTextDocument.mockReturnValue({ dispose() {} });
		host.onDidCloseTextDocument.mockReturnValue({ dispose() {} });
		host.onDidChangeVisibleTextEditors.mockReturnValue({ dispose() {} });
		host.registerCommand.mockReturnValue({ dispose() {} });
		host.createDecoration.mockImplementation((options: object) => ({
			dispose: vi.fn(),
			options,
		}));
		host.registerTextDocumentContentProvider.mockReturnValue({ dispose() {} });
		subscriptions = [];
		registerAnsi({ subscriptions } as vscode.ExtensionContext);
		provider = host.registerTextDocumentContentProvider.mock.calls[0][1];
		onChange = host.onDidChangeTextDocument.mock.calls[0][0];
		onClose = host.onDidCloseTextDocument.mock.calls[0][0];
		notifications = vi.fn();
		subscriptions.push(provider.onDidChange!(notifications));
	});

	afterEach(() => {
		for (const subscription of subscriptions) subscription.dispose();
		vi.useRealTimers();
	});

	const previewOf = (uri: vscode.Uri): vscode.Uri =>
		Uri.from({
			scheme: "langToolkit.ansi",
			authority: "preview",
			path: `/Preview: ${uri.path.split("/").at(-1)}`,
			query: uri.toString(),
		});
	const render = (uri: vscode.Uri) =>
		provider.provideTextDocumentContent(uri, {} as vscode.CancellationToken);

	async function watch(
		name: string,
		getLine = () => "\x1b[31m原始日志"
	): Promise<vscode.TextDocument> {
		const uri = Uri.parse(`file:///${name}`);
		const document = {
			uri,
			languageId: "ansi",
			lineCount: 1,
			lineAt: () => ({ text: getLine() }),
		} as unknown as vscode.TextDocument;
		host.openTextDocument.mockResolvedValue(document);
		await render(previewOf(uri));
		return document;
	}

	it("持续追加时定期更新, 停止后保留最后一次变更", async () => {
		const document = await watch("continuous.log");
		for (let index = 0; index < 10; index += 1) {
			onChange({ document });
			vi.advanceTimersByTime(100);
		}
		expect(notifications).toHaveBeenCalledTimes(3);
		vi.advanceTimersByTime(200);
		expect(notifications).toHaveBeenCalledTimes(4);
	});

	it("切换源文件语言后仍同步已有预览, 无关文档不触发更新", async () => {
		const document = await watch("source.log");
		onChange({ document: { ...document, languageId: "plaintext" } });
		onChange({
			document: {
				...document,
				uri: Uri.parse("file:///unwatched.ts"),
				languageId: "typescript",
			},
		});
		vi.advanceTimersByTime(300);
		expect(notifications).toHaveBeenCalledTimes(1);
		expect(notifications.mock.calls[0][0].query).toBe(document.uri.toString());
	});

	it("命令和内容提供器往返保留文件名中的 #、? 和百分号", async () => {
		const document = await watch("example%23one%3Ftwo%2523.log");
		host.visibleTextEditors.push({ document } as vscode.TextEditor);
		const show = host.registerCommand.mock.calls.find(
			([name]) => name === "langToolkit.ansi.showPreview"
		)![1];
		await show();
		const uri = host.showTextDocument.mock.calls[0][0] as vscode.Uri;
		expect(uri.path).toBe("/Preview: example#one?two%23.log");
		expect(await render(Uri.parse(uri.toString()))).toBe("原始日志");
		expect(host.openTextDocument.mock.lastCall?.[0].toString()).toBe(document.uri.toString());
	});

	it("关闭最后一个预览时取消待发通知, 关闭后源变化也不会重新排队", async () => {
		const source = await watch("closed.log");
		const firstUri = previewOf(source.uri);
		const secondUri = Uri.from({
			scheme: firstUri.scheme,
			authority: "other",
			path: firstUri.path,
			query: firstUri.query,
		});
		await render(secondUri);
		const plain = { ...source, languageId: "plaintext" };
		onChange({ document: plain });
		onClose({ uri: firstUri } as vscode.TextDocument);
		vi.advanceTimersByTime(300);
		expect(notifications.mock.calls.map(([uri]) => uri.toString())).toEqual([
			secondUri.toString(),
		]);
		onChange({ document: plain });
		onClose({ uri: secondUri } as vscode.TextDocument);
		onChange({ document: plain });
		expect(vi.getTimerCount()).toBe(0);
	});

	it("源文本仅改变颜色时直接刷新, 不等待预览文本变更事件", async () => {
		let line = "\x1b[31mtext";
		const source = await watch("colors.log", () => line);
		const uri = previewOf(source.uri);
		const document = { uri, getText: () => "text", version: 1, lineCount: 1 };
		const setDecorations = vi.fn();
		const editor = {
			document,
			visibleRanges: [{ start: { line: 0 }, end: { line: 0 } }],
			setDecorations,
		};
		host.visibleTextEditors.push(editor as unknown as vscode.TextEditor);
		host.onDidChangeVisibleTextEditors.mock.calls[0][0]();
		const colored = (id: string) =>
			setDecorations.mock.calls.some(
				([type, ranges]) => type.options.color?.id === id && ranges.length > 0
			);
		expect(colored("terminal.ansiRed")).toBe(true);
		setDecorations.mockClear();
		line = "\x1b[32mtext";
		onChange({ document: { ...source, languageId: "plaintext" } });
		vi.advanceTimersByTime(300);
		expect(await render(uri)).toBe("text");
		expect(colored("terminal.ansiGreen")).toBe(true);
		expect(colored("terminal.ansiRed")).toBe(false);
	});

	it("只为可见行创建样式, 最后一个视图关闭时立即释放装饰类型", () => {
		const lines = ["\x1b[31moff view", "visible", "\x1b[32moff view"];
		const setDecorations = vi.fn();
		host.visibleTextEditors.push({
			document: {
				uri: Uri.parse("file:///viewport.ans"),
				languageId: "ansi",
				lineCount: lines.length,
				lineAt: (line: number) => ({ text: lines[line] }),
			},
			visibleRanges: [{ start: { line: 1 }, end: { line: 1 } }],
			setDecorations,
		} as unknown as vscode.TextEditor);
		const changeVisibleEditors = host.onDidChangeVisibleTextEditors.mock.calls[0][0];
		changeVisibleEditors();
		const styles = host.createDecoration.mock.results.map(({ value }) => value);
		expect(styles.map(type => type.options.color?.id)).toEqual([undefined, "terminal.ansiRed"]);
		expect(setDecorations.mock.calls[0][1]).toEqual([
			{ startLine: 1, startColumn: 0, endLine: 1, endColumn: 7 },
		]);
		host.visibleTextEditors.length = 0;
		changeVisibleEditors();
		expect(styles[1].dispose).toHaveBeenCalledOnce();
	});

	it("多个预览分别合并更新, 释放时取消待发通知", async () => {
		const first = await watch("first.log");
		const second = await watch("second.log");
		onChange({ document: first });
		vi.advanceTimersByTime(100);
		onChange({ document: second });
		vi.advanceTimersByTime(200);
		expect(notifications).toHaveBeenCalledTimes(1);
		vi.advanceTimersByTime(100);
		expect(notifications).toHaveBeenCalledTimes(2);
		onChange({ document: first });
		for (const subscription of subscriptions) subscription.dispose();
		subscriptions = [];
		expect(vi.getTimerCount()).toBe(0);
		vi.advanceTimersByTime(300);
		expect(notifications).toHaveBeenCalledTimes(2);
	});
});
