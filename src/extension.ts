import { readFile } from "node:fs/promises";
import { extname, resolve } from "node:path";
import type { ExtensionAPI, ToolDefinition } from "@earendil-works/pi-coding-agent";
import Parser from "tree-sitter";
import C from "tree-sitter-c";
import Cpp from "tree-sitter-cpp";
import { Type } from "typebox";

const MAX_BYTES = 32768;
const MAX_LINES = 1000;
const OMISSION = "... [index truncated] ...";

type Entry = {
	section: "Includes" | "Macros" | "Types" | "Namespaces" | "Functions";
	text: string;
	range: string;
	children?: Entry[];
};

type IndexTool = ToolDefinition<ReturnType<typeof inputSchema>>;

function inputSchema() {
	return Type.Object({ path: Type.String({ description: "Source file to index" }) });
}

function clean(text: string): string {
	return text.replace(/\s+/g, " ").trim();
}

function range(node: Parser.SyntaxNode): string {
	const start = node.startPosition.row + 1;
	let end = node.endPosition.row + 1;
	// End positions are exclusive when a node includes its trailing newline.
	if (node.endPosition.column === 0 && end > start) end--;
	return start === end ? `[${start}]` : `[${start}-${end}]`;
}

function header(node: Parser.SyntaxNode): string {
	const body = node.childForFieldName("body");
	return clean(node.children
		.filter((child) => child.type !== "{" && (!body || child.endIndex <= body.startIndex))
		.map((child) => child.text)
		.join(" "));
}

function isFunctionDeclarator(node: Parser.SyntaxNode | null): boolean {
	if (!node) return false;
	if (node.type === "function_declarator") {
		return node.childForFieldName("declarator")?.type !== "parenthesized_declarator";
	}
	if (node.type !== "pointer_declarator" && node.type !== "attributed_declarator") return false;
	return node.namedChildren.some(isFunctionDeclarator);
}

function aggregate(node: Parser.SyntaxNode): Entry | undefined {
	const kind = node.type === "declaration" || node.type === "type_definition"
		? node.childForFieldName("type")
		: node;
	if (!kind || !["struct_specifier", "union_specifier", "enum_specifier"].includes(kind.type)) {
		return undefined;
	}
	const body = kind.childForFieldName("body");
	if ((node.type === "declaration" || node.type === "type_definition") && !body) return undefined;
	if (node.type === "declaration" && isFunctionDeclarator(node.childForFieldName("declarator"))) {
		return undefined;
	}
	const children = (body?.namedChildren ?? []).map((child) => ({
		section: "Types" as const,
		text: clean(child.text),
		range: range(child),
	}));
	const alias = node.childForFieldName("declarator")?.text;
	return {
		section: "Types",
		text: node.type === "type_definition"
			? clean(`typedef ${header(kind)} ${alias ?? ""};`)
			: header(kind),
		range: range(node),
		children,
	};
}

function renderEntry(entry: Entry, depth = 1): string[] {
	return [
		`${"  ".repeat(depth)}${entry.text} ${entry.range}`,
		...(entry.children ?? []).flatMap((child) => renderEntry(child, depth + 1)),
	];
}

function render(entries: Entry[]): string {
	if (entries.length === 0) return "(empty index)";
	const sections: string[] = [];
	for (const section of ["Includes", "Macros", "Types", "Namespaces", "Functions"] as const) {
		const selected = entries.filter((entry) => entry.section === section);
		if (selected.length === 0) continue;
		const lines = selected.flatMap((entry) => renderEntry(entry));
		sections.push([section, ...lines].join("\n"));
	}
	return `${sections.join("\n\n")}\n`;
}

function truncate(output: string): string {
	let lines = output.split("\n");
	if (lines.length <= MAX_LINES && Buffer.byteLength(output) <= MAX_BYTES) return output;
	lines = lines.slice(0, MAX_LINES - 2);
	while (lines.length > 0 && Buffer.byteLength(`${lines.join("\n")}\n${OMISSION}\n`) > MAX_BYTES) {
		lines.pop();
	}
	return `${lines.join("\n")}\n${OMISSION}\n`;
}

