import * as vscode from "vscode";

import * as ansi from "../shared/ansi";
import { debounce } from "../shared/debounce";
import { LruCache } from "../shared/lru";
import { getOutput } from "../shared/output";
import { buildTextDecoration } from "../shared/textDecoration";

/**
 * ANSI 转义序列的着色与预览。
 *
 * 结构上刻意与两个语言服务器无关: 这里没有 LSP, 只有 `TextEditorDecorationType`。ANSI 的
 * 着色是**有状态**的 (一个 `\x1b[31m` 一直生效到下一个序列, 跨越任意多行), TextMate 语法
 * 是行内局部的正则匹配, 表达不了这种状态传递 —— 所以只能自己解析再打装饰, 没有捷径。
 *
 * 相对上游 (iliazeus/vscode-ansi) 补了两处:
 *
 * 1. **去抖。** 上游每次按键都全量重解析文档, 大日志会卡。
 * 2. **装饰类型的上界。** 上游按样式组合缓存且无界增长; 真彩色让取值空间到 1600 万级,
 *    每个组合都是一个不会自己释放的宿主资源。这里用 LRU 封顶。
 */

/**
 * 装饰类型缓存的上界。超过后按最久未使用逐出并 dispose, 但跳过可见编辑器仍在用的
 * 类型 —— 否则单个文档的样式组合一多, 刚打上的颜色就会被自己逐出而静默消失。因此这是软上界:
 * 可见内容确实需要更多组合时缓存会暂时超出, 不再可见后回落。
 */
const DECORATION_TYPE_LIMIT = 512;

/** 连续输入时的重解析间隔。 */
const REDRAW_DEBOUNCE_MS = 300;

/** 合并预览更新的时间窗口; 持续追加时也最多等待一个窗口, 避免预览一直停在旧内容。 */
const PREVIEW_UPDATE_INTERVAL_MS = 300;

/** 预览文档的 uri scheme。 */
const PREVIEW_SCHEME = "langToolkit.ansi";

const ANSI_LANGUAGE_ID = "ansi";

const themeColors: Record<ansi.NamedColor, vscode.ThemeColor | undefined> = {
	[ansi.NamedColor.DefaultBackground]: undefined,
	[ansi.NamedColor.DefaultForeground]: undefined,

	[ansi.NamedColor.Black]: new vscode.ThemeColor("terminal.ansiBlack"),
	[ansi.NamedColor.BrightBlack]: new vscode.ThemeColor("terminal.ansiBrightBlack"),
	[ansi.NamedColor.White]: new vscode.ThemeColor("terminal.ansiWhite"),
	[ansi.NamedColor.BrightWhite]: new vscode.ThemeColor("terminal.ansiBrightWhite"),
	[ansi.NamedColor.Red]: new vscode.ThemeColor("terminal.ansiRed"),
	[ansi.NamedColor.BrightRed]: new vscode.ThemeColor("terminal.ansiBrightRed"),
	[ansi.NamedColor.Green]: new vscode.ThemeColor("terminal.ansiGreen"),
	[ansi.NamedColor.BrightGreen]: new vscode.ThemeColor("terminal.ansiBrightGreen"),
	[ansi.NamedColor.Yellow]: new vscode.ThemeColor("terminal.ansiYellow"),
	[ansi.NamedColor.BrightYellow]: new vscode.ThemeColor("terminal.ansiBrightYellow"),
	[ansi.NamedColor.Blue]: new vscode.ThemeColor("terminal.ansiBlue"),
	[ansi.NamedColor.BrightBlue]: new vscode.ThemeColor("terminal.ansiBrightBlue"),
	[ansi.NamedColor.Magenta]: new vscode.ThemeColor("terminal.ansiMagenta"),
	[ansi.NamedColor.BrightMagenta]: new vscode.ThemeColor("terminal.ansiBrightMagenta"),
	[ansi.NamedColor.Cyan]: new vscode.ThemeColor("terminal.ansiCyan"),
	[ansi.NamedColor.BrightCyan]: new vscode.ThemeColor("terminal.ansiBrightCyan"),
};

