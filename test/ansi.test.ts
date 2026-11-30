import { readFileSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import {
	AttributeFlags,
	ColorFlags,
	DefaultStyle,
	createTerminalParser,
	NamedColor,
	Parser,
	type Span,
} from "../src/shared/ansi";
import { buildTextDecoration } from "../src/shared/textDecoration";

const ESC = "";

/** 只保留正文 span, 丢掉转义序列与空 span —— 断言时关心的通常是这些。 */
function textSpans(spans: Span[]): Span[] {
	return spans.filter(
		span => !(span.attributeFlags & AttributeFlags.EscapeSequence) && span.length > 0
	);
}

function fixture(name: string): string {
	return readFileSync(join(__dirname, "fixtures", name), "utf8");
}

describe("Parser: 基本 SGR", () => {
	it("无转义序列时整行是一个默认样式的 span", () => {
		const spans = textSpans(new Parser().appendLine("plain text"));
		expect(spans).toHaveLength(1);
		expect(spans[0]).toMatchObject({ offset: 0, length: 10, ...DefaultStyle });
	});

	it("前景色生效于其后的文本", () => {
		const spans = textSpans(new Parser().appendLine(`${ESC}[31mred`));
		expect(spans).toHaveLength(1);
		expect(spans[0]?.foregroundColor).toBe(NamedColor.Red);
	});

	it("亮色走 Bright 标志位", () => {
		const spans = textSpans(new Parser().appendLine(`${ESC}[91mbright red`));
		expect(spans[0]?.foregroundColor).toBe(NamedColor.BrightRed);
	});

	it("SGR 0 重置全部样式", () => {
		const spans = textSpans(new Parser().appendLine(`${ESC}[1;31mbold red${ESC}[0mplain`));
		expect(spans[0]?.attributeFlags & AttributeFlags.Bold).toBeTruthy();
		expect(spans[1]?.attributeFlags & AttributeFlags.Bold).toBeFalsy();
		expect(spans[1]?.foregroundColor).toBe(DefaultStyle.foregroundColor);
	});

	it("空参数等价于 SGR 0", () => {
		const spans = textSpans(new Parser().appendLine(`${ESC}[31mred${ESC}[mplain`));
		expect(spans[1]?.foregroundColor).toBe(DefaultStyle.foregroundColor);
	});

	it("属性可叠加, 并能被对应的关闭码单独撤销", () => {
		const spans = textSpans(
			new Parser().appendLine(`${ESC}[1m${ESC}[4mboth${ESC}[24monly bold`)
		);
		expect(spans[0]?.attributeFlags & AttributeFlags.Bold).toBeTruthy();
		expect(spans[0]?.attributeFlags & AttributeFlags.Underline).toBeTruthy();
		expect(spans[1]?.attributeFlags & AttributeFlags.Bold).toBeTruthy();
		expect(spans[1]?.attributeFlags & AttributeFlags.Underline).toBeFalsy();
	});
});

describe("Parser: 双下划线与冒号子参数", () => {
	it("编辑器用的解析器把 SGR 21 当作双下划线, 不关闭粗体", () => {
		const spans = textSpans(createTerminalParser().appendLine(`${ESC}[1;4m${ESC}[21mtext`));
		expect(spans[0]?.attributeFlags & AttributeFlags.DoubleUnderline).toBeTruthy();
		expect(spans[0]?.attributeFlags & AttributeFlags.Underline).toBeFalsy();
		expect(spans[0]?.attributeFlags & AttributeFlags.Bold).toBeTruthy();
	});

	it("SGR 24 同时关闭单线与双线下划线", () => {
		const spans = textSpans(
			createTerminalParser().appendLine(`${ESC}[21mdouble${ESC}[24mnone`)
		);
		expect(
			spans[1]?.attributeFlags & (AttributeFlags.Underline | AttributeFlags.DoubleUnderline)
		).toBeFalsy();
	});

	it("默认选项仍保留上游语义: SGR 21 关闭粗体", () => {
		const spans = textSpans(new Parser().appendLine(`${ESC}[1m${ESC}[21mtext`));
		expect(spans[0]?.attributeFlags & AttributeFlags.Bold).toBeFalsy();
		expect(spans[0]?.attributeFlags & AttributeFlags.DoubleUnderline).toBeFalsy();
	});

	it("4:2 是双下划线, 4:0 关闭, 4:3 按单线近似", () => {
		const spans = textSpans(
			createTerminalParser().appendLine(`${ESC}[4:2ma${ESC}[4:0mb${ESC}[4:3mc${ESC}[4:mdd`)
		);
		expect(spans.map(span => span.length)).toEqual([1, 1, 1, 2]);
		expect(spans[0]?.attributeFlags & AttributeFlags.DoubleUnderline).toBeTruthy();
		expect(
			spans[1]?.attributeFlags & (AttributeFlags.Underline | AttributeFlags.DoubleUnderline)
		).toBeFalsy();
		expect(spans[2]?.attributeFlags & AttributeFlags.Underline).toBeTruthy();
		expect(spans[3]?.attributeFlags & AttributeFlags.Underline).toBeTruthy();
	});

	it("冒号分组与分号参数混用时各自生效", () => {
		const spans = textSpans(createTerminalParser().appendLine(`${ESC}[1;4:2;31mtext`));
		expect(spans[0]?.attributeFlags & AttributeFlags.Bold).toBeTruthy();
		expect(spans[0]?.attributeFlags & AttributeFlags.DoubleUnderline).toBeTruthy();
		expect(spans[0]?.foregroundColor).toBe(NamedColor.Red);
	});

	it("不认识的冒号分组被当作转义序列吞掉, 不改变样式也不进正文", () => {
		const spans = textSpans(createTerminalParser().appendLine(`${ESC}[38:2::1:2:3mtext`));
		expect(spans).toHaveLength(1);
		expect(spans[0]).toMatchObject({
			offset: 14,
			length: 4,
			foregroundColor: DefaultStyle.foregroundColor,
		});
	});
});

describe("Parser: 跨行状态", () => {
	it("样式跨行保持 —— TextMate 语法做不到的正是这一点", () => {
		const parser = new Parser();
		parser.appendLine(`${ESC}[31mfirst`);
		const second = textSpans(parser.appendLine("second line, still red"));
		expect(second[0]?.foregroundColor).toBe(NamedColor.Red);
	});

	it("clear() 把状态复位", () => {
		const parser = new Parser();
		parser.appendLine(`${ESC}[31mred`);
		parser.clear();
		const spans = textSpans(parser.appendLine("plain again"));
		expect(spans[0]?.foregroundColor).toBe(DefaultStyle.foregroundColor);
	});
});

describe("Parser: 扩展色", () => {
	it("256 色的前 16 个映射到命名色", () => {
		const spans = textSpans(new Parser().appendLine(`${ESC}[38;5;1mred`));
		expect(spans[0]?.foregroundColor).toBe(NamedColor.Red);
		const bright = textSpans(new Parser().appendLine(`${ESC}[38;5;9mbright`));
		expect(bright[0]?.foregroundColor).toBe(NamedColor.BrightRed);
	});

	it("256 色按 xterm 调色板查表解析", () => {
		const colorOf = (index: number): number => {
			const spans = textSpans(new Parser().appendLine(`${ESC}[38;5;${index}mX`));
			return spans[0]?.foregroundColor as number;
		};
		// 色立方首档内与跨档的取样: 17 是蓝色通道第一档, 86 横跨三个通道。
		expect(colorOf(17)).toBe(0x00005f);
		expect(colorOf(86)).toBe(0x5fffd7);
		// 灰阶段两端: 等间距换算在这里分别偏成 #000033 与 #ffffff。
		expect(colorOf(232)).toBe(0x080808);
		expect(colorOf(255)).toBe(0xeeeeee);
	});

	it("256 色的灰阶段落解析成等值 RGB", () => {
		const spans = textSpans(new Parser().appendLine(`${ESC}[38;5;232mgray`));
		const color = spans[0]?.foregroundColor as number;
		expect(color & ColorFlags.Named).toBe(0);
		expect((color >> 16) & 0xff).toBe(color & 0xff);
	});

	it("真彩色按 RGB 原样保留", () => {
		const spans = textSpans(new Parser().appendLine(`${ESC}[38;2;18;52;86mtruecolor`));
		expect(spans[0]?.foregroundColor).toBe(0x123456);
	});

	it("背景色同样支持 256 与真彩色", () => {
		const spans = textSpans(new Parser().appendLine(`${ESC}[48;2;1;2;3mbg`));
		expect(spans[0]?.backgroundColor).toBe(0x010203);
	});

	it("越界的 RGB 分量被忽略而不是写入错值", () => {
		const spans = textSpans(new Parser().appendLine(`${ESC}[38;2;999;0;0mbad`));
		expect(spans[0]?.foregroundColor).toBe(DefaultStyle.foregroundColor);
	});
});

describe("Parser: 非 SGR 与畸形序列", () => {
	it("光标移动等 CSI 序列被识别为转义序列, 不当作正文", () => {
		// 这正是 vt100 那类"只匹配 m 结尾"的实现会渲染成乱码的地方。
		const spans = new Parser().appendLine(`${ESC}[2Kcleared`);
		const escapes = spans.filter(span => span.attributeFlags & AttributeFlags.EscapeSequence);
		expect(escapes).toHaveLength(1);
		expect(escapes[0]?.length).toBe(4);
		expect(textSpans(spans)[0]?.length).toBe("cleared".length);
	});

	it("非 SGR 序列不改变样式", () => {
		const parser = new Parser();
		parser.appendLine(`${ESC}[31m`);
		const spans = textSpans(parser.appendLine(`${ESC}[1Astill red`));
		expect(spans[0]?.foregroundColor).toBe(NamedColor.Red);
	});

	it("行尾孤立的 ESC 不会让解析器越界", () => {
		expect(() => new Parser().appendLine(`text${ESC}`)).not.toThrow();
	});

	it("标记完整的 CSI 和 OSC 序列, 保留可见文字", () => {
		const text = `${ESC}[?25l${ESC}[1 q${ESC}[1~${ESC}]8;;https://example.test\x07文字${ESC}]8;;${ESC}\\${ESC}[?25h`;
		const spans = new Parser().appendLine(text);
		expect(
			spans.filter(span => span.attributeFlags & AttributeFlags.EscapeSequence)
		).toHaveLength(6);
		expect(
			textSpans(spans).map(span => text.slice(span.offset, span.offset + span.length))
		).toEqual(["文字"]);
	});

	it("空行不产生正文 span", () => {
		expect(textSpans(new Parser().appendLine(""))).toHaveLength(0);
	});
});

describe("Parser: 真实样本", () => {
	it.each(["basic.ans", "8bit-color.ans", "24bit-color.ans"])(
		"%s 能被完整解析且不丢字符",
		name => {
			const parser = new Parser();
			for (const line of fixture(name).split("\n")) {
				const spans = parser.appendLine(line);
				// 每行的 span 必须无缝覆盖整行: 相邻 span 首尾相接, 最后一个到行尾。
				let cursor = 0;
				for (const span of spans) {
					expect(span.offset).toBe(cursor);
					cursor += span.length;
				}
				expect(cursor).toBe(line.length);
			}
		}
	);

	it("24bit 样本里确实出现了真彩色", () => {
		const parser = new Parser();
		const colors = new Set<number>();
		for (const line of fixture("24bit-color.ans").split("\n")) {
			for (const span of textSpans(parser.appendLine(line))) {
				if (!(span.foregroundColor & ColorFlags.Named)) colors.add(span.foregroundColor);
				if (!(span.backgroundColor & ColorFlags.Named)) colors.add(span.backgroundColor);
			}
		}
		expect(colors.size).toBeGreaterThan(16);
	});
});

describe("Parser: 下划线颜色 (SGR 58 / 59)", () => {
	it("58;2;r;g;b 设定下划线颜色, 且颜色参数不再被当成淡色或重置", () => {
		const spans = textSpans(new Parser().appendLine(`${ESC}[4;58;2;255;0;0mX`));
		expect(spans[0]?.underlineColor).toBe(0xff0000);
		expect(spans[0]?.attributeFlags).toBe(AttributeFlags.Underline);
	});

	it("58;5;n 设定下划线颜色, 且 5 不再被当成闪烁", () => {
		const spans = textSpans(new Parser().appendLine(`${ESC}[4;58;5;1mX`));
		expect(spans[0]?.underlineColor).toBe(NamedColor.Red);
		expect(spans[0]?.attributeFlags).toBe(AttributeFlags.Underline);
	});

	it("58 后面的参数照常生效, 59 恢复默认, 0 一并重置", () => {
		const spans = textSpans(
			new Parser().appendLine(`${ESC}[58;2;1;2;3;31ma${ESC}[59mb${ESC}[58;5;2mc${ESC}[0md`)
		);
		expect(spans[0]).toMatchObject({
			underlineColor: 0x010203,
			foregroundColor: NamedColor.Red,
		});
		expect(spans[1]?.underlineColor).toBe(DefaultStyle.underlineColor);
		expect(spans[2]?.underlineColor).toBe(NamedColor.Green);
		expect(spans[3]?.underlineColor).toBe(DefaultStyle.underlineColor);
	});

	it("冒号写法 58:2::r:g:b, 58:2:r:g:b 与 58:5:n 都能识别", () => {
		const spans = textSpans(
			createTerminalParser().appendLine(
				`${ESC}[4:3;58:2::1:2:3ma${ESC}[58:2:4:5:6mb${ESC}[58:5:9mc`
			)
		);
		expect(spans.map(span => span.underlineColor)).toEqual([
			0x010203,
			0x040506,
			NamedColor.BrightRed,
		]);
		expect(spans[0]?.attributeFlags).toBe(AttributeFlags.Underline);
	});

	it("越界的分量不改颜色, 但参数仍被跳过", () => {
		const spans = textSpans(new Parser().appendLine(`${ESC}[58;2;999;0;0;1mX`));
		expect(spans[0]?.underlineColor).toBe(DefaultStyle.underlineColor);
		expect(spans[0]?.attributeFlags).toBe(AttributeFlags.Bold);
	});
});

describe("buildTextDecoration", () => {
	const css = (color: number) =>
		color === NamedColor.DefaultForeground
			? undefined
			: `#${color.toString(16).padStart(6, "0")}`;
	const style = (
		attributeFlags: number,
		underlineColor: number = NamedColor.DefaultForeground
	) => ({ ...DefaultStyle, attributeFlags, underlineColor });

	it("没有线型时不设置", () => {
		expect(buildTextDecoration(style(AttributeFlags.Bold), css)).toBeUndefined();
	});

	it("按 线型 → 样式 → 颜色 拼接, 线型关键字连写", () => {
		expect(
			buildTextDecoration(
				style(AttributeFlags.DoubleUnderline | AttributeFlags.CrossedOut, 0xff0000),
				css
			)
		).toBe("underline line-through double #ff0000");
	});

	it("下划线颜色只在有下划线时写入", () => {
		expect(buildTextDecoration(style(AttributeFlags.CrossedOut, 0xff0000), css)).toBe(
			"line-through"
		);
		expect(buildTextDecoration(style(AttributeFlags.Underline), css)).toBe("underline");
	});
});
