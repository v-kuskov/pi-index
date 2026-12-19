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

test("indexes C++ includes and namespaced functions through the registered tool", async (t) => {
	const host = await createHost();
	t.after(() => host.close());
	await writeFile(join(host.directory, "namespace.cpp"), `#include <vector>

namespace demo {
int twice(int value) {
	return value * 2;
}
}

int free_function();
`);
	const result = await host.index("namespace.cpp");
	assert.notEqual(result.isError, true);
	assert.equal(text(result), `Includes
  #include <vector> [1]

Namespaces
  namespace demo [3-7]
    int twice(int value) [4-6]

Functions
  int free_function(); [9]
`);
	assert.doesNotMatch(text(result), /return value \* 2/);
});

test("indexes C++ classes and their members through the registered tool", async (t) => {
	const host = await createHost();
	t.after(() => host.close());
	await writeFile(join(host.directory, "counter.cpp"), `class Counter {
public:
	explicit Counter(int start);
	int value() const {
		return value_;
	}
private:
	int value_;
};
`);
	const result = await host.index("counter.cpp");
	assert.notEqual(result.isError, true);
	assert.equal(text(result), `Types
  class Counter [1-9]
    explicit Counter(int start); [3]
    int value() const [4-6]
    int value_; [8]
`);
	assert.doesNotMatch(text(result), /return value_|public:|private:/);
});

test("indexes C++ enums and aliases through the registered tool", async (t) => {
	const host = await createHost();
	t.after(() => host.close());
	await writeFile(join(host.directory, "types.cpp"), `enum class Color : unsigned {
	Red,
	Green = 2,
};
using Size = unsigned long;
`);
	const result = await host.index("types.cpp");
	assert.notEqual(result.isError, true);
	assert.equal(text(result), `Types
  enum class Color : unsigned [1-4]
    Red [2]
    Green = 2 [3]
  using Size = unsigned long; [5]
`);
});

test("indexes C++ template declarations through the registered tool", async (t) => {
	const host = await createHost();
	t.after(() => host.close());
	await writeFile(join(host.directory, "templates.cpp"), `template <typename T>
T identity(T value) {
	return value;
}
template <typename T>
class Box {
public:
	T get() const;
};
template <typename T>
using Ptr = T*;
`);
	const result = await host.index("templates.cpp");
	assert.notEqual(result.isError, true);
	assert.equal(text(result), `Types
  template <typename T> class Box [5-9]
    T get() const; [8]
  template <typename T> using Ptr = T*; [10-11]

Functions
  template <typename T> T identity(T value) [1-4]
`);
	assert.doesNotMatch(text(result), /return value|public:/);
});

test("retains nested C++ namespace and class declarations", async (t) => {
	const host = await createHost();
	t.after(() => host.close());
	await writeFile(join(host.directory, "nested.cpp"), `namespace outer {
namespace inner {
struct Item {
	int value;
};
}
}
class Wrapper {
public:
	struct Nested {
		int value;
	};
};
`);
	const result = await host.index("nested.cpp");
	assert.notEqual(result.isError, true);
	assert.equal(text(result), `Types
  class Wrapper [8-13]
    struct Nested [10-12]
      int value; [11]

Namespaces
  namespace outer [1-7]
    namespace inner [2-6]
      struct Item [3-5]
        int value; [4]
`);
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
  #include <stdio.h> [1]
  #include "local.h" [2]

Macros
  #define MAX_POINTS 16 [4]
  #define SCALE(x) ((x) * 2) [5]

Types
  typedef unsigned long Size; [7]
  typedef struct Point Point; [8]
  struct Point [10-13]
    int x; [11]
    int y; [12]
  union Value [15-18]
    int integer; [16]
    double real; [17]
  enum Color [20-24]
    RED [21]
    GREEN = 2 [22]
    BLUE [23]

Functions
  int add(int a, int b); [26]
  static const char *label(const struct Point *point); [27]
  int add(int a, int b) [29-31]
  static const char *label(const struct Point *point) [33-36]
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
  struct Item [2]
    int value; [2]
  typedef int (*Callback)(int value); [4]

Functions
  struct Item make_item(int value); [3]
`);
});

test("indexes members of typedefined aggregates", async (t) => {
	const host = await createHost();
	t.after(() => host.close());
	await writeFile(join(host.directory, "typedef.c"), "typedef struct {\n\tint x;\n} Point;\n");
	const result = await host.index("typedef.c");
	assert.notEqual(result.isError, true);
	assert.equal(text(result), `Types
  typedef struct Point; [1-3]
    int x; [2]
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

test("reports C++ syntax errors without partial indexes", async (t) => {
	const host = await createHost();
	t.after(() => host.close());
	await writeFile(join(host.directory, "broken.cpp"), "int valid();\nclass Broken {\n");
	const result = await host.index("broken.cpp");
	assert.equal(result.isError, true);
	assert.match(text(result), /C\+\+ syntax error/);
	assert.doesNotMatch(text(result), /int valid|Types|Functions/);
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

test("applies output limits to C++ indexes", async (t) => {
	const host = await createHost();
	t.after(() => host.close());
	const source = Array.from({ length: 1100 }, (_, i) => `int function_${i}();`).join("\n");
	await writeFile(join(host.directory, "many.cpp"), source);
	const result = await host.index("many.cpp");
	assert.notEqual(result.isError, true);
	const output = text(result);
	assert.equal(output.split("\n").length <= 1000, true);
	assert.equal(Buffer.byteLength(output) <= 32768, true);
	assert.match(output, /\.\.\. \[index truncated\] \.\.\.\n$/);
	assert.doesNotMatch(output, /function_1099/);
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