/**
 * 反色时默认前景/背景必须解析成具体颜色。
 *
 * 平时把默认色留成 undefined, 让编辑器自己的前景背景生效; 但 `\x1b[7m` 要把两者对调,
 * 此时 undefined 换过去就成了"不设置", 反色会无声地失效。
 */
const explicitThemeColors: Record<ansi.NamedColor, vscode.ThemeColor | undefined> = {
	...themeColors,
	[ansi.NamedColor.DefaultBackground]: new vscode.ThemeColor("editor.background"),
	[ansi.NamedColor.DefaultForeground]: new vscode.ThemeColor("editor.foreground"),
};

function convertColor(
	color: ansi.Color,
	explicitDefaults: boolean
): vscode.ThemeColor | string | undefined {
	if (color & ansi.ColorFlags.Named) {
		return (explicitDefaults ? explicitThemeColors : themeColors)[color as ansi.NamedColor];
	}
	return `#${color.toString(16).padStart(6, "0")}`;
}

/** `textDecoration` 是一段 CSS, 放不进 ThemeColor 对象; 命名色改写成对应的 CSS 变量, 仍随主题变化。 */
function cssColor(color: ansi.Color): string | undefined {
	const converted = convertColor(color, false);
	if (converted === undefined || typeof converted === "string") return converted;
	return `var(--vscode-${converted.id.replace(/\./g, "-")})`;
}

function buildDecorationType(style: ansi.Style): vscode.TextEditorDecorationType {
	const inverse = (style.attributeFlags & ansi.AttributeFlags.Inverse) !== 0;
	const background = inverse ? style.foregroundColor : style.backgroundColor;
	const foreground = inverse ? style.backgroundColor : style.foregroundColor;

	const textDecoration = buildTextDecoration(style, cssColor);

	return vscode.window.createTextEditorDecorationType({
		backgroundColor: convertColor(background, inverse),
		color: convertColor(foreground, inverse),
		fontWeight: style.attributeFlags & ansi.AttributeFlags.Bold ? "bold" : undefined,
		fontStyle: style.attributeFlags & ansi.AttributeFlags.Italic ? "italic" : undefined,
		textDecoration,
		// Conceal 是"隐藏", 但真把文字设成透明会让人以为文件损坏; 压到很低的透明度既表达了
		// 语义, 又留下"这里有东西"的线索。Faint 用同样的手法, 只是没那么极端。
		opacity:
			style.attributeFlags & ansi.AttributeFlags.Conceal
				? "10%"
				: style.attributeFlags & ansi.AttributeFlags.Faint
					? "50%"
					: undefined,
	});
}

class AnsiDecorator implements vscode.Disposable {
	/** 转义序列本身的装饰: 淡出但不隐藏, 免得看不出光标停在哪。 */
	private readonly _escapeType = vscode.window.createTextEditorDecorationType({ opacity: "40%" });

	private readonly _types = new LruCache<string, vscode.TextEditorDecorationType>(
		DECORATION_TYPE_LIMIT,
		type => {
			type.dispose();
			this._disposed.add(type);
		},
		type => !this._isInUse(type)
	);

	/** 记住每个编辑器实际用过的装饰类型, 清除时才知道要清哪些。 */
	private readonly _applied = new WeakMap<
		vscode.TextEditor,
		Set<vscode.TextEditorDecorationType>
	>();

	/** 已 dispose 的类型; 不可见编辑器的 `_applied` 里可能还留着, 清理时跳过。 */
	private readonly _disposed = new WeakSet<vscode.TextEditorDecorationType>();

	private _isInUse(type: vscode.TextEditorDecorationType): boolean {
		return vscode.window.visibleTextEditors.some(
			editor => this._applied.get(editor)?.has(type) === true
		);
	}

