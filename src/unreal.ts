// Copyright (C) 2026 v-kuskov/pi-index contributors
// SPDX-License-Identifier: AGPL-3.0-only

import type Parser from "tree-sitter";

const ANNOTATION_MACROS = new Set([
	"UCLASS",
	"USTRUCT",
	"UENUM",
	"UINTERFACE",
	"UFUNCTION",
	"UPROPERTY",
	"UMETA",
	"GENERATED_BODY",
	"GENERATED_UCLASS_BODY",
	"GENERATED_USTRUCT_BODY",
	"GENERATED_UINTERFACE_BODY",
	"GENERATED_IINTERFACE_BODY",
]);
const REFLECTED_TYPE_MACROS = new Set(["UCLASS", "USTRUCT", "UENUM", "UINTERFACE"]);
const GENERATED_BODY_MACROS = new Set([
	"GENERATED_BODY",
	"GENERATED_UCLASS_BODY",
	"GENERATED_USTRUCT_BODY",
	"GENERATED_UINTERFACE_BODY",
	"GENERATED_IINTERFACE_BODY",
]);
const MEMBER_ANNOTATION_MACROS = new Set(["UFUNCTION", "UPROPERTY"]);
const DECLARATION_MACROS = new Map<string, number>([
	["DECLARE_DELEGATE", 1],
	["DECLARE_DELEGATE_OneParam", 2],
	["DECLARE_DELEGATE_TwoParams", 3],
	["DECLARE_DELEGATE_RetVal", 2],
	["DECLARE_DELEGATE_RetVal_OneParam", 3],
	["DECLARE_MULTICAST_DELEGATE", 1],
	["DECLARE_MULTICAST_DELEGATE_OneParam", 2],
	["DECLARE_DYNAMIC_DELEGATE", 1],
	["DECLARE_DYNAMIC_DELEGATE_OneParam", 3],
	["DECLARE_DYNAMIC_MULTICAST_DELEGATE", 1],
	["DECLARE_DYNAMIC_MULTICAST_DELEGATE_OneParam", 3],
	["DECLARE_EVENT", 2],
	["DECLARE_EVENT_OneParam", 3],
	["DECLARE_LOG_CATEGORY_EXTERN", 3],
	["DECLARE_LOG_CATEGORY_CLASS", 3],
]);

export type UnrealMacro = {
	name: string;
	start: number;
	end: number;
	verifiedAnnotation: boolean;
	declarationPosition: boolean;
};

export type UnrealDeclaration = {
	start: number;
	end: number;
	text: string;
};

export type UnrealNormalization = {
	text: string;
	macros: UnrealMacro[];
	exportRanges: { start: number; end: number }[];
	declarations: UnrealDeclaration[];
};

type Token = {
	text: string;
	start: number;
	end: number;
	kind: "code" | "literal" | "annotation" | "macro";
};

type Candidate = {
	name: string;
	start: number;
	end: number;
	token: Token;
	arguments: string[];
};

type MacroCandidate = {
	name: string;
	start: number;
	end: number;
	token: Token;
	balanced: boolean;
	bareDeclaration: boolean;
	arguments: string[];
};

type BracePair = {
	open: Token;
	close: Token | undefined;
	classBody: boolean;
	namespaceBody: boolean;
	enumBody: boolean;
};

type Scan = {
	tokens: Token[];
	candidates: Candidate[];
	macros: MacroCandidate[];
	generatedHeader: boolean;
};

function isIdentifierStart(char: string | undefined): boolean {
	return char !== undefined && /[A-Za-z_]/.test(char);
}

function isIdentifierPart(char: string | undefined, index: number): boolean {
	if (char === "\uFEFF" && index === 0) return false;
	return char !== undefined && (/[A-Za-z0-9_]/.test(char) || char.charCodeAt(0) > 127);
}

function isMacroName(name: string): boolean {
	return name.length > 1 && /^[A-Z][A-Z0-9_]*$/.test(name);
}

function skipLineComment(source: string, start: number): number {
	let index = start + 2;
	while (index < source.length) {
		const end = source.indexOf("\n", index);
		if (end === -1) return source.length;
		// C and C++ splice a backslash-newline before removing comments.
		// Include both LF and CRLF in the skipped span without moving any
		// source coordinates in the retained text.
		let previous = end - 1;
		if (source[previous] === "\r") previous--;
		if (source[previous] !== "\\") return end;
		index = end + 1;
	}
	return source.length;
}

