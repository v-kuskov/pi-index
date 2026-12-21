// Copyright (C) 2026 v-kuskov/pi-index contributors
// SPDX-License-Identifier: AGPL-3.0-only

import Parser from "tree-sitter";
import C from "tree-sitter-c";
import Cpp from "tree-sitter-cpp";
import Rust from "tree-sitter-rust";
import { normalizeEmptyBraceDefaultArguments, normalizeUnrealSource } from "./unreal.ts";
import type { UnrealDeclaration, UnrealMacro } from "./unreal.ts";

const MAX_BYTES = 32768;
const MAX_LINES = 1000;
const MAX_WARNINGS = 100;
const WARNING_BYTE_BUDGET = 8192;
const MIN_INDEX_BYTES = 1024;
const WARNING_SUMMARY = "  ... more recovery warnings omitted ...";
const OMISSION = "... [index truncated] ...";

type Language = "c" | "cpp" | "rust";

type Entry = {
	section: "Includes" | "Macros" | "Constants" | "Modules" | "Namespaces" | "Types" | "Functions";
	text: string;
	range: string;
	children?: Entry[];
};

type UnrealContext = {
	macros: UnrealMacro[];
	declarations: UnrealDeclaration[];
	omitted: Set<Parser.SyntaxNode>;
	conditionals: Parser.SyntaxNode[];
};

type LanguageDefinition = {
	grammar: unknown;
	label: string;
	walk: (nodes: Parser.SyntaxNode[], projection: SourceProjection, unreal?: UnrealContext) => Entry[];
};

function parse(parser: Parser, language: unknown, source: string): Parser.Tree {
	parser.setLanguage(language);
	// The 0.21 native binding sizes its UTF-16 buffer in bytes, not characters.
	return parser.parse(source, undefined, { bufferSize: Math.max(32768, source.length * 2 + 2) });
}

function nodeContainsRange(node: Parser.SyntaxNode, start: number, end: number): boolean {
	return node.startIndex <= start && node.endIndex >= end;
}

function uncertainMacroAt(macros: UnrealMacro[], node: Parser.SyntaxNode): UnrealMacro | undefined {
	return macros.find((macro) => !macro.verifiedAnnotation && nodeContainsRange(node, macro.start, macro.end));
}

const CPP_DECLARATION_NODES = new Set([
	"template_declaration",
	"function_definition",
	"declaration",
	"namespace_definition",
	"field_declaration",
	"enum_specifier",
	"alias_declaration",
	"class_specifier",
	"struct_specifier",
	"ERROR",
]);
const CPP_CONTAINER_NODES = new Set([
	"template_declaration",
	"namespace_definition",
	"enum_specifier",
	"class_specifier",
	"struct_specifier",
]);
const CPP_CONDITIONAL_NODES = new Set(["preproc_ifdef", "preproc_if", "preproc_elif", "preproc_else"]);

function hasErrorDeclarationDescendant(node: Parser.SyntaxNode): boolean {
	return node.namedChildren.some((child) => {
		return (CPP_DECLARATION_NODES.has(child.type) && child.hasError) || hasErrorDeclarationDescendant(child);
	});
}

function isConstructorDeclaration(node: Parser.SyntaxNode): boolean {
	if (!["declaration", "field_declaration", "function_definition"].includes(node.type) || node.hasError) return false;
	if (node.childForFieldName("type")) return false;
	const declarator = node.childForFieldName("declarator");
	if (declarator?.type !== "function_declarator") return false;
	const name = declarator.childForFieldName("declarator");
	const container = node.parent?.parent;
	if (!name || !container || !["class_specifier", "struct_specifier"].includes(container.type)) return false;
	const className = container.childForFieldName("name")?.text;
	return className !== undefined && (name.text === className || name.text === `~${className}`);
}

