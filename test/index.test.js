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

test("indexes declarations inside C and C++ include guards", async (t) => {
	const host = await createHost();
	t.after(() => host.close());
	await writeFile(join(host.directory, "guarded.h"), `#ifndef GUARDED_H
#define GUARDED_H
#include <stdio.h>
typedef unsigned long Size;
struct Point { int x; };
int get_point(void);
#endif
`);
	await writeFile(join(host.directory, "guarded.hpp"), `#ifndef GUARDED_HPP
#define GUARDED_HPP
#include <string>
class Point { public: int x; int get() const; };
#endif
`);

	const c = await host.index("guarded.h");
	assert.notEqual(c.isError, true);
	assert.match(text(c), /#include <stdio\.h> \[3\]/);
	assert.match(text(c), /typedef unsigned long Size; \[4\]/);
	assert.match(text(c), /struct Point \[5\]/);
	assert.match(text(c), /int get_point\(void\); \[6\]/);
	assert.doesNotMatch(text(c), /#ifndef|#endif/);

	const cpp = await host.index("guarded.hpp");
	assert.notEqual(cpp.isError, true);
	assert.match(text(cpp), /#include <string> \[3\]/);
	assert.match(text(cpp), /class Point \[4\]/);
	assert.match(text(cpp), /int x; \[4\]/);
	assert.match(text(cpp), /int get\(\) const; \[4\]/);
	assert.doesNotMatch(text(cpp), /#ifndef|#endif/);
});

test("detects C++ declarations in a header through the registered tool", async (t) => {
	const host = await createHost();
	t.after(() => host.close());
	await writeFile(join(host.directory, "counter.h"), `#pragma once
class Counter {
public:
	int get() const;
};
`);
	const result = await host.index("counter.h");
	assert.notEqual(result.isError, true);
	assert.match(text(result), /class Counter \[2-5\]/);
	assert.match(text(result), /int get\(\) const; \[4\]/);
	assert.doesNotMatch(text(result), /syntax|warning/i);
});

test("ignores C++ keywords in comments when detecting header language", async (t) => {
	const host = await createHost();
	t.after(() => host.close());
	await writeFile(join(host.directory, "documented.h"), `/*
class Example is documented here.
namespace Example is not declared.
*/
typedef unsigned long Size;
`);
	const result = await host.index("documented.h");
	assert.notEqual(result.isError, true);
	assert.match(text(result), /typedef unsigned long Size; \[5\]/);
	assert.doesNotMatch(text(result), /Tree-sitter warnings/);
});

test("continues backslash-newline comments without activating Unreal or C++ header detection", async (t) => {
	const host = await createHost();
	t.after(() => host.close());
	for (const [name, newline] of [["continued-lf.h", "\n"], ["continued-crlf.h", "\r\n"]]) {
		await writeFile(join(host.directory, name), [
			"// UCLASS(), class NotReally, and a continued comment \\",
			'#include "Fake.generated.h" class AlsoNotReally {',
			"typedef struct Foo { int Value; } Foo;",
			"",
		].join(newline));
		const result = await host.index(name);
		assert.notEqual(result.isError, true);
		assert.equal(text(result), `Types
  typedef struct Foo Foo; [3]
    int Value; [3]
`, name);
	}
});

test("keeps explicit C file language selection unchanged", async (t) => {
	const host = await createHost();
	t.after(() => host.close());
	await writeFile(join(host.directory, "explicit-c.c"), '#include "Thing.generated.h"\ntypedef struct Foo { int Value; } Foo;\nint get_foo(void);\n');
	const result = await host.index("explicit-c.c");
	assert.notEqual(result.isError, true);
	assert.equal(text(result), `Includes
  #include "Thing.generated.h" [1]

Types
  typedef struct Foo Foo; [2]
    int Value; [2]

Functions
  int get_foo(void); [3]
`);
});

test("indexes a representative Unreal reflected type with original signatures and locations", async (t) => {
	const host = await createHost();
	t.after(() => host.close());
	await writeFile(join(host.directory, "vehicle-part.h"), `#include "CoreMinimal.h"
#include "VehiclePart.generated.h"

UCLASS()
class AVehiclePart : public AActor
{
	GENERATED_BODY()
public:
	UPROPERTY(EditAnywhere, Category = "Movement")
	float RopeBreakForce;

	UFUNCTION(BlueprintCallable, Category = "Winch")
	void StartHooking(const FVector& Direction);
};

int valid();
`);
	const result = await host.index("vehicle-part.h");
	assert.notEqual(result.isError, true);
	assert.equal(text(result), `Includes
  #include "CoreMinimal.h" [1]
  #include "VehiclePart.generated.h" [2]

Types
  class AVehiclePart : public AActor [5-14]
    float RopeBreakForce; [10]
    void StartHooking(const FVector& Direction); [13]

Functions
  int valid(); [16]
`);
});

test("indexes verified Unreal export specifiers without losing neighboring declarations", async (t) => {
	const host = await createHost();
	t.after(() => host.close());
	await writeFile(join(host.directory, "exported.h"), `#include "Thing.generated.h"
UCLASS()
class TROPHYRC_API AThing : public AActor
{
	GENERATED_BODY()
public:
	UPROPERTY(EditAnywhere)
	float Value;
};
int after();
`);
	const result = await host.index("exported.h");
	assert.notEqual(result.isError, true);
	assert.equal(text(result), `Includes
  #include "Thing.generated.h" [1]

Types
  class TROPHYRC_API AThing : public AActor [3-9]
    float Value; [8]

Functions
  int after(); [10]
`);
});

test("indexes exported Unreal free functions and methods with original signatures", async (t) => {
	const host = await createHost();
	t.after(() => host.close());
	await writeFile(join(host.directory, "exported-functions.h"), `#include "Thing.generated.h"
TROPHYRC_API int Before();
UCLASS()
class TROPHYRC_API AThing
{
	GENERATED_BODY()
public:
	TROPHYRC_API void Run();
	TROPHYRC_API int After() const;
};
TROPHYRC_API int Last();
`);
	const result = await host.index("exported-functions.h");
	assert.notEqual(result.isError, true);
	assert.equal(text(result), `Includes
  #include "Thing.generated.h" [1]

Types
  class TROPHYRC_API AThing [4-10]
    TROPHYRC_API void Run(); [8]
    TROPHYRC_API int After() const; [9]

Functions
  TROPHYRC_API int Before(); [2]
  TROPHYRC_API int Last(); [11]
`);
});

test("does not treat parenthesized initializers as exported function declarators", async (t) => {
	const host = await createHost();
	t.after(() => host.close());
	await writeFile(join(host.directory, "export-initializer.h"), `#include "Thing.generated.h"
TROPHYRC_API int Value = Make();
TROPHYRC_API int Function();
int After();
`);
	const result = await host.index("export-initializer.h");
	assert.notEqual(result.isError, true);
	const output = text(result);
	assert.match(output, /omitted uncertain construct \[2\]/);
	assert.match(output, /TROPHYRC_API int Function\(\); \[3\]/);
	assert.match(output, /int After\(\); \[4\]/);
	assert.doesNotMatch(output, /TROPHYRC_API int Value/);
});

test("indexes allowlisted Unreal declaration macros from their original source", async (t) => {
	const host = await createHost();
	t.after(() => host.close());
	await writeFile(join(host.directory, "declarations.h"), `#include "Thing.generated.h"
DECLARE_DELEGATE(FSimple);
DECLARE_DELEGATE_OneParam(FOne, int32);
DECLARE_MULTICAST_DELEGATE(FMulti);
DECLARE_DYNAMIC_MULTICAST_DELEGATE_OneParam(FDynamic, int32, Value);
DECLARE_LOG_CATEGORY_EXTERN(LogThing, Log, All);
int After();
`);
	const result = await host.index("declarations.h");
	assert.notEqual(result.isError, true);
	assert.equal(text(result), `Includes
  #include "Thing.generated.h" [1]

Macros
  DECLARE_DELEGATE(FSimple); [2]
  DECLARE_DELEGATE_OneParam(FOne, int32); [3]
  DECLARE_MULTICAST_DELEGATE(FMulti); [4]
  DECLARE_DYNAMIC_MULTICAST_DELEGATE_OneParam(FDynamic, int32, Value); [5]
  DECLARE_LOG_CATEGORY_EXTERN(LogThing, Log, All); [6]

Functions
  int After(); [7]
`);
});

test("indexes verified Unreal event and dynamic delegate arities", async (t) => {
	const host = await createHost();
	t.after(() => host.close());
	await writeFile(join(host.directory, "delegate-arities.h"), `#include "Thing.generated.h"
DECLARE_EVENT(AThing, FEvent);
DECLARE_EVENT_OneParam(AThing, FEvent, int32);
DECLARE_DYNAMIC_DELEGATE_OneParam(FDynamic, int32, Value);
DECLARE_DYNAMIC_MULTICAST_DELEGATE_OneParam(FDynamicMulti, int32, Value);
int After();
`);
	const result = await host.index("delegate-arities.h");
	assert.notEqual(result.isError, true);
	assert.equal(text(result), `Includes
  #include "Thing.generated.h" [1]

Macros
  DECLARE_EVENT(AThing, FEvent); [2]
  DECLARE_EVENT_OneParam(AThing, FEvent, int32); [3]
  DECLARE_DYNAMIC_DELEGATE_OneParam(FDynamic, int32, Value); [4]
  DECLARE_DYNAMIC_MULTICAST_DELEGATE_OneParam(FDynamicMulti, int32, Value); [5]

Functions
  int After(); [6]
`);
});

test("indexes export-prefixed Unreal declaration macros without false function declarators", async (t) => {
	const host = await createHost();
	t.after(() => host.close());
	await writeFile(join(host.directory, "exported-declaration.h"), `#include "Thing.generated.h"
TROPHYRC_API DECLARE_LOG_CATEGORY_EXTERN(LogThing, Log, All);
UCLASS()
class TROPHYRC_API AThing : public AActor
{
	GENERATED_BODY()
public:
	void Run();
};
int after();
`);
	const result = await host.index("exported-declaration.h");
	assert.notEqual(result.isError, true);
	assert.equal(text(result), `Includes
  #include "Thing.generated.h" [1]

Macros
  TROPHYRC_API DECLARE_LOG_CATEGORY_EXTERN(LogThing, Log, All); [2]

Types
  class TROPHYRC_API AThing : public AActor [4-9]
    void Run(); [8]

Functions
  int after(); [10]
`);
});

test("warns about unsupported declaration macros without absorbing neighboring declarations", async (t) => {
	const host = await createHost();
	t.after(() => host.close());
	await writeFile(join(host.directory, "unsupported-declaration.h"), `#include "Thing.generated.h"
DECLARE_DELEGATE_ThreeParams(FUnsupported, int32, float, bool);
int Before();
DECLARE_DELEGATE(FMissingSemicolon)
int After();
`);
	const result = await host.index("unsupported-declaration.h");
	assert.notEqual(result.isError, true);
	const output = text(result);
	assert.match(output, /omitted uncertain construct \[2\]/);
	assert.match(output, /omitted uncertain construct \[4(?:-\d+)?\]/);
	assert.match(output, /int Before\(\); \[3\]/);
	assert.match(output, /int After\(\); \[5\]/);
	assert.doesNotMatch(output, /FUnsupported|FMissingSemicolon/);
});

test("warns about declaration macros in unsupported namespace contexts without absorbing neighbors", async (t) => {
	const host = await createHost();
	t.after(() => host.close());
	await writeFile(join(host.directory, "namespace-declaration.h"), `#include "Thing.generated.h"
namespace Demo {
DECLARE_DELEGATE(FNested);
int Before();
}
int After();
`);
	const result = await host.index("namespace-declaration.h");
	assert.notEqual(result.isError, true);
	const output = text(result);
	assert.match(output, /omitted uncertain construct \[3\]/);
	assert.match(output, /namespace Demo \[2-5\]/);
	assert.match(output, /int Before\(\); \[4\]/);
	assert.match(output, /int After\(\); \[6\]/);
	assert.doesNotMatch(output, /FNested/);
});

test("preserves constructor-like uppercase names and non-export API identifiers", async (t) => {
	const host = await createHost();
	t.after(() => host.close());
	await writeFile(join(host.directory, "uppercase-constructor.h"), `#include "Thing.generated.h"\nclass URL { public: URL(); int Value; };\nUNKNOWN_MACRO(One) void Bad();\nint After();\n`);
	await writeFile(join(host.directory, "api-identifier.h"), `#include "Thing.generated.h"\nclass MY_API {}; MY_API Function(); int after();\n`);
	const constructorResult = await host.index("uppercase-constructor.h");
	assert.notEqual(constructorResult.isError, true);
	const constructorOutput = text(constructorResult);
	assert.match(constructorOutput, /class URL \[2\]/);
	assert.match(constructorOutput, /URL\(\); \[2\]/);
	assert.match(constructorOutput, /int Value; \[2\]/);
	assert.match(constructorOutput, /C\+\+ omitted uncertain construct \[3\]/);
	assert.doesNotMatch(constructorOutput, /omitted uncertain construct \[2\]|void Bad/);
	assert.match(constructorOutput, /int After\(\); \[4\]/);
	const apiResult = await host.index("api-identifier.h");
	assert.notEqual(apiResult.isError, true);
	assert.equal(text(apiResult), `Includes
  #include "Thing.generated.h" [1]

Types
  class MY_API [2]

Functions
  MY_API Function(); [2]
  int after(); [2]
`);
});

test("preserves exported constructors and ordinary uppercase calls in Unreal navigation", async (t) => {
	const host = await createHost();
	t.after(() => host.close());
	await writeFile(join(host.directory, "exported-constructor.h"), `#include "Thing.generated.h"
class URL {
public:
	TROPHYRC_API URL();
	int Get() { return FOO(); }
	int Value;
};
int After();
`);
	const result = await host.index("exported-constructor.h");
	assert.notEqual(result.isError, true);
	assert.equal(text(result), `Includes
  #include "Thing.generated.h" [1]

Types
  class URL [2-7]
    TROPHYRC_API URL(); [4]
    int Get() [5]
    int Value; [6]

Functions
  int After(); [8]
`);
});

test("preserves enumerator UMETA annotations and their original ranges", async (t) => {
	const host = await createHost();
	t.after(() => host.close());
	await writeFile(join(host.directory, "umeta.h"), `#include "Thing.generated.h"\nUENUM()\nenum class EThing : uint8 {\n\tOne UMETA(DisplayName = "One"),\n\tInvalid = 0 UMETA(Hidden),\n\tTwo UMETA(\n\t\tDisplayName = "Two"\n\t)\n};\nint After();\n`);
	const result = await host.index("umeta.h");
	assert.notEqual(result.isError, true);
	assert.equal(text(result), `Includes
  #include "Thing.generated.h" [1]

Types
  enum class EThing : uint8 [3-9]
    One UMETA(DisplayName = "One") [4]
    Invalid = 0 UMETA(Hidden) [5]
    Two UMETA( DisplayName = "Two" ) [6-8]

Functions
  int After(); [10]
`);
});

test("does not erase arbitrary uppercase identifiers in Unreal mode", async (t) => {
	const host = await createHost();
	t.after(() => host.close());
	await writeFile(join(host.directory, "uppercase.h"), `#include "Thing.generated.h"
UCLASS()
class AThing
{
	GENERATED_BODY()
public:
	UPROPERTY(EditAnywhere)
	UPPERCASE_TYPE Value;
	NOT_AN_EXPORT Value2;
};
int after();
`);
	const result = await host.index("uppercase.h");
	assert.notEqual(result.isError, true);
	const output = text(result);
	assert.match(output, /class AThing \[3-10\]/);
	assert.match(output, /UPPERCASE_TYPE Value; \[8\]/);
	assert.match(output, /NOT_AN_EXPORT Value2; \[9\]/);
	assert.match(output, /int after\(\); \[11\]/);
	assert.doesNotMatch(output, /Tree-sitter warnings/);
});

test("handles balanced Unreal annotations and ignores macro-like lexical text", async (t) => {
	const host = await createHost();
	t.after(() => host.close());
	const source = String.raw`// UCLASS() and #include "Comment.generated.h" are documentation.
const char *Documentation = R"doc(
UCLASS()
#include "Raw.generated.h"
)doc";
#include "Thing.generated.h"
UCLASS(BlueprintType, /* ignored ) ] } UCLASS() */ Meta = (ToolTip = "UCLASS()", Values = {1, 2}, Flags = [A, B]))
class AThing : public AActor
{
	GENERATED_BODY()
public:
	UPROPERTY(EditAnywhere, Meta = (ToolTip = "\") ] }", Array = {1, 2}, Names = {"a", "b"}, Char = ')', Raw = R"tag(UFUNCTION())tag"))
	float Value;
	UFUNCTION(BlueprintCallable, Meta = (Keywords = "a,b"))
	void Run();
};
int after();
`;
	await writeFile(join(host.directory, "balanced.cpp"), source);
	const result = await host.index("balanced.cpp");
	assert.notEqual(result.isError, true);
	assert.equal(text(result), `Includes
  #include "Thing.generated.h" [6]

Types
  class AThing : public AActor [8-16]
    float Value; [13]
    void Run(); [15]

Functions
  int after(); [17]
`);
});

test("does not treat function-local reflected-looking macros as Unreal detection", async (t) => {
	const host = await createHost();
	t.after(() => host.close());
	await writeFile(join(host.directory, "local-class.cpp"), `class Plain {
	void Run() {
		UCLASS()
		class Local {};
	}
};
int after();
`);
	const result = await host.index("local-class.cpp");
	assert.notEqual(result.isError, true);
	assert.equal(text(result), `Tree-sitter warnings (index may be incomplete; not compiler diagnostics):
  C++ syntax recovery [3]

Types
  class Plain [1-6]
    void Run() [2-5]

Functions
  int after(); [7]
`);
});

test("detects reflected struct and enum headers through the registered tool", async (t) => {
	const host = await createHost();
	t.after(() => host.close());
	await writeFile(join(host.directory, "reflected-struct.h"), `USTRUCT()
struct FThing
{
	GENERATED_BODY()
	int Value;
};
`);
	await writeFile(join(host.directory, "reflected-enum.h"), `UENUM()
enum class EThing : uint8
{
	One,
	Two
};
`);
	const structResult = await host.index("reflected-struct.h");
	const enumResult = await host.index("reflected-enum.h");
	assert.notEqual(structResult.isError, true);
	assert.notEqual(enumResult.isError, true);
	assert.equal(text(structResult), `Types
  struct FThing [2-6]
    int Value; [5]
`);
	assert.equal(text(enumResult), `Types
  enum class EThing : uint8 [2-6]
    One [4]
    Two [5]
`);
});

test("detects Unreal mode from a generated-header include alone", async (t) => {
	const host = await createHost();
	t.after(() => host.close());
	await writeFile(join(host.directory, "generated-only.h"), `#include "Plain.generated.h"
class Plain {
public:
	int Value;
};
int after();
`);
	const result = await host.index("generated-only.h");
	assert.notEqual(result.isError, true);
	assert.equal(text(result), `Includes
  #include "Plain.generated.h" [1]

Types
  class Plain [2-5]
    int Value; [4]

Functions
  int after(); [6]
`);
});

test("does not detect Unreal markers in comments, literals, or export macros alone", async (t) => {
	const host = await createHost();
	t.after(() => host.close());
	const source = String.raw`const char *Documentation = R"doc(
#include "Raw.generated.h"
UCLASS()
)doc";
/*
#include "Comment.generated.h"
GENERATED_BODY()
*/
class TROPHYRC_API Plain {
public:
	UPROPERTY(EditAnywhere)
	int Value;
};
int after();
`;
	await writeFile(join(host.directory, "not-unreal.cpp"), source);
	const result = await host.index("not-unreal.cpp");
	assert.notEqual(result.isError, true);
	assert.match(text(result), /class TROPHYRC_API Plain \[9-13\]/);
	assert.match(text(result), /Tree-sitter warnings/);
	assert.doesNotMatch(text(result), /^\s+int Value;/m);
});

test("detects a generated-body marker after an initial BOM", async (t) => {
	const host = await createHost();
	t.after(() => host.close());
	await writeFile(join(host.directory, "bom-body.h"), "\uFEFFclass AThing\r\n{\r\n\tGENERATED_BODY()\r\npublic:\r\n\tint Value;\r\n};\r\nint after();\r\n");
	const result = await host.index("bom-body.h");
	assert.notEqual(result.isError, true);
	assert.equal(text(result), `Types
  class AThing [1-6]
    int Value; [5]

Functions
  int after(); [7]
`);
});

test("only blanks empty generated-body macros and warns about nonempty forms", async (t) => {
	const host = await createHost();
	t.after(() => host.close());
	const macros = [
		"GENERATED_BODY",
		"GENERATED_UCLASS_BODY",
		"GENERATED_USTRUCT_BODY",
		"GENERATED_UINTERFACE_BODY",
		"GENERATED_IINTERFACE_BODY",
	];
	for (const macro of macros) {
		for (const args of ["", "Unknown"]) {
			const name = `${macro}-${args || "empty"}.h`;
			await writeFile(join(host.directory, name), `#include "Thing.generated.h"\nclass AThing {\n\t${macro}(${args})\n\tint Value;\n};\nint After();\n`);
			const result = await host.index(name);
			assert.notEqual(result.isError, true);
			const output = text(result);
			assert.match(output, /class AThing \[2-5\]/, name);
			assert.match(output, /int Value; \[4\]/, name);
			assert.match(output, /int After\(\); \[6\]/, name);
			assert.doesNotMatch(output, /GENERATED_/, name);
			if (args) assert.match(output, /C\+\+ omitted uncertain construct \[3\]/, name);
			else assert.doesNotMatch(output, /Tree-sitter warnings/, name);
		}
	}
});

test("warns about unknown Unreal macros without guessing their declaration kind", async (t) => {
	const host = await createHost();
	t.after(() => host.close());
	await writeFile(join(host.directory, "unknown.cpp"), `UCLASS()
class AThing
{
	GENERATED_BODY()
public:
	UNKNOWN_MACRO(One, (Two))
	float Value;
	UFUNCTION(BlueprintCallable)
	void Run();
};
int after();
`);
	const result = await host.index("unknown.cpp");
	assert.notEqual(result.isError, true);
	assert.equal(text(result), `Tree-sitter warnings (index may be incomplete; not compiler diagnostics):
  C++ syntax recovery [6]
  C++ omitted uncertain construct [6]

Types
  class AThing [2-10]
    float Value; [7]
    void Run(); [9]

Functions
  int after(); [11]
`);
});

test("omits a clean unknown Unreal macro declaration instead of guessing a field", async (t) => {
	const host = await createHost();
	t.after(() => host.close());
	await writeFile(join(host.directory, "unknown-clean.cpp"), `UCLASS()
class AThing
{
	GENERATED_BODY()
public:
	UNKNOWN_MACRO;
	int After;
};
int after();
`);
	const result = await host.index("unknown-clean.cpp");
	assert.notEqual(result.isError, true);
	assert.equal(text(result), `Tree-sitter warnings (index may be incomplete; not compiler diagnostics):
  C++ omitted uncertain construct [6]

Types
  class AThing [2-8]
    int After; [7]

Functions
  int after(); [9]
`);
});

test("warns about an unknown top-level Unreal macro and keeps safe neighbors", async (t) => {
	const host = await createHost();
	t.after(() => host.close());
	await writeFile(join(host.directory, "unknown-top-level.cpp"), `#include "Thing.generated.h"
UNKNOWN_MACRO(One)
int before();
int after();
`);
	const result = await host.index("unknown-top-level.cpp");
	assert.notEqual(result.isError, true);
	assert.equal(text(result), `Tree-sitter warnings (index may be incomplete; not compiler diagnostics):
  C++ syntax recovery [2]
  C++ omitted uncertain construct [2]

Includes
  #include "Thing.generated.h" [1]

Functions
  int before(); [3]
  int after(); [4]
`);
});

test("warns about an unbalanced annotation without guessing recovered declarations", async (t) => {
	const host = await createHost();
	t.after(() => host.close());
	await writeFile(join(host.directory, "unbalanced.cpp"), `#include "Broken.generated.h"
int before();
UCLASS(BlueprintType
class ABroken
{
	GENERATED_BODY()
public:
	UPROPERTY(EditAnywhere)
	float Value;
};
int after();
`);
	const result = await host.index("unbalanced.cpp");
	assert.notEqual(result.isError, true);
	const output = text(result);
	assert.match(output, /omitted uncertain construct \[3(?:-\d+)?\]/i);
	assert.match(output, /#include "Broken\.generated\.h" \[1\]/);
	assert.match(output, /int before\(\); \[2\]/);
	assert.doesNotMatch(output, /^\s+(?:class ABroken|float Value|int after)/m);
});

test("preserves Unreal source text and locations for BOM, CRLF, Unicode, and non-BMP input", async (t) => {
	const host = await createHost();
	t.after(() => host.close());
	const source = "\uFEFF#include \"CoreMinimal.h\"\r\n#include \"Café.generated.h\"\r\nUCLASS(Meta = (ToolTip = \"😀\"))\r\nclass ACafé : public AActor\r\n{\r\n\tGENERATED_BODY()\r\npublic:\r\n\tUPROPERTY(EditAnywhere)\r\n\tfloat naïve;\r\n\tUFUNCTION(BlueprintCallable, Meta = (ToolTip = \"😀\"))\r\n\tconst char *Label(const char *Text = \"😀\") const;\r\n};\r\nint after();\r\n";
	await writeFile(join(host.directory, "unicode-unreal.h"), source);
	const result = await host.index("unicode-unreal.h");
	assert.notEqual(result.isError, true);
	assert.equal(text(result), `Includes
  #include "CoreMinimal.h" [1]
  #include "Café.generated.h" [2]

Types
  class ACafé : public AActor [4-12]
    float naïve; [9]
    const char *Label(const char *Text = "😀") const; [11]

Functions
  int after(); [13]
`);
});

test("returns located warnings and a partial index for an Unreal header", async (t) => {
	const host = await createHost();
	t.after(() => host.close());
	await writeFile(join(host.directory, "unreal.h"), `#pragma once
#include "CoreMinimal.h"
UCLASS()
class TROPHYRC_API AVehiclePart : public AActor
{
	GENERATED_BODY()
public:
	UPROPERTY(EditAnywhere)
	TObjectPtr<USceneComponent> Root;
	void RequestReset(const TOptional<FTransform>& Transform = { 1 });
};
int valid();
`);
	const result = await host.index("unreal.h");
	assert.notEqual(result.isError, true);
	assert.match(text(result), /^Tree-sitter warnings \(index may be incomplete; not compiler diagnostics\):/);
	assert.match(text(result), /C\+\+ syntax recovery \[\d+(?:-\d+)?\]/);
	assert.match(text(result), /#include "CoreMinimal\.h" \[2\]/);
	assert.match(text(result), /int valid\(\); \[12\]/);
	assert.doesNotMatch(text(result), /Unable to index|syntax error/);
});

test("retains Unreal methods with empty-brace default arguments through the registered tool", async (t) => {
	const host = await createHost();
	t.after(() => host.close());
	await writeFile(join(host.directory, "empty-brace-default.h"), `#include "Thing.generated.h"
UCLASS()
class AThing : public AActor
{
	GENERATED_BODY()
public:
	UPROPERTY(EditAnywhere)
	int Value;
	UFUNCTION(BlueprintCallable)
	void RequestReset(const TOptional<FTransform>& Transform = {});
	void After();
};
int valid();
`);
	const result = await host.index("empty-brace-default.h");
	assert.notEqual(result.isError, true);
	assert.equal(text(result), `Includes
  #include "Thing.generated.h" [1]

Types
  class AThing : public AActor [3-12]
    int Value; [8]
    void RequestReset(const TOptional<FTransform>& Transform = {}); [10]
    void After(); [11]

Functions
  int valid(); [13]
`);
});

test("scopes empty-brace recovery without rewriting unrelated initializers", async (t) => {
	const host = await createHost();
	t.after(() => host.close());
	await writeFile(join(host.directory, "scoped-empty-brace.h"), `#include "Thing.generated.h"
UCLASS()
class AThing
{
	GENERATED_BODY()
public:
	int Empty{};
	int Values[2] = { 1, 2 };
	void Keep(const T& Value = {});
	void Uncertain(const T& Value = { 1 });
	void After();
};
int valid();
`);
	const result = await host.index("scoped-empty-brace.h");
	assert.notEqual(result.isError, true);
	assert.equal(text(result), `Tree-sitter warnings (index may be incomplete; not compiler diagnostics):
  C++ syntax recovery [10]
  C++ omitted uncertain construct [10]

Includes
  #include "Thing.generated.h" [1]

Types
  class AThing [3-12]
    int Empty{}; [7]
    int Values[2] = { 1, 2 }; [8]
    void Keep(const T& Value = {}); [9]
    void After(); [11]

Functions
  int valid(); [13]
`);
});

test("preserves original source text and locations for Unicode and CRLF input", async (t) => {
	const host = await createHost();
	t.after(() => host.close());
	const fixtures = [
		{
			path: "unicode.cpp",
			source: "\uFEFF#include <vector>\r\n/* 😀 */ namespace demo {\r\nclass Café {\r\npublic:\r\n\tint naïve;\r\n\tconst char *label(const char *text = \"😀\") const { return text; }\r\n};\r\nint after();\r\n}\r\n",
			expected: `Includes
  #include <vector> [1]

Namespaces
  namespace demo [2-9]
    class Café [3-7]
      int naïve; [5]
      const char *label(const char *text = "😀") const [6]
    int after(); [8]
`,
		},
		{
			path: "unicode.c",
			source: "\uFEFF#include <stdio.h>\r\n#define LABEL \"😀\"\r\n/* 😀 */ typedef struct Café {\r\n\tint naïve;\r\n} Café;\r\nint after(void);\r\n",
			expected: `Includes
  #include <stdio.h> [1]

Macros
  #define LABEL "😀" [2]

Types
  typedef struct Café Café; [3-5]
    int naïve; [4]

Functions
  int after(void); [6]
`,
		},
		{
			path: "unicode.rs",
			source: "\uFEFF/* 😀 */ pub const LABEL: &str = \"😀\";\r\npub struct Café {\r\n\tpub value: u32,\r\n}\r\npub fn after() -> u32 { 1 }\r\n",
			expected: `Constants
  pub const LABEL: &str = "😀"; [1]

Types
  pub struct Café [2-4]
    pub value: u32 [3]

Functions
  pub fn after() -> u32 [5]
`,
		},
	];
	for (const fixture of fixtures) {
		await writeFile(join(host.directory, fixture.path), fixture.source);
		const result = await host.index(fixture.path);
		assert.notEqual(result.isError, true);
		assert.equal(text(result), fixture.expected, fixture.path);
	}
});

test("indexes Rust imports and functions through the registered tool", async (t) => {
	const host = await createHost();
	t.after(() => host.close());
	await writeFile(join(host.directory, "functions.rs"), `use std::collections::HashMap;
use crate::model::{Point, Shape};

pub fn translate(point: &Point, dx: f64) -> Point {
	Point { x: point.x + dx, y: point.y }
}
`);
	const result = await host.index("functions.rs");
	assert.notEqual(result.isError, true);
	assert.equal(text(result), `Includes
  use std::collections::HashMap; [1]
  use crate::model::{Point, Shape}; [2]

Functions
  pub fn translate(point: &Point, dx: f64) -> Point [4-6]
`);
	assert.doesNotMatch(text(result), /Point \{ x:/);
});

test("indexes Rust constants, aliases, structs, and enums", async (t) => {
	const host = await createHost();
	t.after(() => host.close());
	await writeFile(join(host.directory, "types.rs"), `pub const MAX_POINTS: usize = 16;
static mut COUNT: usize = 0;
pub type PointResult = Result<Point, Error>;

pub struct Point {
	pub x: f64,
	pub y: f64,
}

pub struct Pair(pub f64, pub f64);

pub enum Shape {
	Circle(f64),
	Rectangle { width: f64, height: f64 },
	Empty,
}
`);
	const result = await host.index("types.rs");
	assert.notEqual(result.isError, true);
	assert.equal(text(result), `Constants
  pub const MAX_POINTS: usize = 16; [1]
  static mut COUNT: usize = 0; [2]

Types
  pub type PointResult = Result<Point, Error>; [3]
  pub struct Point [5-8]
    pub x: f64 [6]
    pub y: f64 [7]
  pub struct Pair(pub f64, pub f64); [10]
  pub enum Shape [12-16]
    Circle(f64) [13]
    Rectangle { width: f64, height: f64 } [14]
    Empty [15]
`);
});

test("indexes nested Rust modules and their declarations", async (t) => {
	const host = await createHost();
	t.after(() => host.close());
	await writeFile(join(host.directory, "modules.rs"), `pub mod geometry {
	use std::f64::consts::PI;
	pub const SCALE: f64 = 2.0;
	pub struct Point {
		pub x: f64,
		pub y: f64,
	}
	pub fn circumference(radius: f64) -> f64 {
		2.0 * PI * radius
	}
	pub mod nested {
		pub type Scalar = f64;
	}
}
`);
	const result = await host.index("modules.rs");
	assert.notEqual(result.isError, true);
	assert.equal(text(result), `Modules
  pub mod geometry [1-14]
    use std::f64::consts::PI; [2]
    pub const SCALE: f64 = 2.0; [3]
    pub struct Point [4-7]
      pub x: f64 [5]
      pub y: f64 [6]
    pub fn circumference(radius: f64) -> f64 [8-10]
    pub mod nested [11-13]
      pub type Scalar = f64; [12]
`);
	assert.doesNotMatch(text(result), /2\.0 \* PI \* radius/);
});

test("indexes Rust traits, impl blocks, and their members", async (t) => {
	const host = await createHost();
	t.after(() => host.close());
	await writeFile(join(host.directory, "traits.rs"), `pub trait Shape {
	type Output;
	const NAME: &'static str;
	fn area(&self) -> f64;
	fn describe(&self) -> String {
		format!("{}: {}", Self::NAME, self.area())
	}
}

impl Shape for Point {
	type Output = f64;
	const NAME: &'static str = "point";
	fn area(&self) -> f64 {
		self.x * self.y
	}
}

impl Point {
	pub fn new(x: f64, y: f64) -> Self {
		Self { x, y }
	}
}
`);
	const result = await host.index("traits.rs");
	assert.notEqual(result.isError, true);
	assert.equal(text(result), `Types
  pub trait Shape [1-8]
    type Output; [2]
    const NAME: &'static str; [3]
    fn area(&self) -> f64; [4]
    fn describe(&self) -> String [5-7]
  impl Shape for Point [10-16]
    type Output = f64; [11]
    const NAME: &'static str = "point"; [12]
    fn area(&self) -> f64 [13-15]
  impl Point [18-22]
    pub fn new(x: f64, y: f64) -> Self [19-21]
`);
	assert.doesNotMatch(text(result), /format!|self\.x \* self\.y|Self \{ x, y \}/);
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
	await writeFile(join(host.directory, "empty.rs"), "");
	await writeFile(join(host.directory, "comments.rs"), "// comment only\n/* and another */\n");
	assert.equal(text(await host.index("empty.c")), "(empty index)");
	assert.equal(text(await host.index("comments.h")), "(empty index)");
	assert.equal(text(await host.index("empty.rs")), "(empty index)");
	assert.equal(text(await host.index("comments.rs")), "(empty index)");
});

test("returns a partial C++ index with located Tree-sitter warnings", async (t) => {
	const host = await createHost();
	t.after(() => host.close());
	await writeFile(join(host.directory, "broken.cpp"), "int valid();\nclass Broken {\n");
	const result = await host.index("broken.cpp");
	assert.notEqual(result.isError, true);
	assert.match(text(result), /^Tree-sitter warnings \(index may be incomplete; not compiler diagnostics\):\n  C\+\+ syntax recovery \[2\]/);
	assert.match(text(result), /Functions\n  int valid\(\); \[1\]/);
	assert.doesNotMatch(text(result), /C\+\+ syntax error/);
});

test("recovers C and Rust indexes but preserves file and type errors", async (t) => {
	const host = await createHost();
	t.after(() => host.close());
	await writeFile(join(host.directory, "broken.c"), "int valid(void);\nint broken( {\n");
	await writeFile(join(host.directory, "broken.rs"), "fn valid() {}\nfn broken( {\n");
	await writeFile(join(host.directory, "notes.txt"), "int valid;\n");
	for (const [path, label] of [["broken.c", "C"], ["broken.rs", "Rust"]]) {
		const result = await host.index(path);
		assert.notEqual(result.isError, true);
		assert.match(text(result), new RegExp(`  ${label} syntax recovery \\[2\\]`));
		assert.match(text(result), /valid/);
		assert.doesNotMatch(text(result), new RegExp(`${label} syntax error`));
	}
	for (const [path, message] of [
		["missing.c", /Unable to index missing\.c:/],
		["notes.txt", /^Unsupported file type: notes\.txt$/],
	]) {
		const result = await host.index(path);
		assert.equal(result.isError, true);
		assert.match(text(result), message);
		assert.doesNotMatch(text(result), /Includes|Macros|Constants|Modules|Types|Functions|valid/);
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

test("bounds distinct recovery warnings without crowding out the index", async (t) => {
	const host = await createHost();
	t.after(() => host.close());
	const damaged = Array.from({ length: 1200 }, (_, i) => `UNKNOWN_MACRO_${i}(One)`).join("\n");
	await writeFile(join(host.directory, "many-warnings.cpp"), `#include "Recovery.generated.h"\n${damaged}\nint keep();\n`);
	const result = await host.index("many-warnings.cpp");
	assert.notEqual(result.isError, true);
	const output = text(result);
	assert.equal(Buffer.byteLength(output) <= 32768, true);
	assert.equal(output.split("\n").length <= 1000, true);
	assert.match(output, /C\+\+ omitted uncertain construct \[2\]/);
	assert.match(output, /C\+\+ omitted uncertain construct \[1201\]/);
	assert.match(output, /\d+ more (?:recovery|omission) warnings omitted/);
	assert.match(output, /Functions\n  int keep\(\); \[1202\]/);
	assert.doesNotMatch(output, /\[index truncated\]/);
});

test("reserves index space when warnings and a large index both exceed the budget", async (t) => {
	const host = await createHost();
	t.after(() => host.close());
	const damaged = Array.from({ length: 1200 }, (_, i) => `UNKNOWN_MACRO_${i}(One)`).join("\n");
	const safe = Array.from({ length: 900 }, (_, i) => `int ${"x".repeat(80)}_${i}();`).join("\n");
	await writeFile(join(host.directory, "large-index-and-warnings.cpp"), `#include "Recovery.generated.h"\n${damaged}\n${safe}\n`);
	const result = await host.index("large-index-and-warnings.cpp");
	assert.notEqual(result.isError, true);
	const output = text(result);
	assert.equal(Buffer.byteLength(output) <= 32768, true);
	assert.equal(output.split("\n").length <= 1000, true);
	assert.match(output, /^Tree-sitter warnings/);
	assert.match(output, /C\+\+ omitted uncertain construct \[2\]/);
	assert.match(output, /\d+ more recovery warnings omitted/);
	assert.match(output, /Functions\n  int x+/);
	assert.match(output, /\.\.\. \[index truncated\] \.\.\.\n$/);
});

test("omits only damaged nested Unreal declarations and retains safe neighbors", async (t) => {
	const host = await createHost();
	t.after(() => host.close());
	await writeFile(join(host.directory, "nested-recovery.cpp"), `#include "Recovery.generated.h"
class AOuter {
	class AInner {
		UNKNOWN_MACRO(One)
		int InnerNeighbor;
		int InnerAfter;
	};
	int OuterAfter;
};
int after();
`);
	const result = await host.index("nested-recovery.cpp");
	assert.notEqual(result.isError, true);
	const output = text(result);
	assert.match(output, /C\+\+ omitted uncertain construct \[4\]/);
	assert.match(output, /class AOuter \[2-9\]/);
	assert.match(output, /class AInner \[3-7\]/);
	assert.match(output, /int InnerNeighbor; \[5\]/);
	assert.match(output, /int InnerAfter; \[6\]/);
	assert.match(output, /int OuterAfter; \[8\]/);
	assert.match(output, /int after\(\); \[10\]/);
	assert.doesNotMatch(output, /UNKNOWN_MACRO/);
});

test("omits an ambiguously recovered Unreal enum and retains its safe neighbor", async (t) => {
	const host = await createHost();
	t.after(() => host.close());
	await writeFile(join(host.directory, "enum-recovery.cpp"), `#include "Recovery.generated.h"
UENUM()
enum class EThing : uint8
{
	One,
	UNKNOWN_MACRO(One)
	Two,
	Three
};
int after();
`);
	const result = await host.index("enum-recovery.cpp");
	assert.notEqual(result.isError, true);
	const output = text(result);
	assert.match(output, /C\+\+ omitted uncertain construct \[3(?:-\d+)?\]/);
	assert.match(output, /int after\(\); \[10\]/);
	assert.doesNotMatch(output, /EThing|UNKNOWN_MACRO|^\s+(?:One|Two|Three) \[/m);
});

test("retains clean navigation signatures around unknown macros in inline bodies", async (t) => {
	const host = await createHost();
	t.after(() => host.close());
	await writeFile(join(host.directory, "body-macro.cpp"), `#include "Recovery.generated.h"
class AThing {
public:
	void Run() { UNKNOWN_MACRO(One); }
	int Value;
};
int After();
`);
	const result = await host.index("body-macro.cpp");
	assert.notEqual(result.isError, true);
	const output = text(result);
	assert.match(output, /class AThing \[2-6\]/);
	assert.match(output, /void Run\(\) \[4\]/);
	assert.match(output, /int Value; \[5\]/);
	assert.match(output, /int After\(\); \[7\]/);
	assert.doesNotMatch(output, /omitted uncertain construct \[4/);
});

test("omits damaged inline bodies and exported classes without losing safe neighbors", async (t) => {
	const host = await createHost();
	t.after(() => host.close());
	const fixtures = [
		{
			path: "inline-recovery.cpp",
			source: `#include "Recovery.generated.h"
class AThing {
	void Bad() {
		UNKNOWN_MACRO(One)
	}
	int Field;
	void After() {}
};
int after();
`,
			damaged: /void Bad\(\)/,
			safe: [/class AThing \[2-8\]/, /int Field; \[6\]/, /void After\(\) \[7\]/, /int after\(\); \[9\]/],
			warning: /C\+\+ omitted uncertain construct \[3-5\]/,
		},
		{
			path: "export-class-recovery.cpp",
			source: `#include "Recovery.generated.h"
class API UNKNOWN_MACRO(One) AThing {
	int Field;
};
int after();
`,
			damaged: /AThing|void Bad/,
			safe: [/int after\(\); \[5\]/],
			warning: /C\+\+ omitted uncertain construct \[2-4\]/,
		},
	];
	for (const fixture of fixtures) {
		await writeFile(join(host.directory, fixture.path), fixture.source);
		const result = await host.index(fixture.path);
		assert.notEqual(result.isError, true);
		const output = text(result);
		assert.match(output, fixture.warning, fixture.path);
		assert.doesNotMatch(output, fixture.damaged, fixture.path);
		for (const safe of fixture.safe) assert.match(output, safe, fixture.path);
		assert.doesNotMatch(output, /UNKNOWN_MACRO/, fixture.path);
	}
});

test("omits a declaration attached to a preceding unknown annotation", async (t) => {
	const host = await createHost();
	t.after(() => host.close());
	await writeFile(join(host.directory, "annotation-recovery.cpp"), `#include "Recovery.generated.h"
UCLASS()
UNKNOWN_MACRO(One)
class AThing {
	int Field;
};
int after();
`);
	const result = await host.index("annotation-recovery.cpp");
	assert.notEqual(result.isError, true);
	const output = text(result);
	assert.match(output, /C\+\+ omitted uncertain construct \[3\]/);
	assert.doesNotMatch(output, /AThing|UNKNOWN_MACRO/);
	assert.match(output, /int after\(\); \[7\]/);
});

test("omits declarations recovered after an uncertain template or export macro", async (t) => {
	const host = await createHost();
	t.after(() => host.close());
	const fixtures = [
		{
			path: "template-recovery.cpp",
			source: `#include "Recovery.generated.h"
template <typename T>
UNKNOWN_MACRO(One)
T Bad(T Value) { return Value; }
T After(T Value) { return Value; }
`,
			damaged: "T Bad(T Value)",
			safe: "T After(T Value)",
			warningLine: 3,
		},
		{
			path: "export-recovery.cpp",
			source: `#include "Recovery.generated.h"
API UNKNOWN_MACRO(One) void Bad();
void After();
`,
			damaged: "void Bad()",
			safe: "void After()",
			warningLine: 2,
		},
	];
	for (const fixture of fixtures) {
		await writeFile(join(host.directory, fixture.path), fixture.source);
		const result = await host.index(fixture.path);
		assert.notEqual(result.isError, true);
		const output = text(result);
		assert.match(output, new RegExp(`C\\+\\+ omitted uncertain construct \\[${fixture.warningLine}\\]`), fixture.path);
		assert.match(output, new RegExp(`C\\+\\+ syntax recovery \\[${fixture.warningLine}\\]`), fixture.path);
		assert.doesNotMatch(output, new RegExp(fixture.damaged.replace(/[()]/g, "\\$&")), fixture.path);
		assert.match(output, new RegExp(fixture.safe.replace(/[()]/g, "\\$&")), fixture.path);
		assert.doesNotMatch(output, /UNKNOWN_MACRO/, fixture.path);
	}
});

test("omits same-line declarations attached to unknown Unreal macros", async (t) => {
	const host = await createHost();
	t.after(() => host.close());
	await writeFile(join(host.directory, "same-line-recovery.cpp"), `#include "Recovery.generated.h"
UNKNOWN_MACRO(One) class Bad {};
UNKNOWN_MACRO(One) void Bad();
namespace API UNKNOWN_MACRO(One) Demo { int Inside; }
int Safe();
`);
	const result = await host.index("same-line-recovery.cpp");
	assert.notEqual(result.isError, true);
	const output = text(result);
	assert.match(output, /C\+\+ omitted uncertain construct \[2\]/);
	assert.match(output, /C\+\+ omitted uncertain construct \[3\]/);
	assert.match(output, /C\+\+ omitted uncertain construct \[4\]/);
	assert.match(output, /int Safe\(\); \[5\]/);
	assert.doesNotMatch(output, /class Bad|void Bad|namespace API|int Inside|UNKNOWN_MACRO/);
});

test("retains a semicolon-separated neighbor after an unknown Unreal macro", async (t) => {
	const host = await createHost();
	t.after(() => host.close());
	await writeFile(join(host.directory, "separated-recovery.cpp"), `#include "Recovery.generated.h"
UNKNOWN_MACRO(One); int Safe();
int After();
`);
	const result = await host.index("separated-recovery.cpp");
	assert.notEqual(result.isError, true);
	const output = text(result);
	assert.match(output, /C\+\+ omitted uncertain construct \[2\]/);
	assert.match(output, /int Safe\(\); \[2\]/);
	assert.match(output, /int After\(\); \[3\]/);
	assert.doesNotMatch(output, /UNKNOWN_MACRO/);
});

test("omits only the recovered declaration attached to an uncertain conditional macro", async (t) => {
	const host = await createHost();
	t.after(() => host.close());
	await writeFile(join(host.directory, "conditional-recovery.cpp"), `#include "Recovery.generated.h"
class AThing {
#if PLATFORM_WINDOWS
	UNKNOWN_MACRO(One)
	int Bad;
	int Neighbor;
#else
	int Good;
#endif
	int After;
};
int after();
`);
	const result = await host.index("conditional-recovery.cpp");
	assert.notEqual(result.isError, true);
	const output = text(result);
	assert.match(output, /C\+\+ omitted uncertain construct \[4\]/);
	assert.match(output, /C\+\+ conditional branches not evaluated \[3-9\]/);
	assert.doesNotMatch(output, /int Bad;/);
	assert.match(output, /int Neighbor; \[6\]/);
	assert.match(output, /int Good; \[8\]/);
	assert.match(output, /int After; \[10\]/);
	assert.match(output, /int after\(\); \[12\]/);
	assert.doesNotMatch(output, /UNKNOWN_MACRO/);
});

test("retains Unreal template, nested type, namespace, and inline method navigation", async (t) => {
	const host = await createHost();
	t.after(() => host.close());
	await writeFile(join(host.directory, "template-context.cpp"), `#include "Templates.generated.h"
template <typename T, int N = 4>
class AArray {
public:
	using Element = T;
	template <typename U>
	struct Converter {
		U Convert(T Value) const { return static_cast<U>(Value); }
	};
protected:
	T Items[N];
};
namespace outer {
namespace inner {
template <typename T>
T Identity(T Value) { return Value; }
}
}
`);
	const result = await host.index("template-context.cpp");
	assert.notEqual(result.isError, true);
	assert.equal(text(result), `Includes
  #include "Templates.generated.h" [1]

Types
  template <typename T, int N = 4> class AArray [2-12]
    using Element = T; [5]
    template <typename U> struct Converter [6-9]
      U Convert(T Value) const [8]
    T Items[N]; [11]

Namespaces
  namespace outer [13-18]
    namespace inner [14-17]
      template <typename T> T Identity(T Value) [15-16]
`);
	assert.doesNotMatch(text(result), /return |static_cast|public:|protected:/);
});

test("retains Unreal declarations in nested conditional contexts without evaluating branches", async (t) => {
	const host = await createHost();
	t.after(() => host.close());
	await writeFile(join(host.directory, "conditional-context.cpp"), `#include "Context.generated.h"
class AContext {
public:
#if PLATFORM_WINDOWS
	int WindowsValue;
#else
	int OtherValue;
#endif
	void Run() { return; }
};
namespace outer {
#if FEATURE_ENABLED
	struct FInside {
		int Value;
	};
#endif
}
int after();
`);
	const result = await host.index("conditional-context.cpp");
	assert.notEqual(result.isError, true);
	assert.equal(text(result), `Tree-sitter warnings (index may be incomplete; not compiler diagnostics):
  C++ conditional branches not evaluated [4-8]
  C++ conditional branches not evaluated [12-16]

Includes
  #include "Context.generated.h" [1]

Types
  class AContext [2-10]
    int WindowsValue; [5]
    int OtherValue; [7]
    void Run() [9]

Namespaces
  namespace outer [11-17]
    struct FInside [13-15]
      int Value; [14]

Functions
  int after(); [18]
`);
	assert.doesNotMatch(text(result), /return;|public:|#if|#else|#endif/);
});