function skipBlockComment(source: string, start: number): number {
	const end = source.indexOf("*/", start + 2);
	return end === -1 ? source.length : end + 2;
}

function skipQuoted(source: string, start: number, quote: string): number {
	let index = start + 1;
	while (index < source.length) {
		if (source[index] === "\\") {
			index += 2;
		} else if (source[index] === quote) {
			return index + 1;
		} else {
			index++;
		}
	}
	return index;
}

// Return undefined when the text at start is not a raw-string introducer.
// An unterminated but otherwise valid raw string consumes the remaining input.
function rawStringEnd(source: string, start: number): number | undefined {
	if (start > 0 && isIdentifierPart(source[start - 1], start - 1)) return undefined;
	const match = /^(?:u8|u|U|L)?R"/.exec(source.slice(start));
	if (!match) return undefined;
	const delimiterStart = start + match[0].length;
	const openingEnd = source.indexOf("(", delimiterStart);
	const lineEnd = source.indexOf("\n", delimiterStart);
	if (openingEnd === -1 || (lineEnd !== -1 && openingEnd > lineEnd)) return undefined;
	const delimiter = source.slice(delimiterStart, openingEnd);
	if (delimiter.length > 16 || /[\s\\)]/.test(delimiter)) return undefined;
	const closing = `)${delimiter}"`;
	const end = source.indexOf(closing, openingEnd + 1);
	return end === -1 ? source.length : end + closing.length;
}

function skippedLexicalEnd(source: string, start: number): number | undefined {
	const char = source[start];
	const next = source[start + 1];
	if (char === "/" && next === "/") return skipLineComment(source, start);
	if (char === "/" && next === "*") return skipBlockComment(source, start);
	if (char === '"' || char === "'") return skipQuoted(source, start, char);
	return rawStringEnd(source, start);
}

function skipSpaceAndComments(source: string, start: number): number {
	let index = start;
	while (index < source.length) {
		if (/\s/.test(source[index])) {
			index++;
			continue;
		}
		if (source[index] === "/" && source[index + 1] === "/") {
			index = skipLineComment(source, index);
			continue;
		}
		if (source[index] === "/" && source[index + 1] === "*") {
			index = skipBlockComment(source, index);
			continue;
		}
		break;
	}
	return index;
}

function balancedInvocationEnd(source: string, opening: number): number | undefined {
	const stack = ["("];
	let index = opening + 1;
	while (index < source.length && stack.length > 0) {
		const lexicalEnd = skippedLexicalEnd(source, index);
		if (lexicalEnd !== undefined) {
			index = lexicalEnd;
			continue;
		}
		const char = source[index];
		if (char === "(" || char === "[" || char === "{") {
			stack.push(char);
		} else if (char === ")" || char === "]" || char === "}") {
			const expected = char === ")" ? "(" : char === "]" ? "[" : "{";
			if (stack.pop() !== expected) return undefined;
			if (stack.length === 0) return index + 1;
		}
		index++;
	}
	return undefined;
}

function generatedIncludeAt(source: string, start: number): boolean {
	const lineStart = source.lastIndexOf("\n", start - 1) + 1;
	const prefix = source.slice(lineStart, start);
	if (!/^[\t \r\uFEFF]*$/.test(prefix)) return false;
	let index = skipSpaceAndComments(source, start + 1);
	const include = /^include\b/.exec(source.slice(index));
	if (!include) return false;
	index = skipSpaceAndComments(source, index + include[0].length);
	const opener = source[index];
	if (opener !== '"' && opener !== "<") return false;
	const closer = opener === '"' ? '"' : ">";
	const end = source.indexOf(closer, index + 1);
	const lineEnd = source.indexOf("\n", index + 1);
	if (end === -1 || (lineEnd !== -1 && end > lineEnd)) return false;
	return source.slice(index + 1, end).endsWith(".generated.h");
}

function declarationMacroArguments(source: string): string[] {
	const args: string[] = [];
	let start = 0;
	let index = 0;
	const stack: string[] = [];
	while (index < source.length) {
		const lexicalEnd = skippedLexicalEnd(source, index);
		if (lexicalEnd !== undefined) {
			index = lexicalEnd;
			continue;
		}
		const char = source[index];
		if (char === "(" || char === "[" || char === "{") stack.push(char);
		else if (char === ")" || char === "]" || char === "}") {
			const expected = char === ")" ? "(" : char === "]" ? "[" : "{";
			if (stack.pop() !== expected) return [];
		} else if (char === "," && stack.length === 0) {
			args.push(source.slice(start, index).trim());
			start = index + 1;
		}
		index++;
	}
	if (stack.length > 0) return [];
	args.push(source.slice(start).trim());
	return args.length === 1 && args[0] === "" ? [] : args;
}

