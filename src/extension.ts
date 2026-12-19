// Copyright (C) 2026 v-kuskov/pi-index contributors
// SPDX-License-Identifier: AGPL-3.0-only

import { readFile } from "node:fs/promises";
import { extname, resolve } from "node:path";
import type { ExtensionAPI, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { indexSource } from "./indexer.ts";

type IndexTool = ToolDefinition<ReturnType<typeof inputSchema>>;

function inputSchema() {
	return Type.Object({ path: Type.String({ description: "Source file to index" }) });
}

export default function registerExtension(pi: ExtensionAPI): void {
	const tool: IndexTool = {
		name: "index",
		label: "Index source file",
		description: "Use this tool BEFORE reading any C, C++, or Rust source file.\nReturns a compact structural index (types, functions, constants, line ranges)\nwithout function bodies. Then use `read` with offset/limit to read specific\nsections identified by the index.",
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
				const language = extension === ".rs" ? "rust" : extension === ".c" || extension === ".h" ? "c" : "cpp";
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
