# Beautiful Mermaid (Obsidian plugin)

Render `bmermaid` code blocks with [beautiful-mermaid](https://www.npmjs.com/package/beautiful-mermaid) themes, optional mockdown rendering, and nested include directives.

## What this plugin does

- Adds a `bmermaid` code fence processor.
- Supports rendered mode toggle (raw code vs rendered diagrams).
- Supports Mermaid and mockdown rendering modes.
- Supports SVG and ASCII output.
- Supports nested include directives (note, canvas, bases, local graph context).
- Shows in-block diagnostics when includes fail.

## Fence options

Use options after the fence name:

```markdown
```bmermaid --svg --mermaid --no-border
```
```

Supported flags:

- `--svg` or `--ascii`
- `--mermaid` or `--mockdown`
- `--border` / `--with-border`
- `--no-border` / `--blend`

## Nested include syntax

Include directives are Mermaid comments, so they remain syntactically safe in Mermaid source:

```markdown
%% bmermaid-include: <target> %%
```

### 1) Include another note's `bmermaid` block

```markdown
%% bmermaid-include: note:[[Shared Diagram]] %%
```

Optional selectors:

- By block id (`^id`) in target note:

```markdown
%% bmermaid-include: note:[[Shared Diagram#^network]] %%
```

- By 1-based `bmermaid` block index:

```markdown
%% bmermaid-include: note:diagrams/shared.md::2 %%
```

### 2) Include a Canvas reference summary

```markdown
%% bmermaid-include: canvas:Architecture.canvas %%
```

### 3) Include a Bases (`.base`) reference summary

```markdown
%% bmermaid-include: bases:Roadmap.base %%
```

`base:` is accepted as an alias of `bases:`.

### 4) Include local graph context

```markdown
%% bmermaid-include: graph:local %%
```

You can also point it at another note:

```markdown
%% bmermaid-include: graph:[[Some Note]] %%
```

## Nested include behavior

- Includes are resolved recursively.
- Cycles are detected and reported.
- Maximum recursion depth is configurable in plugin settings.
- Local graph neighbor cap is configurable in plugin settings.
- In Mermaid mode, included diagrams that already declare `graph`/`flowchart` are wrapped as subgraphs when inserted into a host diagram that already has a declaration.

## Diagnostics

When include resolution fails, the plugin keeps rendering what it can and appends a diagnostics panel in the same block (error/warning level, directive, message, depth).

## Development

```bash
npm install
npm run dev
```

Production build:

```bash
npm run build
```

## Manual install

Copy these files into your vault plugin directory:

- `main.js`
- `manifest.json`
- `styles.css`