function scan(source: string): Scan {
	const tokens: Token[] = [];
	const candidates: Candidate[] = [];
	const macros: MacroCandidate[] = [];
	let generatedHeader = false;
	let index = 0;
	const push = (text: string, start: number, end: number, kind: Token["kind"] = "code"): Token => {
		const token = { text, start, end, kind };
		tokens.push(token);
		return token;
	};
	while (index < source.length) {
		const char = source[index];
		const next = source[index + 1];
		if (char === "/" && next === "/") {
			index = skipLineComment(source, index);
			continue;
		}
		if (char === "/" && next === "*") {
			index = skipBlockComment(source, index);
			continue;
		}
		const rawEnd = rawStringEnd(source, index);
		if (rawEnd !== undefined) {
			push("literal", index, rawEnd, "literal");
			index = rawEnd;
			continue;
		}
		if (char === '"' || char === "'") {
			const end = skipQuoted(source, index, char);
			push("literal", index, end, "literal");
			index = end;
			continue;
		}
		if (char === "#" && generatedIncludeAt(source, index)) generatedHeader = true;
		if (isIdentifierStart(char) && (index === 0 || !isIdentifierPart(source[index - 1], index - 1))) {
			const match = /^[A-Za-z_][A-Za-z0-9_]*/.exec(source.slice(index));
			const name = match?.[0] ?? char;
			const nameEnd = index + name.length;
			const opening = skipSpaceAndComments(source, nameEnd);
			const declarationMacro = name.startsWith("DECLARE_");
			if (source[opening] === "(" && (ANNOTATION_MACROS.has(name) || isMacroName(name) || declarationMacro)) {
				const end = balancedInvocationEnd(source, opening);
				if (end !== undefined) {
					const kind = ANNOTATION_MACROS.has(name) ? "annotation" : "macro";
					const token = push(name, index, end, kind);
					const args = declarationMacroArguments(source.slice(opening + 1, end - 1));
					const macro = { name, start: index, end, token, balanced: true, bareDeclaration: false, arguments: args };
					macros.push(macro);
					if (ANNOTATION_MACROS.has(name)) {
						candidates.push({ name, start: index, end, token, arguments: args });
					}
					index = end;
					continue;
				}
				if (ANNOTATION_MACROS.has(name) || isMacroName(name) || declarationMacro) {
					const token = push(name, index, nameEnd);
					macros.push({ name, start: index, end: nameEnd, token, balanced: false, bareDeclaration: false, arguments: [] });
					index = nameEnd;
					continue;
				}
			}
			if (source[opening] === ";" && isMacroName(name)) {
				const token = push(name, index, nameEnd, "macro");
				macros.push({ name, start: index, end: nameEnd, token, balanced: false, bareDeclaration: true, arguments: [] });
				index = nameEnd;
				continue;
			}
			const token = push(name, index, nameEnd);
			if (name.endsWith("_API") && name.length > "_API".length) {
				candidates.push({ name, start: index, end: nameEnd, token, arguments: [] });
			}
			index = nameEnd;
			continue;
		}
		if (char.charCodeAt(0) > 127) {
			// Non-ASCII text is opaque to this ASCII-delimiter scanner.
			index++;
			continue;
		}
		if (!/\s/.test(char)) push(char, index, index + 1);
		index++;
	}
	return { tokens, candidates, macros, generatedHeader };
}

function lineStartOnlyWhitespace(source: string, position: number): boolean {
	const lineStart = source.lastIndexOf("\n", position - 1) + 1;
	return /^[\t \r\uFEFF]*$/.test(source.slice(lineStart, position));
}

function declarationStart(tokens: Token[], index: number, source: string): boolean {
	const token = tokens[index];
	const previous = tokens[index - 1];
	if (!previous) return true;
	if (previous.kind === "annotation" || previous.kind === "macro") return true;
	if (["{", "}", ";", ":", ">", ")"].includes(previous.text)) return true;
	return lineStartOnlyWhitespace(source, token.start);
}

