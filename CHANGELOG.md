# Changelog

**English** · [简体中文](./zh/CHANGELOG.md)

## v0.0.8 2026-12-11 TOML language server startup fix

### Fixed

- TOML: formatting, completion, hover and schema validation work again. In 0.0.7 the language server exited a few seconds after every start and kept restarting, so none of them was available; updating restores them without any setting change.

## v0.0.7 2026-11-30 More reliable language tools

### Fixed

- Language servers start and stop more reliably as the active editor and workspace change.
- Python debug activation, TOML highlighting and ANSI terminal log rendering handle more input cases safely.

## v0.0.6 2026-11-11 TOML crash fixes and settings clarity

**Changed**:

- Settings: the `langToolkit.taplo` description now states that leaving it empty applies no overrides — the TOML language server then uses its own defaults. No behaviour change.
- Packaging: `npm run check` now verifies that every configuration key declares a default, and that object, nested and snippet defaults stay consistent with the manifest.

**Fixed**:

- TOML: schemas from the SchemaStore catalog are matched by file name again, for example for `pyproject.toml`. The bundled Taplo rejected the current catalog and logged `data did not match any variant of untagged enum SchemaCatalog`.
- TOML: completions in files whose schema wraps a reference in `allOf`, such as the Codex `config.toml` schema, no longer crash the language server with `Maximum call stack size exceeded`.
- TOML: after a crash the language server now restarts after 5 seconds instead of giving up after five crashes in three minutes; repeated crashes double the wait, up to 2 minutes. Taplo still crashes on completions in some incomplete headers such as `[]` ([troubleshooting](./docs/troubleshooting.md#yaml-and-toml)).

## v0.0.5 2026-11-05 YAML formatting and ANSI preview fixes

**Fixed**:

- YAML: formatting is now enabled by default when this extension is installed on its own; an explicit `yaml.format.enable: false` still disables it.
- YAML and TOML: restarting or disabling language servers during startup no longer leaves duplicate server instances running, and restarts release their file watchers.
- ANSI: 256-colour output now uses the xterm colour cube and greyscale values, fixing colours that differed from the terminal.
- ANSI: previews keep updating during continuous log output and after the source file changes language mode. Updates are combined into 300 ms windows for each source file; editing unrelated documents no longer reparses visible ANSI files.

## v0.0.4 2026-10-16 Rewritten docs

**Changed**:

- Docs: the README is now a short overview; schemas, ANSI, Python debugging, network access and troubleshooting each have their own page under [docs](./docs/README.md), and the Chinese pages now live under `zh/`.

## v0.0.3 2026-10-13 Python debugging for uv projects

**Added**:

- Python debugging for uv projects, without the Microsoft Python extensions: press F5 in a `.py` file, or use the _Python (uv)_ `launch.json` templates ([guide](./docs/python-debugging.md#debug-the-current-file)).

**Changed**:

- The YAML and TOML language servers now start when the first YAML or TOML file is opened, instead of whenever the extension activates — opening an ANSI file or starting a Python debug session no longer launches them.

## v0.0.2 2026-10-12 ANSI and TOML fixes

**Fixed**:

- ANSI: SGR 21 now renders as double underline, matching xterm and the VS Code terminal, instead of turning bold off. The colon form `4:n` is also recognised (`4:2` double, `4:0` off, other styles drawn as a single underline); other colon sub-parameters are hidden as escape sequences instead of showing up as text.
- ANSI: when a document used more than 512 style combinations, evicting old decoration types could dispose ones that were still on screen, so colours silently disappeared. Types used by any visible editor are no longer evicted; the cap is now soft.
- TOML grammar update: after the extension was upgraded, the bundled grammar replaced the updated one, but the stored ETag kept getting `304 Not Modified`, so the update was never downloaded again. The ETag is now sent only when the grammar on disk matches the content it was stored for.
- ANSI: underline colour (SGR `58;5;n`, `58;2;r;g;b` and the colon forms `58:5:n`, `58:2::r:g:b`) is now rendered, and `59` resets it. Previously `58` left its colour parameters in place, so `4;58;2;255;0;0` lost the underline (the trailing `0` reset every style) and `58;5;n` turned on blinking.
- ANSI: underline or double underline combined with strikethrough no longer drops all text decorations; the CSS value was assembled in an order the browser rejects.
- TOML: diagnostics now name their source `TOML`, matching the `YAML` source on YAML diagnostics, instead of the upstream extension name `Even Better TOML`.
- Packaging: stale yaml-language-server language bundles removed upstream are no longer left in `l10n/yaml-language-server/` and shipped.

**Other**:

- Docs: the README now shows a screenshot of each feature. The images are loaded from GitHub when the page is viewed and are not packaged into the extension.

## v0.0.1 2026-08-07

Initial release.

**YAML** — bundles [yaml-language-server](https://github.com/redhat-developer/yaml-language-server) 1.24.0:

- JSON Schema validation (draft-04 / 07 / 2019-09 / 2020-12), unused anchor detection, flow-style rules, mapping key order
- Schema discovery: modelines, an inline `$schema` property, the `yaml.schemas` setting, and the SchemaStore catalog
- Completion, hover, document symbols, folding, go-to-definition for anchors, rename, document links, selection ranges, code actions, code lenses
- Formatting and format-on-type

**TOML** — bundles a WebAssembly build of [Taplo](https://github.com/tamasfe/taplo) 0.7.0:

- Syntax highlighting (TextMate grammar from upstream) with semantic tokens
- JSON Schema validation, completion, hover, document symbols, folding, rename, document links, formatting
- Configured through `.taplo.toml` — the same file the CLI reads — or the `langToolkit.taplo` setting

**ANSI** — parser ported from [vscode-ansi](https://github.com/iliazeus/vscode-ansi):

- Full SGR coverage: 16 colours and their bright variants, 256-colour (`38;5;n`), true colour (`38;2;r;g;b`), plus bold, faint, italic, underline, double underline, strikethrough, overline, inverse and conceal
- Colours map to the `terminal.ansi*` theme palette, so there are no settings to keep in sync
- Non-SGR CSI sequences (cursor moves, line clears) are recognised and dimmed rather than rendered as garbage
- Preview is a virtual document rather than a webview, so search, selection, copy and side-by-side scrolling are native editor behaviour
- Two additions over upstream: 300 ms debounce while typing, and an LRU cap of 512 decoration types so true-colour output cannot allocate host resources without bound

**Other**:

- Both language servers are bundled; the extension depends on **no external CLI tool**. `scripts/check-extra.mjs` turns that promise into a pre-publish gate, checking both the source and the manifest.
- The TOML grammar is checked for updates weekly in the background. Downloaded content must parse as JSON and declare the `source.toml` scope before it is written atomically; an update takes effect after a window reload. Disable with `langToolkit.toml.grammarUpdate.enabled`.
- The icon is built from three parts, one recognisable trait per supported language: `[ ]` with a swatch inside is TOML's `[table]`, the indented rows are key-value structure, and the `>` prompt with multi-coloured rows is terminal output with ANSI colouring. The foreground deliberately avoids a single colour — colouring is what this extension does, so the icon says it with several colours per row.
- UI available in English and 简体中文, following the VS Code display language.
- No telemetry.
- Taplo's WebAssembly is extracted from upstream's inlined base64 into a standalone `out/taplo.wasm` at build time, cutting the compressed size from roughly 9.9 MB to 6.6 MB.