function omitUnrealDeclaration(node: Parser.SyntaxNode, unreal: UnrealContext | undefined): boolean {
	if (!unreal) return false;
	// Tree-sitter represents constructors as type-less function declarators.
	// Do not mistake their uppercase class name for an unknown macro.
	if (isConstructorDeclaration(node)) return false;
	if (node.type === "expression_statement") {
		if (!uncertainMacroAt(unreal.macros, node)) return false;
		unreal.omitted.add(node);
		return true;
	}
	if (!CPP_DECLARATION_NODES.has(node.type)) return false;
	// Containers inherit errors from their members. Walk through them so one
	// damaged declaration does not hide trustworthy siblings or nested types.
	if (CPP_CONTAINER_NODES.has(node.type)) {
		const body = node.childForFieldName("body");
		const bodyStart = body?.startIndex ?? node.namedChildren.find((child) => {
			return ["field_declaration_list", "declaration_list", "enumerator_list"].includes(child.type);
		})?.startIndex;
		const headerEnd = bodyStart ?? node.endIndex;
		if (node.type !== "template_declaration" && bodyStart !== undefined) {
			const headerHasError = node.children.some((child) => child.endIndex <= headerEnd && child.hasError);
			const headerHasUncertainMacro = unreal.macros.some((macro) => {
				return !macro.verifiedAnnotation && macro.start >= node.startIndex && macro.end <= headerEnd;
			});
			if (headerHasError || headerHasUncertainMacro) {
				unreal.omitted.add(node);
				return true;
			}
		}
		if (!node.hasError || hasErrorDeclarationDescendant(node)) return false;
	} else if (!node.hasError && !uncertainMacroAt(unreal.macros, node)) {
		return false;
	}
	unreal.omitted.add(node);
	return true;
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
	enumeratorText?(node: Parser.SyntaxNode): string;
	enumeratorRange?(node: Parser.SyntaxNode): string;
	declarationText?(node: Parser.SyntaxNode): string | undefined;
	exportedHeader?(node: Parser.SyntaxNode): string | undefined;
};

// The existing Node binding exposes JavaScript string coordinates. A future
// parse-only representation must preserve those coordinates and line breaks.
function createSourceProjection(
	source: string,
	exportRanges: { start: number; end: number }[] = [],
	verifiedAnnotations: UnrealMacro[] = [],
): SourceProjection {
	const precedingExportStart = (node: Parser.SyntaxNode): number | undefined => {
		let start = node.startIndex;
		let found = false;
		for (const range of exportRanges) {
			if (range.end > start) continue;
			const between = source.slice(range.end, start);
			if (!/[\r\n]/.test(between) && /^[\t ]*$/.test(between)) {
				start = range.start;
				found = true;
			}
		}
		return found ? start : undefined;
	};
	const headerExportStart = (node: Parser.SyntaxNode): number | undefined => {
		const body = node.childForFieldName("body");
		const limit = body?.startIndex ?? node.endIndex;
		let start = node.startIndex;
		let found = false;
		for (const range of exportRanges) {
			if (range.start >= node.startIndex && range.end <= limit) {
				start = Math.min(start, range.start);
				found = true;
			} else if (range.end <= start) {
				const between = source.slice(range.end, start);
				if (!/[\r\n]/.test(between) && /^[\t ]*$/.test(between)) {
					start = range.start;
					found = true;
				}
			}
		}
		return found ? start : undefined;
	};
	const enumeratorEnd = (node: Parser.SyntaxNode): number => {
		let end = node.endIndex;
		for (const macro of verifiedAnnotations) {
			if (macro.name !== "UMETA" || !macro.verifiedAnnotation || macro.start < end) continue;
			const between = source.slice(end, macro.start);
			if (!/^[\t \r\n]*$/.test(between)) break;
			end = macro.end;
		}
		return end;
	};
	const enumeratorRange = (node: Parser.SyntaxNode): string => {
		const end = enumeratorEnd(node);
		if (end === node.endIndex) return range(node);
		const start = node.startPosition.row + 1;
		const endRow = source.slice(0, end).split("\n").length;
		const lineEnd = source.lastIndexOf("\n", end - 1) + 1;
		const column = end - lineEnd;
		const adjustedEnd = column === 0 && endRow > start ? endRow - 1 : endRow;
		return start === adjustedEnd ? `[${start}]` : `[${start}-${adjustedEnd}]`;
	};
	return {
		text: (node) => source.slice(node.startIndex, node.endIndex),
		range,
		enumeratorText: verifiedAnnotations.length === 0 ? undefined : (node) => {
			return source.slice(node.startIndex, enumeratorEnd(node));
		},
		enumeratorRange: verifiedAnnotations.length === 0 ? undefined : enumeratorRange,
		declarationText: exportRanges.length === 0 ? undefined : (node) => {
			const start = precedingExportStart(node);
			return start === undefined ? undefined : source.slice(start, node.endIndex);
		},
		exportedHeader: exportRanges.length === 0 ? undefined : (node) => {
			const start = headerExportStart(node);
			if (start === undefined) return undefined;
			const body = node.childForFieldName("body");
			return clean(source.slice(start, body?.startIndex ?? node.endIndex));
		},
	};
}