	public dispose(): void {
		this._escapeType.dispose();
		this._types.clear();
	}

	private _typeFor(key: string, style: ansi.Style): vscode.TextEditorDecorationType {
		const cached = this._types.get(key);
		if (cached) return cached;
		const created = buildDecorationType(style);
		this._types.set(key, created, false);
		return created;
	}

	public trim(): void {
		if (vscode.window.visibleTextEditors.some(isAnsiEditor)) this._types.trim();
		else this._types.clear();
	}

	public apply(editor: vscode.TextEditor, snapshot?: PreviewSnapshot): void {
		const parser = ansi.createTerminalParser();
		const styles = new Map<string, { style: ansi.Style; ranges: vscode.Range[] }>();
		const escapes: vscode.Range[] = [];

		let nextLine = 0;
		for (const range of editor.visibleRanges) {
			const end = Math.min(range.end.line, editor.document.lineCount - 1);
			if (!snapshot) {
				// 状态跨行, 先读到视口起点, 只给可见行创建装饰。
				for (; nextLine < range.start.line; nextLine += 1)
					parser.appendLine(editor.document.lineAt(nextLine).text);
			}
			for (nextLine = Math.max(nextLine, range.start.line); nextLine <= end; nextLine += 1) {
				const spans =
					snapshot?.spans[nextLine] ??
					parser.appendLine(editor.document.lineAt(nextLine).text);
				for (const span of spans) {
					const { offset, length, ...style } = span;

					if (style.attributeFlags & ansi.AttributeFlags.EscapeSequence) {
						escapes.push(new vscode.Range(nextLine, offset, nextLine, offset + length));
						continue;
					}
					const key = JSON.stringify(style);
					if (!styles.has(key)) styles.set(key, { style, ranges: [] });
					styles
						.get(key)!
						.ranges.push(new vscode.Range(nextLine, offset, nextLine, offset + length));
				}
			}
		}

		// 先清掉上一轮用过但这一轮没有的装饰, 否则删掉一个转义序列后旧颜色会留在屏幕上。
		const previous = this._applied.get(editor);
		const current = new Set<vscode.TextEditorDecorationType>();

		for (const [key, { style, ranges }] of styles) {
			const type = this._typeFor(key, style);
			current.add(type);
			editor.setDecorations(type, ranges);
		}
		editor.setDecorations(this._escapeType, escapes);
		current.add(this._escapeType);

		if (previous) {
			for (const stale of previous) {
				if (!current.has(stale) && !this._disposed.has(stale))
					editor.setDecorations(stale, []);
			}
		}
		this._applied.set(editor, current);
	}

	public clear(editor: vscode.TextEditor): void {
		const previous = this._applied.get(editor);
		if (!previous) return;
		for (const type of previous) {
			if (!this._disposed.has(type)) editor.setDecorations(type, []);
		}
		this._applied.delete(editor);
	}
}

interface PreviewSnapshot {
	text: string;
	spans: ansi.Span[][];
}

function snapshotPreview(document: vscode.TextDocument): PreviewSnapshot {
	const parser = ansi.createTerminalParser();
	const lines: string[] = [];
	const spans: ansi.Span[][] = [];
	for (let line = 0; line < document.lineCount; line += 1) {
		const text = document.lineAt(line).text;
		const kept: string[] = [];
		const styled: ansi.Span[] = [];
		let stripped = 0;
		for (const span of parser.appendLine(text)) {
			if (span.attributeFlags & ansi.AttributeFlags.EscapeSequence) {
				stripped += span.length;
			} else {
				kept.push(text.slice(span.offset, span.offset + span.length));
				styled.push({ ...span, offset: span.offset - stripped });
			}
		}
		lines.push(kept.join(""));
		spans.push(styled);
	}
	return { text: lines.join("\n"), spans };
}