function classOpenings(tokens: Token[], source: string): Set<Token> {
	const openings = new Set<Token>();
	for (let index = 0; index < tokens.length; index++) {
		const token = tokens[index];
		if (token.text !== "class" && token.text !== "struct") continue;
		if (tokens[index - 1]?.text === "enum") continue;
		if (!declarationStart(tokens, index, source)) continue;
		for (let cursor = index + 1; cursor < tokens.length; cursor++) {
			const current = tokens[cursor];
			if (current.kind === "literal") break;
			if (current.text === "{") {
				openings.add(current);
				break;
			}
			if ([";", "}", "(", ")", "="].includes(current.text)) break;
		}
	}
	return openings;
}

function namespaceOpenings(tokens: Token[], source: string): Set<Token> {
	const openings = new Set<Token>();
	for (let index = 0; index < tokens.length; index++) {
		const token = tokens[index];
		if (token.text !== "namespace" || !declarationStart(tokens, index, source)) continue;
		for (let cursor = index + 1; cursor < tokens.length; cursor++) {
			const current = tokens[cursor];
			if (current.kind === "literal") break;
			if (current.text === "{") {
				openings.add(current);
				break;
			}
			if ([";", "}", ")", "="].includes(current.text)) break;
		}
	}
	return openings;
}

function enumOpenings(tokens: Token[], source: string): Set<Token> {
	const openings = new Set<Token>();
	for (let index = 0; index < tokens.length; index++) {
		if (tokens[index].text !== "enum" || !declarationStart(tokens, index, source)) continue;
		for (let cursor = index + 1; cursor < tokens.length; cursor++) {
			const current = tokens[cursor];
			if (current.kind === "literal") break;
			if (current.text === "{") {
				openings.add(current);
				break;
			}
			if ([";", "}", ")", "="].includes(current.text)) break;
		}
	}
	return openings;
}

function bracePairs(tokens: Token[], openings: Set<Token>, namespaces: Set<Token>, enums: Set<Token>): BracePair[] {
	const stack: Token[] = [];
	const pairs: BracePair[] = [];
	for (const token of tokens) {
		if (token.text === "{") {
			stack.push(token);
		} else if (token.text === "}" && stack.length > 0) {
			const open = stack.pop()!;
			pairs.push({ open, close: token, classBody: openings.has(open), namespaceBody: namespaces.has(open), enumBody: enums.has(open) });
		}
	}
	for (const open of stack) {
		pairs.push({ open, close: undefined, classBody: openings.has(open), namespaceBody: namespaces.has(open), enumBody: enums.has(open) });
	}
	return pairs;
}

function innermostPair(pairs: BracePair[], position: number): BracePair | undefined {
	let result: BracePair | undefined;
	for (const pair of pairs) {
		const end = pair.close?.start ?? Number.POSITIVE_INFINITY;
		if (position < pair.open.end || position > end) continue;
		if (!result || pair.open.start > result.open.start) result = pair;
	}
	return result;
}

function nextDeclarationToken(tokens: Token[], index: number): Token | undefined {
	let cursor = index + 1;
	while (tokens[cursor]?.kind === "annotation" || tokens[cursor]?.kind === "macro") cursor++;
	return tokens[cursor];
}

function verifiedCandidate(candidate: Candidate, tokens: Token[], pairs: BracePair[], source: string): boolean {
	const index = tokens.indexOf(candidate.token);
	const next = nextDeclarationToken(tokens, index);
	const pair = innermostPair(pairs, candidate.start);
	const inClassBody = pair?.classBody === true;
	const atDeclarationStart = declarationStart(tokens, index, source);
	if (REFLECTED_TYPE_MACROS.has(candidate.name)) {
		return pair === undefined && atDeclarationStart && next !== undefined &&
			["class", "struct", "enum"].includes(next.text);
	}
	if (candidate.name === "UMETA") {
		if (pair?.enumBody !== true || pair.close === undefined) return false;
		const following = tokens[index + 1];
		if (following?.text !== "," && following !== pair.close) return false;
		let cursor = index;
		let round = 0;
		let square = 0;
		let curly = 0;
		while (cursor > 0) {
			const token = tokens[cursor - 1];
			if (round === 0 && square === 0 && curly === 0 && (token.text === "," || token === pair.open)) break;
			if (token.text === ")") round++;
			else if (token.text === "(") round--;
			else if (token.text === "]") square++;
			else if (token.text === "[") square--;
			else if (token.text === "}") curly++;
			else if (token.text === "{") curly--;
			if (round < 0 || square < 0 || curly < 0) return false;
			cursor--;
		}
		const first = tokens[cursor];
		return round === 0 && square === 0 && curly === 0 && first !== pair.open &&
			first?.kind === "code" && /^[A-Za-z_]/.test(first.text) && first.start > pair.open.end;
	}
	if (!inClassBody || !atDeclarationStart) return false;
	if (GENERATED_BODY_MACROS.has(candidate.name)) return candidate.arguments.length === 0;
	if (MEMBER_ANNOTATION_MACROS.has(candidate.name)) {
		return next !== undefined && next.kind !== "literal" &&
			![";", "}", "{", ":", "=", ",", "public", "private", "protected"].includes(next.text);
	}
	return false;
}

