# index

`index` is a Pi package that registers one read-only tool, also named `index`. It reads one C, C++, or Rust source file and returns a compact structural index built with Tree-sitter. Function bodies are omitted from the displayed declarations, while their source ranges still cover the complete definitions.

The package is distributed from a local directory or Git repository, not published to npm. It has no repository-wide index, cache, watcher, background process, or additional commands or UI.

## Install

For a local checkout, install its dependencies once, then add the package to Pi:

```sh
npm ci
pi install /path/to/pi-index
```

For a Git source, Pi installs the declared runtime dependencies automatically:

```sh
pi install git:github.com/v-kuskov/pi-index
```

Pin a commit or tag by appending `@<ref>`. Local paths are loaded in place; Pi does not install or modify their dependencies. Review package source before installation and grant project trust only when appropriate. Package declarations can be project-local with `pi install --local <source>`.

## Use

Call the tool with one project-relative or absolute source path:

```json
{
  "path": "src/example.cpp"
}
```

A leading `@` is also accepted for consistency with Pi path conventions. The current file contents are read on every call; there is nothing to refresh or invalidate.

Supported extensions are:

- C: `.c`
- C or C++: `.h`, detected from the contents after excluding comments and literals; ambiguous headers default to C
- C++: `.cc`, `.cpp`, `.cxx`, `.hh`, `.hpp`, `.hxx`
- Rust: `.rs`

Header detection is a heuristic, not a complete C/C++ parser.

For example, indexing this C++ file:

```cpp
#include <vector>

namespace demo {
int twice(int value) {
	return value * 2;
}
}

int free_function();
```

returns:

```text
Includes
  #include <vector> [1]

Namespaces
  namespace demo [3-7]
    int twice(int value) [4-6]

Functions
  int free_function(); [9]
```

Sections and declarations have deterministic ordering. Ranges are one-based and inclusive: `[4]` identifies line 4, and `[4-6]` identifies lines 4 through 6. Nested members are indented. Empty and comment-only files return `(empty index)`. Valid constructs that the extractor does not handle are omitted without failing the rest of the index.

Output is capped at **32 KiB (32,768 UTF-8 bytes) or 1,000 lines**, whichever is reached first. Truncated output ends with `... [index truncated] ...` within that cap.

When Tree-sitter recovers from syntax errors, the tool returns a best-effort partial index prefixed by `Tree-sitter warnings` with source locations. These warnings describe parser recovery, not compiler diagnostics; recovered regions may be incomplete or misparsed, so inspect the cited source rather than treating the partial index as complete.

Source is indexed without preprocessing. Platform-specific or Unreal macros can therefore cause recovery warnings and limit extraction even when the project compiles successfully.

Unsupported extensions, file-read failures, and parser or grammar initialization failures return a concise error result with `isError: true`.

## Development

```sh
npm ci
npm test
npm run typecheck
```

The tests invoke the registered tool through a minimal Pi host stand-in and use the real Tree-sitter runtime and grammars.

## License

Copyright (C) 2026 v-kuskov/pi-index contributors

This package is licensed under [AGPL-3.0-only](LICENSE). Runtime dependency notices are in [THIRD_PARTY_NOTICES](THIRD_PARTY_NOTICES).