/**
 * 预览: 剥掉转义序列后的纯文本, 以虚拟文档呈现。
 *
 * 用 `TextDocumentContentProvider` 而不是 webview —— 预览因此是一个**真正的编辑器**, 搜索,
 * 选择, 复制, 与原文并排滚动全部是编辑器自带的, 不用自己实现, 也不用维护一套 HTML/CSS。
 */
class AnsiPreviewProvider implements vscode.TextDocumentContentProvider {
	private readonly _onDidChange = new vscode.EventEmitter<vscode.Uri>();
	public readonly onDidChange = this._onDidChange.event;

	private readonly _watched = new Map<string, Map<string, vscode.Uri>>();
	private readonly _snapshots = new Map<string, PreviewSnapshot>();

	/** 每个源文档独立合并更新, 窗口内后续变更不推迟已排定的通知。 */
	private readonly _pendingNotifications = new Map<string, ReturnType<typeof setTimeout>>();

	public constructor(private readonly _redraw: (uri: vscode.Uri) => void) {}

	public static toPreviewUri(source: vscode.Uri): vscode.Uri {
		const name = source.path.split("/").pop() ?? "preview";
		return vscode.Uri.from({
			scheme: PREVIEW_SCHEME,
			authority: "preview",
			path: `/Preview: ${name}`,
			query: source.toString(),
		});
	}

	public static toSourceUri(preview: vscode.Uri): vscode.Uri {
		return vscode.Uri.parse(preview.query, true);
	}

	public notifySourceChanged(source: vscode.Uri): void {
		const key = source.toString();
		if (!this._watched.has(key) || this._pendingNotifications.has(key)) return;
		const timer = setTimeout(() => {
			this._pendingNotifications.delete(key);
			for (const uri of this._watched.get(key)?.values() ?? []) this._onDidChange.fire(uri);
		}, PREVIEW_UPDATE_INTERVAL_MS);
		this._pendingNotifications.set(key, timer);
	}

	public async provideTextDocumentContent(
		uri: vscode.Uri,
		token: vscode.CancellationToken
	): Promise<string> {
		const source = AnsiPreviewProvider.toSourceUri(uri);
		const key = uri.toString();
		const wasOpen = this._snapshots.has(key);
		const document = await vscode.workspace.openTextDocument(source);
		const snapshot = snapshotPreview(document);
		if (!token.isCancellationRequested && (!wasOpen || this._snapshots.has(key))) {
			const sourceKey = source.toString();
			let documents = this._watched.get(sourceKey);
			if (!documents) this._watched.set(sourceKey, (documents = new Map()));
			documents.set(key, uri);
			this._snapshots.set(key, snapshot);
			this._redraw(uri);
		}
		return snapshot.text;
	}

	public snapshot(uri: vscode.Uri): PreviewSnapshot | undefined {
		return this._snapshots.get(uri.toString());
	}

	public close(uri: vscode.Uri): void {
		const key = uri.toString();
		if (!this._snapshots.delete(key)) return;
		const sourceKey = AnsiPreviewProvider.toSourceUri(uri).toString();
		const documents = this._watched.get(sourceKey);
		documents?.delete(key);
		if (documents?.size !== 0) return;
		this._watched.delete(sourceKey);
		const timer = this._pendingNotifications.get(sourceKey);
		if (timer !== undefined) clearTimeout(timer);
		this._pendingNotifications.delete(sourceKey);
	}

	public dispose(): void {
		for (const timer of this._pendingNotifications.values()) clearTimeout(timer);
		this._pendingNotifications.clear();
		this._watched.clear();
		this._snapshots.clear();
		this._onDidChange.dispose();
	}
}

function isAnsiEditor(editor: vscode.TextEditor): boolean {
	return (
		editor.document.languageId === ANSI_LANGUAGE_ID ||
		editor.document.uri.scheme === PREVIEW_SCHEME
	);
}