function header(node: Parser.SyntaxNode, projection: SourceProjection): string {
	const exported = projection.exportedHeader?.(node);
	if (exported !== undefined) return exported;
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

function cppDeclarations(
	nodes: Parser.SyntaxNode[],
	projection: SourceProjection,
	unreal: UnrealContext | undefined,
	topLevel: boolean,
): Entry[] {
	const entries: Entry[] = [];
	let previous: Parser.SyntaxNode | undefined;
	let previousOmitted: boolean = false;
	for (const node of nodes) {
		if (CPP_CONDITIONAL_NODES.has(node.type) && (topLevel || unreal)) {
			if (node.type === "preproc_if" || node.type === "preproc_ifdef") unreal?.conditionals.push(node);
			entries.push(...cppDeclarations(node.namedChildren, projection, unreal, topLevel));
			previous = undefined;
			previousOmitted = false;
			continue;
		}
		if (topLevel && node.type === "preproc_include") {
			entries.push({ section: "Includes", text: clean(projection.text(node)), range: projection.range(node) });
			previous = undefined;
			previousOmitted = false;
			continue;
		}
		// Recovery can split one uncertain declaration into several clean-looking
		// siblings. Only suppress a continuation with a structural attachment;
		// an unrelated declaration on the next line remains trustworthy.
		const continuation: boolean = previous !== undefined && previousOmitted && CPP_DECLARATION_NODES.has(node.type) &&
			(previous.type !== "expression_statement" &&
				(previous.endPosition.row === node.startPosition.row || previous.type === "template_declaration" ||
					(CPP_CONDITIONAL_NODES.has(previous.parent?.type ?? "") &&
						node.startPosition.row === previous.endPosition.row + 1)) ||
				(previous.type === "expression_statement" && !projection.text(previous).trimEnd().endsWith(";") &&
					(previous.endPosition.row === node.startPosition.row ||
						(node.startPosition.row === previous.endPosition.row + 1 &&
							["class_specifier", "struct_specifier", "enum_specifier"].includes(node.type)))));
		const omittedBefore = unreal?.omitted.size ?? 0;
		const entry: Entry | undefined = continuation ? undefined : cppDeclaration(node, projection, unreal);
		if (continuation) unreal?.omitted.add(node);
		if (entry) entries.push(entry);
		previous = node;
		previousOmitted = !continuation && entry === undefined && (unreal?.omitted.size ?? 0) > omittedBefore;
	}
	return entries;
}

function cppMembers(nodes: Parser.SyntaxNode[], projection: SourceProjection, unreal?: UnrealContext): Entry[] {
	return cppDeclarations(nodes, projection, unreal, false);
}

function cppDeclaration(node: Parser.SyntaxNode, projection: SourceProjection, unreal?: UnrealContext): Entry | undefined {
	// An aggregate declaration can carry the error from one of its members.
	// Delegate to the type so recovery is applied to that member, not the
	// trustworthy aggregate and its siblings.
	if (unreal && node.hasError && (node.type === "declaration" || node.type === "field_declaration")) {
		const type = node.childForFieldName("type");
		if (type && ["class_specifier", "struct_specifier", "enum_specifier"].includes(type.type)) {
			return cppDeclaration(type, projection, unreal);
		}
	}
	if (omitUnrealDeclaration(node, unreal)) return undefined;
	const declaration = unreal?.declarations.find((candidate) => candidate.start === node.startIndex);
	if (declaration && (node.type === "declaration" || node.type === "field_declaration")) {
		return { section: "Macros", text: clean(declaration.text), range: projection.range(node) };
	}
	if (node.type === "template_declaration") {
		const parameters = node.childForFieldName("parameters");
		const declared = node.namedChildren.find((child) => child !== parameters);
		const entry = declared ? cppDeclaration(declared, projection, unreal) : undefined;
		return entry && parameters
			? { ...entry, text: clean(`template ${projection.text(parameters)} ${entry.text}`), range: projection.range(node) }
			: entry;
	}
	if (node.type === "function_definition") {
		if (unreal && !isFunctionDeclarator(node.childForFieldName("declarator"))) {
			unreal.omitted.add(node);
			return undefined;
		}
		return { section: "Functions", text: header(node, projection), range: projection.range(node) };
	}
	if (node.type === "declaration" && isFunctionDeclarator(node.childForFieldName("declarator"))) {
		return {
			section: "Functions",
			text: clean(projection.declarationText?.(node) ?? projection.text(node)),
			range: projection.range(node),
		};
	}
	if (node.type === "namespace_definition") {
		const body = node.childForFieldName("body");
		return {
			section: "Namespaces",
			text: header(node, projection),
			range: projection.range(node),
			children: cppMembers(body?.namedChildren ?? [], projection, unreal),
		};
	}
	if (node.type === "field_declaration") {
		const type = node.childForFieldName("type");
		if (type?.type === "class_specifier" || type?.type === "struct_specifier") {
			return cppDeclaration(type, projection, unreal);
		}
		return {
			section: isFunctionDeclarator(node.childForFieldName("declarator")) ? "Functions" : "Types",
			text: clean(projection.declarationText?.(node) ?? projection.text(node)),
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
				text: clean(child.type === "enumerator" ? projection.enumeratorText?.(child) ?? projection.text(child) : projection.text(child)),
				range: child.type === "enumerator" ? projection.enumeratorRange?.(child) ?? projection.range(child) : projection.range(child),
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
			children: cppMembers(body.namedChildren, projection, unreal),
		};
	}
	return undefined;
}

function cppEntries(nodes: Parser.SyntaxNode[], projection: SourceProjection, unreal?: UnrealContext): Entry[] {
	return cppDeclarations(nodes, projection, unreal, true);
}

const languages: Record<Language, LanguageDefinition> = {
	c: { grammar: C, label: "C", walk: cEntries },
	cpp: { grammar: Cpp, label: "C++", walk: cppEntries },
	rust: { grammar: Rust, label: "Rust", walk: rustEntries },
};

function syntaxWarnings(
	node: Parser.SyntaxNode,
	label: string,
	projection: SourceProjection,
	unreal?: UnrealContext,
): string[] {
	const warnings: string[] = [];
	function visit(current: Parser.SyntaxNode): void {
		if (unreal?.omitted.has(current)) {
			if (current.hasError) warnings.push(`  ${label} syntax recovery ${projection.range(current)}`);
			warnings.push(`  ${label} omitted uncertain construct ${projection.range(current)}`);
			return;
		}
		if (current.type === "ERROR" || current.isMissing) {
			warnings.push(`  ${label} syntax recovery ${projection.range(current)}`);
		}
		for (const child of current.children) visit(child);
	}
	visit(node);
	return warnings;
}

function truncateLines(output: string, maxLines: number, maxBytes: number, marker: string): string {
	let lines = output.split("\n");
	if (lines.length <= maxLines && Buffer.byteLength(output) <= maxBytes) return output;
	lines = lines.slice(0, Math.max(0, maxLines - 2));
	while (lines.length > 0 && Buffer.byteLength(`${lines.join("\n")}\n${marker}\n`) > maxBytes) lines.pop();
	return `${lines.join("\n")}\n${marker}\n`;
}

function truncate(output: string): string {
	return truncateLines(output, MAX_LINES, MAX_BYTES, OMISSION);
}

function fitWarnings(lines: string[], maxLines: number, maxBytes: number): string {
	const complete = `${lines.join("\n")}\n`;
	if (lines.length < maxLines && Buffer.byteLength(complete) <= maxBytes) return complete;
	// Keep both ends of the source visible; the count accounts for every hidden
	// warning instead of deduplicating damaged declarations.
	let first = Math.min(lines.length, Math.ceil((maxLines - 1) / 2));
	let last = Math.min(lines.length - first, Math.floor((maxLines - 1) / 2));
	while (first + last > 0) {
		const kept = [...lines.slice(0, first), ...lines.slice(lines.length - last)];
		const hidden = lines.length - kept.length;
		const candidate = [...kept, `  ... ${hidden} more recovery warnings omitted ...`].join("\n") + "\n";
		if (Buffer.byteLength(candidate) <= maxBytes) return candidate;
		if (first >= last && first > 0) first--;
		else if (last > 0) last--;
	}
	return Buffer.byteLength(WARNING_SUMMARY) + 1 <= maxBytes ? `${WARNING_SUMMARY}\n` : "";
}

function renderWithWarnings(output: string, warnings: string[]): string {
	if (warnings.length === 0) return truncate(output);
	const header = "Tree-sitter warnings (index may be incomplete; not compiler diagnostics):\n";
	const warningBytes = Math.min(
		WARNING_BYTE_BUDGET,
		Math.max(Buffer.byteLength(WARNING_SUMMARY) + 1, MAX_BYTES - MIN_INDEX_BYTES - Buffer.byteLength(header) - 2),
	);
	const bounded = fitWarnings(warnings, MAX_WARNINGS + 1, warningBytes);
	const prefix = `${header}${bounded}\n`;
	const indexBytes = Math.max(MIN_INDEX_BYTES, MAX_BYTES - Buffer.byteLength(prefix));
	const indexLines = Math.max(2, MAX_LINES - prefix.split("\n").length + 1);
	const index = truncateLines(output, indexLines, indexBytes, OMISSION);
	return truncate(`${prefix}${index}`);
}

export function indexSource(source: string, language: Language): string {
	// Header language detection stays in tool registration. Unreal detection is
	// owned here so a strongly marked header selects C++ compatibility without
	// requiring registration to scan and normalize the same source a second time.
	let normalized = language === "rust" ? undefined : normalizeUnrealSource(source);
	language = normalized ? "cpp" : language;
	const definition = languages[language];
	const parser = new Parser();
	if (normalized) {
		const recovered = parse(parser, definition.grammar, normalized.text);
		const text = normalizeEmptyBraceDefaultArguments(normalized.text, recovered.rootNode);
		if (text !== normalized.text) normalized = { ...normalized, text };
	}
	const tree = parse(parser, definition.grammar, normalized?.text ?? source);
	const projection = createSourceProjection(source, normalized?.exportRanges, normalized?.macros);
	const unreal: UnrealContext | undefined = normalized
		? {
			macros: normalized.macros,
			declarations: normalized.declarations,
			omitted: new Set(),
			conditionals: [],
		}
		: undefined;
	const output = render(definition.walk(tree.rootNode.namedChildren, projection, unreal));
	const warnings = syntaxWarnings(tree.rootNode, definition.label, projection, unreal);
	if (unreal) {
		for (const node of unreal.conditionals) {
			warnings.push(`  C++ conditional branches not evaluated ${projection.range(node)}`);
		}
	}
	return renderWithWarnings(output, warnings);
}