function exportSpecifierPosition(candidate: Candidate, tokens: Token[], source: string): boolean {
	const index = tokens.indexOf(candidate.token);
	const previous = tokens[index - 1];
	const next = tokens[index + 1];
	if (!next || next.kind !== "code" || !/^[A-Za-z_]/.test(next.text)) return false;
	if (previous?.text === "class" || previous?.text === "struct") {
		return tokens[index - 2]?.text !== "enum" && !/[\r\n]/.test(source.slice(previous.end, next.start));
	}
	if (!declarationStart(tokens, index, source)) return false;
	// Function exports precede a return type and function name. Requiring two
	// identifiers keeps a type such as MY_API followed by Function() intact.
	let identifiers = 0;
	for (let cursor = index + 1; cursor < tokens.length; cursor++) {
		const current = tokens[cursor];
		if (current.kind === "literal" || current.kind === "annotation" || current.kind === "macro") break;
		if (/^[A-Za-z_]/.test(current.text)) identifiers++;
		if (current.text === "(") {
			return identifiers >= 2 && tokens[cursor + 1]?.text !== "*" &&
				!/[\r\n]/.test(source.slice(candidate.start, current.start));
		}
		if ([";", "{", "}", "=", ","].includes(current.text)) return false;
	}
	return false;
}

function declarationExportPrefix(macro: MacroCandidate, tokens: Token[], source: string): Candidate | undefined {
	const index = tokens.indexOf(macro.token);
	const previous = tokens[index - 1];
	if (!previous || previous.kind !== "code" || previous.text.length <= "_API".length || !previous.text.endsWith("_API")) {
		return undefined;
	}
	if (!declarationStart(tokens, index - 1, source) || !/^[\t ]*$/.test(source.slice(previous.end, macro.start))) {
		return undefined;
	}
	return { name: previous.text, start: previous.start, end: previous.end, token: previous, arguments: [] };
}

function macroDeclarationPosition(
	macro: MacroCandidate,
	tokens: Token[],
	pairs: BracePair[],
	source: string,
	declarationIndex = tokens.indexOf(macro.token),
): boolean {
	const index = tokens.indexOf(macro.token);
	if (index < 0 || declarationIndex < 0 || !declarationStart(tokens, declarationIndex, source)) return false;
	const pair = innermostPair(pairs, macro.start);
	// Top-level and class-member macros are useful diagnostics. DECLARE_* forms
	// also get an explicit warning in namespaces, which are not normalized here.
	// Function/initializer bodies are not declaration obstacles for this pass.
	return pair === undefined || pair.classBody || (pair.namespaceBody && macro.name.startsWith("DECLARE_"));
}

