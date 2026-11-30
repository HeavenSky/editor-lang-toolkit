import { join } from "node:path";

import { expect, it, vi } from "vitest";
import type * as vscode from "vscode";

import { registerPythonDebug } from "../src/features/pythonDebug";

const host = vi.hoisted(() => ({
	registerDebugConfigurationProvider: vi.fn(),
	registerDebugAdapterDescriptorFactory: vi.fn(),
}));
vi.mock("vscode", () => ({ debug: host }));

it("变量展开后推导 cwd, 且保留显式 cwd", () => {
	registerPythonDebug({ subscriptions: [] } as unknown as vscode.ExtensionContext);
	const provider = host.registerDebugConfigurationProvider.mock
		.calls[0]![1] as vscode.DebugConfigurationProvider;
	const token = {} as vscode.CancellationToken;
	const config = { type: "uvpy", request: "launch", name: "Python", program: "${file}" };
	expect(provider.resolveDebugConfiguration?.(undefined, config, token)).not.toHaveProperty(
		"cwd"
	);
	const root = join(process.cwd(), "example");
	const program = join(root, "app.py");
	expect(
		provider.resolveDebugConfigurationWithSubstitutedVariables?.(
			undefined,
			{ ...config, program },
			token
		)
	).toHaveProperty("cwd", root);
	expect(
		provider.resolveDebugConfigurationWithSubstitutedVariables?.(
			undefined,
			{ ...config, program, cwd: "explicit" },
			token
		)
	).toHaveProperty("cwd", "explicit");
	expect(
		provider.resolveDebugConfigurationWithSubstitutedVariables?.(
			{ uri: { fsPath: "workspace" } } as vscode.WorkspaceFolder,
			{ ...config, program },
			token
		)
	).toHaveProperty("cwd", "workspace");
});
