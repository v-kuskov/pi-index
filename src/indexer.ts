// Copyright (C) 2026 v-kuskov/pi-index contributors
// SPDX-License-Identifier: AGPL-3.0-only

import Parser from "tree-sitter";
import C from "tree-sitter-c";
import Cpp from "tree-sitter-cpp";
import Rust from "tree-sitter-rust";

const MAX_BYTES = 32768;
const MAX_LINES = 1000;
const OMISSION = "... [index truncated] ...";

type Language = "c" | "cpp" | "rust";

type Entry = {
	section: "Includes" | "Macros" | "Constants" | "Modules" | "Namespaces" | "Types" | "Functions";
	text: string;
	range: string;
	children?: Entry[];
};

type LanguageDefinition = {
	grammar: unknown;
	label: string;
	walk: (nodes: Parser.SyntaxNode[], projection: SourceProjection) => Entry[];
};

function parse(parser: Parser, language: unknown, source: string): Parser.Tree {
	parser.setLanguage(language);
	// The 0.21 native binding sizes its UTF-16 buffer in bytes, not characters.
	return parser.parse(source, undefined, { bufferSize: Math.max(32768, source.length * 2 + 2) });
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

type SourceProjection = {
	text(node: Parser.SyntaxNode): string;
	range(node: Parser.SyntaxNode): string;
};

// The existing Node binding exposes JavaScript string coordinates. A future
// parse-only representation must preserve those coordinates and line breaks.
function createSourceProjection(source: string): SourceProjection {
	return {
		text: (node) => source.slice(node.startIndex, node.endIndex),
		range,
	};
}

function header(node: Parser.SyntaxNode, projection: SourceProjection): string {
	const body = node.childForFieldName("body");
	return clean(node.children
		.filter((child) => child.type !== "{" && (!body || child.endIndex <= body.startIndex))
		.map((child) => projection.text(child))
		.join(" "));
}

function rustHeader(node: Parser.SyntaxNode, projection: SourceProjection): string {
	const body = node.childForFieldName("body");
	const end = body ? body.startIndex - node.startIndex : undefined;
	return clean(projection.text(node).slice(0, end));
}

function isFunctionDeclarator(node: Parser.SyntaxNode | null): boolean {
	if (!node) return false;
	if (node.type === "function_declarator") {
		return node.childForFieldName("declarator")?.type !== "parenthesized_declarator";
	}
	if (node.type !== "pointer_declarator" && node.type !== "attributed_declarator") return false;
	return node.namedChildren.some(isFunctionDeclarator);
}

function aggregate(node: Parser.SyntaxNode, projection: SourceProjection): Entry | undefined {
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
		text: clean(projection.text(child)),
		range: projection.range(child),
	}));
	const declarator = node.childForFieldName("declarator");
	const alias = declarator ? projection.text(declarator) : undefined;
	return {
		section: "Types",
		text: node.type === "type_definition"
			? clean(`typedef ${header(kind, projection)} ${alias ?? ""};`)
			: header(kind, projection),
		range: projection.range(node),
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
	for (const section of ["Includes", "Macros", "Constants", "Modules", "Types", "Namespaces", "Functions"] as const) {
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

function rustMembers(node: Parser.SyntaxNode, projection: SourceProjection): Entry[] {
	const body = node.childForFieldName("body");
	return (body?.namedChildren ?? []).filter((child) => {
		return child.type === "field_declaration" || child.type === "enum_variant";
	}).map((child) => ({
		section: "Types" as const,
		text: clean(projection.text(child)),
		range: projection.range(child),
	}));
}

function rustEntry(node: Parser.SyntaxNode, projection: SourceProjection): Entry | undefined {
	if (node.type === "use_declaration") {
		return { section: "Includes", text: clean(projection.text(node)), range: projection.range(node) };
	}
	if (node.type === "const_item" || node.type === "static_item") {
		return { section: "Constants", text: clean(projection.text(node)), range: projection.range(node) };
	}
	if (node.type === "type_item" || node.type === "associated_type") {
		return { section: "Types", text: clean(projection.text(node)), range: projection.range(node) };
	}
	if (node.type === "struct_item" || node.type === "enum_item") {
		const text = node.childForFieldName("body")?.type === "ordered_field_declaration_list"
			? clean(projection.text(node))
			: rustHeader(node, projection);
		return { section: "Types", text, range: projection.range(node), children: rustMembers(node, projection) };
	}
	if (node.type === "function_item" || node.type === "function_signature_item") {
		return { section: "Functions", text: rustHeader(node, projection), range: projection.range(node) };
	}
	if (node.type === "trait_item" || node.type === "impl_item") {
		return {
			section: "Types",
			text: rustHeader(node, projection),
			range: projection.range(node),
			children: rustEntries(node.childForFieldName("body")?.namedChildren ?? [], projection),
		};
	}
	if (node.type === "mod_item") {
		return {
			section: "Modules",
			text: rustHeader(node, projection),
			range: projection.range(node),
			children: rustEntries(node.childForFieldName("body")?.namedChildren ?? [], projection),
		};
	}
	return undefined;
}

function rustEntries(nodes: Parser.SyntaxNode[], projection: SourceProjection): Entry[] {
	return nodes.map((node) => rustEntry(node, projection)).filter((entry): entry is Entry => entry !== undefined);
}

function cEntries(nodes: Parser.SyntaxNode[], projection: SourceProjection): Entry[] {
	const entries: Entry[] = [];
	for (const node of nodes) {
		if (["preproc_ifdef", "preproc_if", "preproc_elif", "preproc_else"].includes(node.type)) {
			entries.push(...cEntries(node.namedChildren, projection));
		} else if (node.type === "preproc_include" || node.type === "preproc_def" || node.type === "preproc_function_def") {
			entries.push({
				section: node.type === "preproc_include" ? "Includes" : "Macros",
				text: clean(projection.text(node)),
				range: projection.range(node),
			});
		} else if (node.type === "type_definition") {
			const aggregateEntry = aggregate(node, projection);
			entries.push(aggregateEntry ?? { section: "Types", text: clean(projection.text(node)), range: projection.range(node) });
		} else if (node.type === "function_definition") {
			entries.push({ section: "Functions", text: header(node, projection), range: projection.range(node) });
		} else if (node.type === "declaration") {
			const aggregateEntry = aggregate(node, projection);
			if (aggregateEntry) entries.push(aggregateEntry);
			else if (isFunctionDeclarator(node.childForFieldName("declarator"))) {
				entries.push({ section: "Functions", text: clean(projection.text(node)), range: projection.range(node) });
			}
		} else {
			const aggregateEntry = aggregate(node, projection);
			if (aggregateEntry) entries.push(aggregateEntry);
		}
	}
	return entries;
}

function cppDeclaration(node: Parser.SyntaxNode, projection: SourceProjection): Entry | undefined {
	if (node.type === "template_declaration") {
		const parameters = node.childForFieldName("parameters");
		const declared = node.namedChildren.find((child) => child !== parameters);
		const entry = declared ? cppDeclaration(declared, projection) : undefined;
		return entry && parameters
			? { ...entry, text: clean(`template ${projection.text(parameters)} ${entry.text}`), range: projection.range(node) }
			: entry;
	}
	if (node.type === "function_definition") {
		return { section: "Functions", text: header(node, projection), range: projection.range(node) };
	}
	if (node.type === "declaration" && isFunctionDeclarator(node.childForFieldName("declarator"))) {
		return { section: "Functions", text: clean(projection.text(node)), range: projection.range(node) };
	}
	if (node.type === "namespace_definition") {
		const body = node.childForFieldName("body");
		return {
			section: "Namespaces",
			text: header(node, projection),
			range: projection.range(node),
			children: (body?.namedChildren ?? []).flatMap((child) => {
				const entry = cppDeclaration(child, projection);
				return entry ? [entry] : [];
			}),
		};
	}
	if (node.type === "field_declaration") {
		const type = node.childForFieldName("type");
		if (type?.type === "class_specifier" || type?.type === "struct_specifier") {
			return cppDeclaration(type, projection);
		}
		return {
			section: isFunctionDeclarator(node.childForFieldName("declarator")) ? "Functions" : "Types",
			text: clean(projection.text(node)),
			range: projection.range(node),
		};
	}
	if (node.type === "enum_specifier") {
		const body = node.childForFieldName("body");
		if (!body) return undefined;
		return {
			section: "Types",
			text: header(node, projection),
			range: projection.range(node),
			children: body.namedChildren.map((child) => ({
				section: "Types" as const,
				text: clean(projection.text(child)),
				range: projection.range(child),
			})),
		};
	}
	if (node.type === "alias_declaration") {
		return { section: "Types", text: clean(projection.text(node)), range: projection.range(node) };
	}
	if (node.type === "class_specifier" || node.type === "struct_specifier") {
		const body = node.childForFieldName("body");
		if (!body) return undefined;
		return {
			section: "Types",
			text: header(node, projection),
			range: projection.range(node),
			children: body.namedChildren.flatMap((child) => {
				const entry = cppDeclaration(child, projection);
				return entry ? [entry] : [];
			}),
		};
	}
	return undefined;
}

function cppEntries(nodes: Parser.SyntaxNode[], projection: SourceProjection): Entry[] {
	return nodes.flatMap((node) => {
		if (["preproc_ifdef", "preproc_if", "preproc_elif", "preproc_else"].includes(node.type)) {
			return cppEntries(node.namedChildren, projection);
		}
		if (node.type === "preproc_include") {
			return [{ section: "Includes" as const, text: clean(projection.text(node)), range: projection.range(node) }];
		}
		const entry = cppDeclaration(node, projection);
		return entry ? [entry] : [];
	});
}

const languages: Record<Language, LanguageDefinition> = {
	c: { grammar: C, label: "C", walk: cEntries },
	cpp: { grammar: Cpp, label: "C++", walk: cppEntries },
	rust: { grammar: Rust, label: "Rust", walk: rustEntries },
};

function syntaxWarnings(node: Parser.SyntaxNode, label: string, projection: SourceProjection): string[] {
	if (!node.hasError) return [];
	const warnings: string[] = [];
	function visit(current: Parser.SyntaxNode): void {
		if (current.type === "ERROR" || current.isMissing) {
			warnings.push(`  ${label} syntax recovery ${projection.range(current)}`);
		}
		for (const child of current.children) visit(child);
	}
	visit(node);
	return warnings;
}

export function indexSource(source: string, language: Language): string {
	const definition = languages[language];
	const parser = new Parser();
	const tree = parse(parser, definition.grammar, source);
	const projection = createSourceProjection(source);
	const output = render(definition.walk(tree.rootNode.namedChildren, projection));
	const warnings = syntaxWarnings(tree.rootNode, definition.label, projection);
	if (warnings.length === 0) return truncate(output);
	const header = `Tree-sitter warnings (index may be incomplete; not compiler diagnostics):\n${warnings.join("\n")}\n\n`;
	return truncate(`${header}${output}`);
}