export function normalizeUnrealSource(source: string): UnrealNormalization | undefined {
	const scanned = scan(source);
	const openings = classOpenings(scanned.tokens, source);
	const pairs = bracePairs(scanned.tokens, openings, namespaceOpenings(scanned.tokens, source), enumOpenings(scanned.tokens, source));
	const verified = new Set<Candidate>();
	for (const candidate of scanned.candidates) {
		if (verifiedCandidate(candidate, scanned.tokens, pairs, source)) verified.add(candidate);
	}
	const strongMarker = scanned.generatedHeader || [...verified].some((candidate) => {
		return REFLECTED_TYPE_MACROS.has(candidate.name) || GENERATED_BODY_MACROS.has(candidate.name);
	});
	if (!strongMarker) return undefined;
	const exports = scanned.candidates.filter((candidate) => {
		return candidate.token.kind === "code" && candidate.name.endsWith("_API") &&
			exportSpecifierPosition(candidate, scanned.tokens, source);
	});
	const declarations: (UnrealDeclaration & { replacement: string; macroStart: number })[] = [];
	for (const macro of scanned.macros) {
		const expected = DECLARATION_MACROS.get(macro.name);
		const exportPrefix = declarationExportPrefix(macro, scanned.tokens, source);
		const start = exportPrefix?.start ?? macro.start;
		const declarationIndex = exportPrefix ? scanned.tokens.indexOf(exportPrefix.token) : scanned.tokens.indexOf(macro.token);
		if (expected === undefined || !macro.balanced || macro.arguments.length !== expected ||
			!/^[A-Za-z_][A-Za-z0-9_]*$/.test(macro.arguments[0]) ||
			macro.arguments.some((argument) => argument.length === 0) ||
			/[\r\n]/.test(source.slice(start, macro.end)) ||
			!macroDeclarationPosition(macro, scanned.tokens, pairs, source, declarationIndex) ||
			innermostPair(pairs, macro.start)?.namespaceBody === true) continue;
		const terminator = /^[\t \r]*;/.exec(source.slice(macro.end));
		if (!terminator) continue;
		const end = macro.end + terminator[0].length;
		const replacement = "int U;";
		if (end - start < replacement.length) continue;
		declarations.push({
			start,
			end,
			macroStart: macro.start,
			text: source.slice(start, end),
			replacement: replacement.padEnd(end - start, " "),
		});
	}
	const normalized: { start: number; end: number; replacement?: string }[] = [
		...[...verified, ...exports].map((candidate) => ({ start: candidate.start, end: candidate.end })),
		...declarations,
	].sort((left, right) => left.start - right.start);
	let text = "";
	let offset = 0;
	for (const candidate of normalized) {
		text += source.slice(offset, candidate.start);
		text += candidate.replacement ?? source.slice(candidate.start, candidate.end).replace(/[^\r\n]/g, " ");
		offset = candidate.end;
	}
	text += source.slice(offset);
	if (text.length !== source.length || text.replace(/[^\r\n]/g, "") !== source.replace(/[^\r\n]/g, "")) {
		throw new Error("Unreal normalization changed source coordinates");
	}
	const macros = scanned.macros.map((macro) => ({
		name: macro.name,
		start: macro.start,
		end: macro.end,
		verifiedAnnotation: [...verified].some((candidate) => candidate.start === macro.start && candidate.end === macro.end) ||
			declarations.some((declaration) => declaration.macroStart === macro.start),
		declarationPosition: (macro.balanced || macro.bareDeclaration) &&
			macroDeclarationPosition(macro, scanned.tokens, pairs, source),
	}));
	return {
		text,
		macros,
		exportRanges: exports.map((candidate) => ({ start: candidate.start, end: candidate.end })),
		declarations: declarations.map(({ start, end, text }) => ({ start, end, text })),
	};
}

// Tree-sitter-cpp recovers an empty braced default as a compound literal with
// a missing type. Replace only that initializer with a same-length numeric
// literal in the parse buffer; entries are still projected from original source.
export function normalizeEmptyBraceDefaultArguments(source: string, root: Parser.SyntaxNode): string {
	const ranges = root.descendantsOfType("compound_literal_expression").flatMap((node) => {
		const parameter = node.parent;
		const type = node.childForFieldName("type");
		const initializer = node.childForFieldName("value");
		if (parameter?.type !== "optional_parameter_declaration" ||
			parameter.childForFieldName("default_value")?.id !== node.id ||
			type?.type !== "type_identifier" || !type.isMissing ||
			initializer?.type !== "initializer_list" || initializer.namedChildren.length !== 0 ||
			!/^\{\s*\}$/.test(source.slice(initializer.startIndex, initializer.endIndex))) {
			return [];
		}
		return [{ start: initializer.startIndex, end: initializer.endIndex }];
	});
	let text = "";
	let offset = 0;
	for (const range of ranges) {
		text += source.slice(offset, range.start);
		const replacement = source.slice(range.start, range.end).replace(/[^\r\n]/g, " ");
		text += `0${replacement.slice(1)}`;
		offset = range.end;
	}
	text += source.slice(offset);
	if (text.length !== source.length || text.replace(/[^\r\n]/g, "") !== source.replace(/[^\r\n]/g, "")) {
		throw new Error("Empty-brace default normalization changed source coordinates");
	}
	return text;
}
