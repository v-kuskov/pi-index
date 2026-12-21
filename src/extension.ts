// Copyright (C) 2026 v-kuskov/pi-index contributors
// SPDX-License-Identifier: AGPL-3.0-only

import { readFile } from "node:fs/promises";
import { extname, resolve } from "node:path";
import type { ExtensionAPI, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { indexSource } from "./indexer.ts";
import { normalizeUnrealSource } from "./unreal.ts";

type IndexTool = ToolDefinition<ReturnType<typeof inputSchema>>;

function headerLanguage(source: string): "c" | "cpp" {
	if (normalizeUnrealSource(source) !== undefined) return "cpp";
	const code = source.replace(/\/\*[\s\S]*?\*\/|\/\/(?:\\(?:\r\n|\n|\r)|[^\n])*|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'/g, (text) => text.replace(/[^\n]/g, " "));
	return /(^|\n)\s*(?:template\s*<|namespace\s+[\w:]|class\s+\w|public\s*:|private\s*:|protected\s*:)/.test(code) ? "cpp" : "c";
}

function inputSchema() {
	return Type.Object({ path: Type.String({ description: "Source file to index" }) });
}

export default function registerExtension(pi: ExtensionAPI): void {
	const tool: IndexTool = {
		name: "index",
		label: "Index source file",
		description: "Use this tool BEFORE reading any C, C++, or Rust source file. Returns a compact structural index (types, functions, constants, line ranges) without function bodies. Then use `read` with offset/limit to read specific sections identified by the index.",
		annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
		parameters: inputSchema(),
		async execute(_id, params, _signal, _onUpdate, ctx) {
			try {
				const extension = extname(params.path).toLowerCase();
				if (![".c", ".h", ".cc", ".cpp", ".cxx", ".hh", ".hpp", ".hxx", ".rs"].includes(extension)) {
					return { content: [{ type: "text", text: `Unsupported file type: ${params.path}` }], details: undefined, isError: true };
				}
				const path = resolve(ctx.cwd, params.path.replace(/^@/, ""));
				const source = await readFile(path, "utf8");
				const language = extension === ".rs" ? "rust" : extension === ".c" ? "c" : extension === ".h" ? headerLanguage(source) : "cpp";
				const output = indexSource(source, language);
				return { content: [{ type: "text", text: output }], details: undefined };
			} catch (error) {
				return {
					content: [{ type: "text", text: `Unable to index ${params.path}: ${error instanceof Error ? error.message : String(error)}` }],
					details: undefined,
					isError: true,
				};
			}
		},
	};
	pi.registerTool(tool);
}
