import { afterEach, expect, it, vi } from "vitest";
import type * as vscode from "vscode";

import { activateExtension } from "../src/features/activation";
import { stopServers } from "../src/features/servers";

const host = vi.hoisted(() => ({
	registerCommand: vi.fn(),
	showInformationMessage: vi.fn(),
	showWarningMessage: vi.fn(),
	getSetting: vi.fn(),
	start: vi.fn(),
}));

vi.mock("vscode", () => ({
	commands: { registerCommand: host.registerCommand },
	window: {
		showInformationMessage: host.showInformationMessage,
		showWarningMessage: host.showWarningMessage,
	},
	workspace: {
		textDocuments: [],
		getConfiguration: () => ({ get: host.getSetting }),
		fs: { createDirectory: async () => {} },
		onDidOpenTextDocument: () => ({ dispose() {} }),
		onDidChangeConfiguration: () => ({ dispose() {} }),
		createFileSystemWatcher: () => ({ dispose() {} }),
	},
	l10n: { t: (text: string, value?: string) => text.replace("{0}", value ?? "") },
}));
vi.mock("vscode-languageclient/node", () => ({
	LanguageClient: class {
		constructor(private readonly id: string) {}
		start() {
			return host.start(this.id);
		}
		async stop() {}
		onDidChangeState() {}
	},
	TransportKind: { ipc: 1 },
}));
vi.mock("../src/features/ansi", () => ({ registerAnsi() {} }));
vi.mock("../src/features/pythonDebug", () => ({ registerPythonDebug() {} }));
vi.mock("../src/features/tomlGrammar", () => ({
	updateTomlGrammar: async () => ({ kind: "disabled" }),
	restoreTomlGrammar: vi.fn(),
}));
vi.mock("../src/shared/output", () => ({ getOutput: () => ({ debug() {}, error() {} }) }));

afterEach(async () => {
	await stopServers();
	vi.resetAllMocks();
});

it.each([
	{ enabled: true, fail: [], info: "Language servers restarted." },
	{
		enabled: true,
		fail: ["toml"],
		warning:
			"Some language servers restarted, but TOML failed. See the extension output for details.",
	},
	{
		enabled: true,
		fail: ["yaml", "toml"],
		warning:
			"Language server restart failed for YAML, TOML. See the extension output for details.",
	},
	{ enabled: false, fail: [], info: "No language servers are enabled." },
])("手动重启按启动结果通知 (%j)", async ({ enabled, fail, info, warning }) => {
	host.getSetting.mockReturnValue(enabled);
	host.start.mockImplementation(async (id: string) => {
		if (fail.some(name => id.endsWith(name))) throw new Error("start failed");
	});
	await activateExtension({
		subscriptions: [],
		asAbsolutePath: (path: string) => path,
		globalStorageUri: { fsPath: "cache" },
	} as unknown as vscode.ExtensionContext);
	const restart = host.registerCommand.mock.calls.find(
		([name]) => name === "langToolkit.restartServers"
	)![1];
	await restart();
	expect(host.showInformationMessage.mock.calls).toEqual(info ? [[info]] : []);
	expect(host.showWarningMessage.mock.calls).toEqual(warning ? [[warning]] : []);
});