function indexC(source: string): string {
	const parser = new Parser();
	// The grammar's declarations expose its native handle as unknown.
	parser.setLanguage(C as unknown as Parser.Language);
	const tree = parser.parse(source);
	if (tree.rootNode.hasError) throw new Error("C syntax error");
	const entries: Entry[] = [];
	for (const node of tree.rootNode.namedChildren) {
		if (node.type === "preproc_include" || node.type === "preproc_def" || node.type === "preproc_function_def") {
			entries.push({
				section: node.type === "preproc_include" ? "Includes" : "Macros",
				text: clean(node.text),
				range: range(node),
			});
		} else if (node.type === "type_definition") {
			const aggregateEntry = aggregate(node);
			entries.push(aggregateEntry ?? { section: "Types", text: clean(node.text), range: range(node) });
		} else if (node.type === "function_definition") {
			entries.push({ section: "Functions", text: header(node), range: range(node) });
		} else if (node.type === "declaration") {
			const aggregateEntry = aggregate(node);
			if (aggregateEntry) entries.push(aggregateEntry);
			else if (isFunctionDeclarator(node.childForFieldName("declarator"))) {
				entries.push({ section: "Functions", text: clean(node.text), range: range(node) });
			}
		} else {
			const aggregateEntry = aggregate(node);
			if (aggregateEntry) entries.push(aggregateEntry);
		}
	}
	return truncate(render(entries));
}

function indexCpp(source: string): string {
	const parser = new Parser();
	parser.setLanguage(Cpp as unknown as Parser.Language);
	const tree = parser.parse(source);
	if (tree.rootNode.hasError) throw new Error("C++ syntax error");
	const entries: Entry[] = [];
	const declaration = (node: Parser.SyntaxNode): Entry | undefined => {
		if (node.type === "template_declaration") {
			const parameters = node.childForFieldName("parameters");
			const declared = node.namedChildren.find((child) => child !== parameters);
			const entry = declared ? declaration(declared) : undefined;
			return entry && parameters ? { ...entry, text: clean(`template ${parameters.text} ${entry.text}`), range: range(node) } : entry;
		}
		if (node.type === "function_definition") {
			return { section: "Functions", text: header(node), range: range(node) };
		}
		if (node.type === "declaration" && isFunctionDeclarator(node.childForFieldName("declarator"))) {
			return { section: "Functions", text: clean(node.text), range: range(node) };
		}
		if (node.type === "namespace_definition") {
			const body = node.childForFieldName("body");
			return {
				section: "Namespaces",
				text: header(node),
				range: range(node),
				children: (body?.namedChildren ?? []).flatMap((child) => {
					const entry = declaration(child);
					return entry ? [entry] : [];
				}),
			};
		}
		if (node.type === "field_declaration") {
			const type = node.childForFieldName("type");
			if (type?.type === "class_specifier" || type?.type === "struct_specifier") {
				return declaration(type);
			}
			return {
				section: isFunctionDeclarator(node.childForFieldName("declarator")) ? "Functions" : "Types",
				text: clean(node.text),
				range: range(node),
			};
		}
		if (node.type === "enum_specifier") {
			const body = node.childForFieldName("body");
			if (!body) return undefined;
			return {
				section: "Types",
				text: header(node),
				range: range(node),
				children: body.namedChildren.map((child) => ({
					section: "Types" as const,
					text: clean(child.text),
					range: range(child),
				})),
			};
		}
		if (node.type === "alias_declaration") {
			return { section: "Types", text: clean(node.text), range: range(node) };
		}
		if (node.type === "class_specifier" || node.type === "struct_specifier") {
			const body = node.childForFieldName("body");
			if (!body) return undefined;
			return {
				section: "Types",
				text: header(node),
				range: range(node),
				children: body.namedChildren.flatMap((child) => {
					const entry = declaration(child);
					return entry ? [entry] : [];
				}),
			};
		}
		return undefined;
	};
	for (const node of tree.rootNode.namedChildren) {
		if (node.type === "preproc_include") {
			entries.push({ section: "Includes", text: clean(node.text), range: range(node) });
		} else {
			const entry = declaration(node);
			if (entry) entries.push(entry);
		}
	}
	return truncate(render(entries));
}

export default function registerExtension(pi: ExtensionAPI): void {
	const tool: IndexTool = {
		name: "index",
		label: "Index source file",
		description: "Return a compact Tree-sitter structural index for a C or C++ source file.",
		annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
		parameters: inputSchema(),
		async execute(_id, params, _signal, _onUpdate, ctx) {
			try {
				const extension = extname(params.path).toLowerCase();
				if (![".c", ".h", ".cc", ".cpp", ".cxx", ".hh", ".hpp", ".hxx"].includes(extension)) {
					return { content: [{ type: "text", text: `Unsupported file type: ${params.path}` }], details: undefined, isError: true };
				}
				const path = resolve(ctx.cwd, params.path.replace(/^@/, ""));
				const source = await readFile(path, "utf8");
				const cpp = extension !== ".c" && extension !== ".h";
				return { content: [{ type: "text", text: cpp ? indexCpp(source) : indexC(source) }], details: undefined };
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
