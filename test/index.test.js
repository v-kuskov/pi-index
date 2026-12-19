import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";

import registerExtension from "../src/extension.ts";

async function createHost() {
	const tools = [];
	const pi = {
		registerTool(tool) {
			tools.push(tool);
		},
	};
	registerExtension(pi);
	assert.equal(tools.length, 1);
	const directory = await mkdtemp(join(tmpdir(), "pi-index-test-"));
	return {
		tool: tools[0],
		directory,
		async index(path) {
			return tools[0].execute("test-call", { path }, undefined, undefined, {
				cwd: directory,
			});
		},
		async close() {
			await rm(directory, { recursive: true, force: true });
		},
	};
}

function text(result) {
	assert.equal(result.content.length, 1);
	assert.equal(result.content[0].type, "text");
	return result.content[0].text;
}

test("registers one read-only index tool with one path argument", async (t) => {
	const host = await createHost();
	t.after(() => host.close());
	assert.equal(host.tool.name, "index");
	assert.equal(host.tool.annotations.readOnlyHint, true);
	assert.deepEqual(Object.keys(host.tool.parameters.properties), ["path"]);
	assert.deepEqual(host.tool.parameters.required, ["path"]);
});

test("indexes common C declarations through the registered tool", async (t) => {
	const host = await createHost();
	t.after(() => host.close());
	const source = await readFile(resolve("test/fixtures/representative.c"), "utf8");
	await writeFile(join(host.directory, "representative.c"), source);

	const first = await host.index("representative.c");
	const second = await host.index("representative.c");
	assert.notEqual(first.isError, true);
	assert.equal(text(first), text(second));
	assert.equal(text(first), `Includes
  #include <stdio.h> [1:1-1:18]
  #include "local.h" [2:1-2:18]

Macros
  #define MAX_POINTS 16 [4:1-4:21]
  #define SCALE(x) ((x) * 2) [5:1-5:26]

Types
  typedef unsigned long Size; [7:1-7:27]
  typedef struct Point Point; [8:1-8:27]
  struct Point [10:1-13:1]
    int x; [11:2-11:7]
    int y; [12:2-12:7]
  union Value [15:1-18:1]
    int integer; [16:2-16:13]
    double real; [17:2-17:13]
  enum Color [20:1-24:1]
    RED [21:2-21:4]
    GREEN = 2 [22:2-22:10]
    BLUE [23:2-23:5]

Functions
  int add(int a, int b); [26:1-26:22]
  static const char *label(const struct Point *point); [27:1-27:52]
  int add(int a, int b) [29:1-31:1]
  static const char *label(const struct Point *point) [33:1-36:1]
`);
	assert.doesNotMatch(text(first), /return a \+ b|"point"/);
	assert.equal(source.includes("return a + b;"), true);
});

test("distinguishes variables, aggregate declarations, and valid unhandled constructs", async (t) => {
	const host = await createHost();
	t.after(() => host.close());
	await writeFile(join(host.directory, "declarations.c"), `int global;
struct Item { int value; } item;
struct Item make_item(int value);
typedef int (*Callback)(int value);
int (*handler)(int value);
`);
	const result = await host.index("declarations.c");
	assert.notEqual(result.isError, true);
	assert.equal(text(result), `Types
  struct Item [2:1-2:32]
    int value; [2:15-2:24]
  typedef int (*Callback)(int value); [4:1-4:35]

Functions
  struct Item make_item(int value); [3:1-3:33]
`);
});

test("indexes members of typedefined aggregates", async (t) => {
	const host = await createHost();
	t.after(() => host.close());
	await writeFile(join(host.directory, "typedef.c"), "typedef struct {\n\tint x;\n} Point;\n");
	const result = await host.index("typedef.c");
	assert.notEqual(result.isError, true);
	assert.equal(text(result), `Types
  typedef struct Point; [1:1-3:8]
    int x; [2:2-2:7]
`);
});

test("returns an empty index for empty and comment-only files", async (t) => {
	const host = await createHost();
	t.after(() => host.close());
	await writeFile(join(host.directory, "empty.c"), "");
	await writeFile(join(host.directory, "comments.h"), "// comment only\n/* and another */\n");
	assert.equal(text(await host.index("empty.c")), "(empty index)");
	assert.equal(text(await host.index("comments.h")), "(empty index)");
});

test("returns concise errors without partial indexes", async (t) => {
	const host = await createHost();
	t.after(() => host.close());
	await writeFile(join(host.directory, "broken.c"), "int valid;\nint broken( {\n");
	await writeFile(join(host.directory, "notes.txt"), "int valid;\n");
	for (const [path, message] of [
		["missing.c", /Unable to index missing\.c:/],
		["notes.txt", /^Unsupported file type: notes\.txt$/],
		["broken.c", /C syntax error/],
	]) {
		const result = await host.index(path);
		assert.equal(result.isError, true);
		assert.match(text(result), message);
		assert.doesNotMatch(text(result), /Includes|Macros|Types|Functions|int valid/);
	}
});

test("visibly truncates output at 1000 lines", async (t) => {
	const host = await createHost();
	t.after(() => host.close());
	const source = Array.from({ length: 1100 }, (_, i) => `int function_${i}(void);`).join("\n");
	await writeFile(join(host.directory, "many.c"), source);
	const result = await host.index("many.c");
	assert.notEqual(result.isError, true);
	const output = text(result);
	assert.equal(output.split("\n").length <= 1000, true);
	assert.match(output, /\.\.\. \[index truncated\] \.\.\.\n$/);
	assert.doesNotMatch(output, /function_1099/);
});

test("visibly truncates output within 32768 UTF-8 bytes", async (t) => {
	const host = await createHost();
	t.after(() => host.close());
	const source = Array.from({ length: 900 }, (_, i) => `int ${"x".repeat(80)}_${i}(void);`).join("\n");
	await writeFile(join(host.directory, "wide.c"), source);
	const result = await host.index("wide.c");
	assert.notEqual(result.isError, true);
	const output = text(result);
	assert.equal(Buffer.byteLength(output) <= 32768, true);
	assert.match(output, /\.\.\. \[index truncated\] \.\.\.\n$/);
});