export function registerAnsi(context: vscode.ExtensionContext): void {
	const decorator = new AnsiDecorator();
	const preview = new AnsiPreviewProvider(uri => redrawDocument(uri));
	const displayed = new WeakMap<
		vscode.TextDocument,
		{ version: number; snapshot: PreviewSnapshot }
	>();
	context.subscriptions.push(decorator, preview);

	context.subscriptions.push(
		vscode.workspace.registerTextDocumentContentProvider(PREVIEW_SCHEME, preview)
	);

	const redraw = (editor: vscode.TextEditor): void => {
		if (!isAnsiEditor(editor)) {
			decorator.clear(editor);
			return;
		}
		try {
			if (editor.document.uri.scheme === PREVIEW_SCHEME) {
				const document = editor.document;
				const next = preview.snapshot(document.uri);
				if (!next) return;
				const previous = displayed.get(document);
				if (previous?.snapshot === next && previous.version === document.version) {
					decorator.apply(editor, next);
					return;
				}
				// provider 返回新内容后宿主才更新虚拟文档; 颜色单独变化时宿主不会发文本变更。
				if (document.getText().replaceAll("\r\n", "\n") === next.text) {
					displayed.set(document, { version: document.version, snapshot: next });
					decorator.apply(editor, next);
				} else if (previous?.version === document.version) {
					decorator.apply(editor, previous.snapshot);
				} else {
					decorator.clear(editor);
				}
			} else {
				decorator.apply(editor);
			}
		} catch (error) {
			getOutput().warn(`ANSI decoration failed: ${String(error)}`);
		}
	};

	const redrawWhere = (includes: (editor: vscode.TextEditor) => boolean): void => {
		for (const editor of vscode.window.visibleTextEditors) if (includes(editor)) redraw(editor);
		decorator.trim();
	};
	const redrawDocument = (uri: vscode.Uri): void => {
		const key = uri.toString();
		redrawWhere(editor => editor.document.uri.toString() === key);
	};
	const redrawAll = (): void => redrawWhere(() => true);
	const redrawSoon = debounce(
		() =>
			redrawWhere(
				editor =>
					editor.document.languageId === ANSI_LANGUAGE_ID &&
					editor.document.uri.scheme !== PREVIEW_SCHEME
			),
		REDRAW_DEBOUNCE_MS
	);
	context.subscriptions.push({ dispose: () => redrawSoon.cancel() });

	context.subscriptions.push(
		vscode.window.onDidChangeVisibleTextEditors(redrawAll),
		vscode.window.onDidChangeTextEditorVisibleRanges(event => {
			redraw(event.textEditor);
			decorator.trim();
		}),
		vscode.workspace.onDidChangeTextDocument(event => {
			preview.notifySourceChanged(event.document.uri);
			if (event.document.uri.scheme === PREVIEW_SCHEME) redrawDocument(event.document.uri);
			else if (event.document.languageId === ANSI_LANGUAGE_ID) redrawSoon();
		}),
		vscode.workspace.onDidOpenTextDocument(document => {
			redrawDocument(document.uri);
		}),
		vscode.workspace.onDidCloseTextDocument(document => {
			if (document.uri.scheme === PREVIEW_SCHEME) {
				preview.close(document.uri);
				displayed.delete(document);
			}
		})
	);

	const showPreview = async (column: vscode.ViewColumn): Promise<void> => {
		const source = vscode.window.activeTextEditor?.document.uri;
		if (!source) return;
		await vscode.window.showTextDocument(AnsiPreviewProvider.toPreviewUri(source), {
			viewColumn: column,
		});
	};

	context.subscriptions.push(
		vscode.commands.registerCommand("langToolkit.ansi.showPreview", () =>
			showPreview(vscode.ViewColumn.Active)
		),
		vscode.commands.registerCommand("langToolkit.ansi.showPreviewToSide", () =>
			showPreview(vscode.ViewColumn.Beside)
		)
	);

	redrawAll();
}
