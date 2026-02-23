import {
	normalizePath,
	parseLinktext,
	parseYaml,
	TFile,
	type App,
} from "obsidian";
import {
	type DiagramColors,
	renderMermaid,
	renderMermaidAscii,
	THEMES,
} from "beautiful-mermaid";

const FALLBACK_THEME = "tokyo-night";
const MOCKDOWN_FONT_FAMILY = "'JetBrains Mono', var(--font-monospace), monospace";
const MOCKDOWN_FONT_SIZE = 14;
const MOCKDOWN_FALLBACK_CELL_WIDTH = 8.4;
const MOCKDOWN_FALLBACK_CELL_HEIGHT = 18.2;
const MAX_CANVAS_NODES = 80;
const MAX_CANVAS_EDGES = 140;
const MAX_BASE_SUMMARY_LINES = 8;
const DEFAULT_GRAPH_NEIGHBOR_LIMIT = 8;

// We intentionally reuse Mermaid comment syntax for directives so unresolved lines stay valid Mermaid.
// Syntax: %% bmermaid-include: <note|canvas|bases|graph>:<target> %%
const INCLUDE_DIRECTIVE_REGEX =
	/^\s*%%\s*bmermaid-include(?::|\s+)(.+?)\s*%%\s*$/i;

export interface MermaidRenderConfig {
	defaultTheme: string;
	lightTheme: string;
	darkTheme: string;
	followObsidianTheme: boolean;
	transparentBackground: boolean;
	fontFamily: string;
	maxIncludeDepth: number;
	localGraphNeighborLimit: number;
}

export interface MermaidRenderContext {
	sourcePath: string;
}

export type FenceRenderer = "mermaid" | "mockdown";

export interface MermaidFenceOptions {
	output: "svg" | "ascii";
	borderless: boolean;
	renderer: FenceRenderer;
}

type ConfigProvider = () => MermaidRenderConfig;
type IncludeKind = "note" | "canvas" | "bases" | "graph";

interface MockdownRenderMetrics {
	cellWidth: number;
	cellHeight: number;
	fontFamily: string;
	fontSize: number;
	textColor: string;
}

interface MockdownTextRun {
	startCol: number;
	text: string;
	length: number;
}

interface IncludeDirective {
	raw: string;
	payload: string;
	kind: IncludeKind;
	target: string;
	index?: number;
}

interface IncludeDiagnostic {
	level: "warning" | "error";
	directive: string;
	message: string;
	depth: number;
}

interface IncludeResolution {
	source: string;
	diagnostics: IncludeDiagnostic[];
}

interface IncludeTraversalState {
	depth: number;
	lineage: string[];
}

interface BmermaidFenceMatch {
	body: string;
	blockId: string | null;
}

interface ResolvedReference {
	file: TFile | null;
	subpath: string;
	normalizedReference: string;
}

interface CanvasNodeData {
	id?: string;
	type?: string;
	text?: string;
	file?: string;
	url?: string;
	label?: string;
}

interface CanvasEdgeData {
	fromNode?: string;
	toNode?: string;
	label?: string;
}

interface CanvasData {
	nodes?: CanvasNodeData[];
	edges?: CanvasEdgeData[];
}

interface LocalGraphNeighbor {
	path: string;
	label: string;
	count: number;
}

interface LocalGraphSnapshot {
	rootPath: string;
	rootLabel: string;
	outgoing: LocalGraphNeighbor[];
	incoming: LocalGraphNeighbor[];
}

function normalizeThemeName(themeName: string): string {
	return THEMES[themeName] ? themeName : FALLBACK_THEME;
}

function resolveThemeName(config: MermaidRenderConfig): string {
	if (!config.followObsidianTheme) {
		return normalizeThemeName(config.defaultTheme);
	}

	const isDarkTheme = document.body.classList.contains("theme-dark");
	return normalizeThemeName(isDarkTheme ? config.darkTheme : config.lightTheme);
}

function resolveThemeColors(config: MermaidRenderConfig): DiagramColors {
	const themeName = resolveThemeName(config);
	const theme = THEMES[themeName];
	return theme ?? THEMES[FALLBACK_THEME] ?? { bg: "#1a1b26", fg: "#a9b1d6" };
}

function escapeXml(value: string): string {
	return value
		.replace(/&/g, "&amp;")
		.replace(/</g, "&lt;")
		.replace(/>/g, "&gt;")
		.replace(/"/g, "&quot;");
}

function escapeMermaidLabel(value: string): string {
	return value
		.replace(/\\/g, "\\\\")
		.replace(/"/g, '\\"')
		.replace(/\r\n?/g, "\n")
		.replace(/\n/g, "<br/>");
}

function normalizeMockdownRows(source: string): string[][] {
	return source
		.replace(/\r\n?/g, "\n")
		.split("\n")
		.map((line) => Array.from(line.replace(/\t/g, "    ")));
}

function collectMockdownBounds(rows: string[][]): { maxRow: number; maxCol: number } {
	let maxRow = -1;
	let maxCol = -1;

	for (let row = 0; row < rows.length; row++) {
		const chars = rows[row] ?? [];
		for (let col = 0; col < chars.length; col++) {
			if (chars[col] === " ") {
				continue;
			}

			maxRow = Math.max(maxRow, row);
			maxCol = Math.max(maxCol, col);
		}
	}

	return { maxRow, maxCol };
}

function collectMockdownRuns(rowChars: string[], maxCol: number): MockdownTextRun[] {
	const runs: MockdownTextRun[] = [];
	let currentRun: MockdownTextRun | null = null;

	for (let col = 0; col <= maxCol; col++) {
		const char = rowChars[col] ?? " ";
		if (char === " ") {
			if (currentRun) {
				runs.push(currentRun);
				currentRun = null;
			}
			continue;
		}

		if (!currentRun) {
			currentRun = {
				startCol: col,
				text: char,
				length: 1,
			};
			continue;
		}

		currentRun.text += char;
		currentRun.length += 1;
	}

	if (currentRun) {
		runs.push(currentRun);
	}

	return runs;
}

function stripOuterQuotes(value: string): string {
	if (
		(value.startsWith('"') && value.endsWith('"')) ||
		(value.startsWith("'") && value.endsWith("'"))
	) {
		return value.slice(1, -1);
	}

	return value;
}

function normalizeIncludeReference(reference: string): string {
	let normalized = stripOuterQuotes(reference.trim());
	if (normalized.startsWith("[[") && normalized.endsWith("]]")) {
		normalized = normalized.slice(2, -2).trim();
	}

	const aliasSeparator = normalized.indexOf("|");
	if (aliasSeparator !== -1) {
		normalized = normalized.slice(0, aliasSeparator).trim();
	}

	return normalized;
}

function splitNoteTargetAndIndex(target: string): { target: string; index?: number } {
	const match = target.match(/^(.*?)(?:::([1-9]\d*))$/);
	if (!match) {
		return { target };
	}

	return {
		target: match[1]?.trim() ?? target,
		index: Number.parseInt(match[2] ?? "", 10),
	};
}

function parseIncludeDirectiveLine(line: string): IncludeDirective | null {
	const match = line.match(INCLUDE_DIRECTIVE_REGEX);
	if (!match) {
		return null;
	}

	const payload = match[1]?.trim() ?? "";
	let kind: IncludeKind = "note";
	let target = payload;

	const typedMatch = payload.match(/^(note|canvas|base|bases|graph)\s*:\s*([\s\S]+)$/i);
	if (typedMatch) {
		const rawKind = (typedMatch[1] ?? "").toLowerCase();
		kind = rawKind === "base" ? "bases" : (rawKind as IncludeKind);
		target = typedMatch[2] ?? "";
	} else if (/^graph$/i.test(payload) || /^local-graph$/i.test(payload)) {
		kind = "graph";
		target = "local";
	}

	target = stripOuterQuotes(target.trim());
	let index: number | undefined;
	if (kind === "note") {
		const splitTarget = splitNoteTargetAndIndex(target);
		target = splitTarget.target;
		index = splitTarget.index;
	}

	return {
		raw: line,
		payload,
		kind,
		target,
		index,
	};
}

function toSafeMermaidId(prefix: string, raw: string): string {
	const normalized = raw
		.replace(/[^A-Za-z0-9]/g, "_")
		.replace(/_+/g, "_")
		.replace(/^_+|_+$/g, "")
		.slice(0, 56);
	return `${prefix}_${normalized || "node"}`;
}

function truncateText(value: string, maxLength: number): string {
	if (value.length <= maxLength) {
		return value;
	}

	if (maxLength <= 3) {
		return value.slice(0, maxLength);
	}

	return `${value.slice(0, maxLength - 3)}...`;
}

function toCompactLine(value: unknown, maxLength = 90): string {
	if (typeof value === "string") {
		return truncateText(value.replace(/\s+/g, " ").trim(), maxLength);
	}

	try {
		const json = JSON.stringify(value);
		if (!json) {
			return "";
		}
		return truncateText(json.replace(/\s+/g, " ").trim(), maxLength);
	} catch {
		return truncateText(String(value), maxLength);
	}
}

function findMermaidDeclarationLine(
	lines: string[]
): { index: number; direction: string } | null {
	for (let i = 0; i < lines.length; i++) {
		const line = lines[i]?.trim() ?? "";
		if (!line || line.startsWith("%%")) {
			continue;
		}

		const match = line.match(/^(?:flowchart|graph)\s+([A-Za-z0-9_-]+)/i);
		if (!match) {
			continue;
		}

		return {
			index: i,
			direction: (match[1] ?? "").toUpperCase(),
		};
	}

	return null;
}

function hasMermaidDiagramDeclaration(source: string): boolean {
	return findMermaidDeclarationLine(source.replace(/\r\n?/g, "\n").split("\n")) !== null;
}

function extractBmermaidFences(markdown: string): BmermaidFenceMatch[] {
	const fences: BmermaidFenceMatch[] = [];
	const fenceRegex = /```bmermaid[^\n]*\n([\s\S]*?)```/gi;
	let match: RegExpExecArray | null;

	while ((match = fenceRegex.exec(markdown)) !== null) {
		const body = (match[1] ?? "").replace(/\r\n?/g, "\n").trim();
		const afterFence = markdown.slice(fenceRegex.lastIndex);
		const blockIdMatch = afterFence.match(/^[ \t]*\n?[ \t]*\^([A-Za-z0-9-]+)\s*(?:\n|$)/);

		fences.push({
			body,
			blockId: blockIdMatch?.[1] ?? null,
		});
	}

	return fences;
}

export class BeautifulMermaidRenderer {
	private readonly app: App;
	private readonly configProvider: ConfigProvider;
	private renderGeneration = 0;
	private readonly asciiObservers = new Map<HTMLElement, ResizeObserver>();

	constructor(app: App, configProvider: ConfigProvider) {
		this.app = app;
		this.configProvider = configProvider;
	}

	async render(
		source: string,
		el: HTMLElement,
		fenceOptions: MermaidFenceOptions,
		renderContext: MermaidRenderContext
	): Promise<void> {
		const baseSource = source.trim();
		const generation = ++this.renderGeneration;
		this.clearAsciiObserver(el);

		el.empty();
		el.addClass("beautiful-mermaid-plugin");
		el.toggleClass("beautiful-mermaid-plugin--borderless", fenceOptions.borderless);

		if (!baseSource.length) {
			el.createDiv({
				cls: "beautiful-mermaid-plugin__error",
				text: "Cannot render an empty Mermaid diagram.",
			});
			return;
		}

		const contentEl = el.createDiv({ cls: "beautiful-mermaid-plugin__content" });
		contentEl.setText("Resolving nested includes...");

		const config = this.configProvider();
		const colors = resolveThemeColors(config);
		const font = config.fontFamily.trim() || "Inter";
		let diagramSource = baseSource;
		let includeDiagnostics: IncludeDiagnostic[] = [];
		const appendDiagnostics = () => {
			if (generation !== this.renderGeneration || !includeDiagnostics.length) {
				return;
			}

			this.renderIncludeDiagnostics(el, includeDiagnostics);
		};

		try {
			const includeResult = await this.resolveNestedIncludes(
				baseSource,
				fenceOptions,
				renderContext,
				{
					depth: 0,
					lineage: [],
				},
				config
			);
			includeDiagnostics = includeResult.diagnostics;
			diagramSource = includeResult.source.trim();
		} catch (error) {
			const message =
				error instanceof Error ? error.message : "Unknown include resolution error.";
			includeDiagnostics = [
				{
					level: "error",
					directive: "internal-include-resolver",
					message,
					depth: 0,
				},
			];
			diagramSource = baseSource;
		}

		if (!diagramSource.length) {
			contentEl.empty();
			const errorEl = contentEl.createDiv({
				cls: "beautiful-mermaid-plugin__error",
			});
			errorEl.createEl("strong", {
				text: "Nested includes resolved to an empty diagram.",
			});
			appendDiagnostics();
			return;
		}

		contentEl.setText("Rendering diagram...");

		try {
			if (fenceOptions.renderer === "mockdown") {
				if (fenceOptions.output === "ascii") {
					if (generation !== this.renderGeneration) {
						return;
					}

					this.renderMockdownAscii(contentEl, diagramSource);
					appendDiagnostics();
					return;
				}

				const svgMarkup = this.renderMockdownSvg(diagramSource, contentEl);
				if (generation !== this.renderGeneration) {
					return;
				}

				contentEl.empty();
				contentEl.innerHTML = svgMarkup;

				const svg = contentEl.querySelector("svg");
				if (!svg) {
					throw new Error("Mockdown renderer returned empty SVG markup.");
				}

				svg.addClass("beautiful-mermaid-plugin__svg");
				svg.addClass("beautiful-mermaid-plugin__mockdown-svg");
				svg.setAttribute("role", "img");
				svg.setAttribute("aria-label", "Mockdown diagram");
				appendDiagnostics();
				return;
			}

			if (fenceOptions.output === "ascii") {
				if (generation !== this.renderGeneration) {
					return;
				}

				contentEl.empty();
				const pre = contentEl.createEl("pre", {
					cls: "beautiful-mermaid-plugin__ascii",
				});
				const code = pre.createEl("code");
				const renderAscii = () => {
					if (generation !== this.renderGeneration) {
						return;
					}

					const text = this.renderAsciiToFit(diagramSource, pre);
					code.setText(text);
				};

				renderAscii();
				const observer = new ResizeObserver(() => renderAscii());
				observer.observe(pre);
				this.asciiObservers.set(el, observer);
				appendDiagnostics();
				return;
			}

			const svgMarkup = await renderMermaid(diagramSource, {
				...colors,
				font,
				transparent: config.transparentBackground || fenceOptions.borderless,
			});

			if (generation !== this.renderGeneration) {
				return;
			}

			contentEl.empty();
			contentEl.innerHTML = svgMarkup;

			const svg = contentEl.querySelector("svg");
			if (!svg) {
				throw new Error("beautiful-mermaid returned empty SVG markup.");
			}

			svg.addClass("beautiful-mermaid-plugin__svg");
			svg.setAttribute("role", "img");
			svg.setAttribute("aria-label", "Mermaid diagram");
			appendDiagnostics();
		} catch (error) {
			if (generation !== this.renderGeneration) {
				return;
			}

			const message =
				error instanceof Error ? error.message : "Unknown rendering error";

			if (fenceOptions.renderer === "mockdown") {
				this.renderMockdownFallback(contentEl, diagramSource, message);
				appendDiagnostics();
				console.error("[beautiful-mermaid-plugin] Mockdown render failed", error);
				return;
			}

			contentEl.empty();
			const errorEl = contentEl.createDiv({
				cls: "beautiful-mermaid-plugin__error",
			});
			errorEl.createEl("strong", {
				text: "beautiful-mermaid failed to render this diagram.",
			});
			errorEl.createEl("pre", {
				cls: "beautiful-mermaid-plugin__source",
				text: diagramSource,
			});
			errorEl.createEl("code", {
				cls: "beautiful-mermaid-plugin__message",
				text: message,
			});
			appendDiagnostics();

			console.error("[beautiful-mermaid-plugin] Mermaid render failed", error);
		}
	}

	private async resolveNestedIncludes(
		source: string,
		fenceOptions: MermaidFenceOptions,
		renderContext: MermaidRenderContext,
		traversal: IncludeTraversalState,
		config: MermaidRenderConfig
	): Promise<IncludeResolution> {
		const lines = source.replace(/\r\n?/g, "\n").split("\n");
		const resolvedLines: string[] = [];
		const diagnostics: IncludeDiagnostic[] = [];
		const hostHasMermaidDeclaration =
			fenceOptions.renderer === "mermaid" && hasMermaidDiagramDeclaration(source);

		for (const line of lines) {
			const directive = parseIncludeDirectiveLine(line);
			if (!directive) {
				resolvedLines.push(line);
				continue;
			}

			const includeResolution = await this.resolveIncludeDirective(
				directive,
				fenceOptions,
				renderContext,
				traversal,
				config,
				hostHasMermaidDeclaration
			);
			diagnostics.push(...includeResolution.diagnostics);

			const includeSource = includeResolution.source.trim();
			if (includeSource.length) {
				resolvedLines.push(includeResolution.source.trimEnd());
			}
		}

		return {
			source: resolvedLines.join("\n"),
			diagnostics,
		};
	}

	private async resolveIncludeDirective(
		directive: IncludeDirective,
		fenceOptions: MermaidFenceOptions,
		renderContext: MermaidRenderContext,
		traversal: IncludeTraversalState,
		config: MermaidRenderConfig,
		hostHasMermaidDeclaration: boolean
	): Promise<IncludeResolution> {
		if (traversal.depth >= Math.max(1, config.maxIncludeDepth)) {
			return {
				source: "",
				diagnostics: [
					this.createIncludeDiagnostic(
						"error",
						directive,
						traversal.depth,
						`Nested include depth limit (${config.maxIncludeDepth}) reached.`
					),
				],
			};
		}

		switch (directive.kind) {
			case "note":
				return this.resolveNoteInclude(
					directive,
					fenceOptions,
					renderContext,
					traversal,
					config,
					hostHasMermaidDeclaration
				);
			case "canvas":
				return this.resolveCanvasInclude(
					directive,
					fenceOptions,
					renderContext,
					traversal
				);
			case "bases":
				return this.resolveBasesInclude(
					directive,
					fenceOptions,
					renderContext,
					traversal
				);
			case "graph":
				return this.resolveGraphInclude(
					directive,
					fenceOptions,
					renderContext,
					traversal,
					config
				);
			default:
				return {
					source: "",
					diagnostics: [
						this.createIncludeDiagnostic(
							"error",
							directive,
							traversal.depth,
							`Unknown include type \"${directive.kind}\".`
						),
					],
				};
		}
	}

	private async resolveNoteInclude(
		directive: IncludeDirective,
		fenceOptions: MermaidFenceOptions,
		renderContext: MermaidRenderContext,
		traversal: IncludeTraversalState,
		config: MermaidRenderConfig,
		hostHasMermaidDeclaration: boolean
	): Promise<IncludeResolution> {
		const diagnostics: IncludeDiagnostic[] = [];
		if (!directive.target.trim()) {
			return {
				source: "",
				diagnostics: [
					this.createIncludeDiagnostic(
						"error",
						directive,
						traversal.depth,
						"Missing note target."
					),
				],
			};
		}

		try {
			const reference = this.resolveFileReference(
				directive.target,
				renderContext.sourcePath,
				[".md"]
			);
			const file = reference.file;
			if (!(file instanceof TFile)) {
				return {
					source: "",
					diagnostics: [
						this.createIncludeDiagnostic(
							"error",
							directive,
							traversal.depth,
							`Could not resolve note reference \"${directive.target}\" from ${renderContext.sourcePath}.`
						),
					],
				};
			}

			if (file.extension.toLowerCase() !== "md") {
				return {
					source: "",
					diagnostics: [
						this.createIncludeDiagnostic(
							"error",
							directive,
							traversal.depth,
							`Resolved file ${file.path} is not a markdown note.`
						),
					],
				};
			}

			const selectionSignature =
				reference.subpath ||
				(directive.index !== undefined ? `index:${directive.index}` : "first");
			const lineageSignature = `note:${file.path}:${selectionSignature}`;
			if (traversal.lineage.includes(lineageSignature)) {
				return {
					source: "",
					diagnostics: [
						this.createIncludeDiagnostic(
							"error",
							directive,
							traversal.depth,
							`Detected cyclic include chain involving ${file.path}.`
						),
					],
				};
			}

			const markdown = await this.app.vault.cachedRead(file);
			const fences = extractBmermaidFences(markdown);
			if (!fences.length) {
				return {
					source: "",
					diagnostics: [
						this.createIncludeDiagnostic(
							"error",
							directive,
							traversal.depth,
							`Note ${file.path} does not contain a bmermaid code block.`
						),
					],
				};
			}

			const selection = this.selectFenceFromNote(
				fences,
				reference.subpath,
				directive.index,
				directive,
				traversal.depth
			);
			diagnostics.push(...selection.diagnostics);
			if (!selection.fence) {
				return {
					source: "",
					diagnostics,
				};
			}

			const nestedResolution = await this.resolveNestedIncludes(
				selection.fence.body,
				fenceOptions,
				{ sourcePath: file.path },
				{
					depth: traversal.depth + 1,
					lineage: [...traversal.lineage, lineageSignature],
				},
				config
			);
			diagnostics.push(...nestedResolution.diagnostics);

			let includeSource = nestedResolution.source.trim();
			if (fenceOptions.renderer === "mermaid" && hostHasMermaidDeclaration) {
				includeSource = this.wrapMermaidIncludeAsSubgraphIfNeeded(
					includeSource,
					`Include: ${file.basename}`,
					lineageSignature
				);
			}

			return {
				source: includeSource,
				diagnostics,
			};
		} catch (error) {
			const message =
				error instanceof Error ? error.message : "Unknown note include error.";
			return {
				source: "",
				diagnostics: [
					...diagnostics,
					this.createIncludeDiagnostic("error", directive, traversal.depth, message),
				],
			};
		}
	}

	private async resolveCanvasInclude(
		directive: IncludeDirective,
		fenceOptions: MermaidFenceOptions,
		renderContext: MermaidRenderContext,
		traversal: IncludeTraversalState
	): Promise<IncludeResolution> {
		if (!directive.target.trim()) {
			return {
				source: "",
				diagnostics: [
					this.createIncludeDiagnostic(
						"error",
						directive,
						traversal.depth,
						"Missing canvas target."
					),
				],
			};
		}

		try {
			const reference = this.resolveFileReference(
				directive.target,
				renderContext.sourcePath,
				[".canvas"]
			);
			const file = reference.file;
			if (!(file instanceof TFile)) {
				return {
					source: "",
					diagnostics: [
						this.createIncludeDiagnostic(
							"error",
							directive,
							traversal.depth,
							`Could not resolve canvas reference \"${directive.target}\".`
						),
					],
				};
			}

			if (file.extension.toLowerCase() !== "canvas") {
				return {
					source: "",
					diagnostics: [
						this.createIncludeDiagnostic(
							"error",
							directive,
							traversal.depth,
							`Resolved file ${file.path} is not a .canvas file.`
						),
					],
				};
			}

			const rawCanvas = await this.app.vault.cachedRead(file);
			const parsed = JSON.parse(rawCanvas) as CanvasData;
			const source =
				fenceOptions.renderer === "mockdown"
					? this.renderCanvasIncludeAsMockdown(parsed, file)
					: this.renderCanvasIncludeAsMermaid(parsed, file, directive);

			return {
				source,
				diagnostics: [],
			};
		} catch (error) {
			const message =
				error instanceof Error ? error.message : "Unknown canvas include error.";
			return {
				source: "",
				diagnostics: [
					this.createIncludeDiagnostic("error", directive, traversal.depth, message),
				],
			};
		}
	}

	private async resolveBasesInclude(
		directive: IncludeDirective,
		fenceOptions: MermaidFenceOptions,
		renderContext: MermaidRenderContext,
		traversal: IncludeTraversalState
	): Promise<IncludeResolution> {
		if (!directive.target.trim()) {
			return {
				source: "",
				diagnostics: [
					this.createIncludeDiagnostic(
						"error",
						directive,
						traversal.depth,
						"Missing .base target."
					),
				],
			};
		}

		try {
			const reference = this.resolveFileReference(
				directive.target,
				renderContext.sourcePath,
				[".base"]
			);
			const file = reference.file;
			if (!(file instanceof TFile)) {
				return {
					source: "",
					diagnostics: [
						this.createIncludeDiagnostic(
							"error",
							directive,
							traversal.depth,
							`Could not resolve .base reference \"${directive.target}\".`
						),
					],
				};
			}

			if (file.extension.toLowerCase() !== "base") {
				return {
					source: "",
					diagnostics: [
						this.createIncludeDiagnostic(
							"error",
							directive,
							traversal.depth,
							`Resolved file ${file.path} is not a .base file.`
						),
					],
				};
			}

			const rawBase = await this.app.vault.cachedRead(file);
			const parsedBase = this.parseBaseConfig(rawBase);
			if (!parsedBase) {
				return {
					source: "",
					diagnostics: [
						this.createIncludeDiagnostic(
							"error",
							directive,
							traversal.depth,
							`Could not parse ${file.path}. Expected JSON or YAML content.`
						),
					],
				};
			}

			const source =
				fenceOptions.renderer === "mockdown"
					? this.renderBaseIncludeAsMockdown(parsedBase, file)
					: this.renderBaseIncludeAsMermaid(parsedBase, file, directive);

			return {
				source,
				diagnostics: [],
			};
		} catch (error) {
			const message =
				error instanceof Error ? error.message : "Unknown .base include error.";
			return {
				source: "",
				diagnostics: [
					this.createIncludeDiagnostic("error", directive, traversal.depth, message),
				],
			};
		}
	}

	private async resolveGraphInclude(
		directive: IncludeDirective,
		fenceOptions: MermaidFenceOptions,
		renderContext: MermaidRenderContext,
		traversal: IncludeTraversalState,
		config: MermaidRenderConfig
	): Promise<IncludeResolution> {
		let rootPath = renderContext.sourcePath;
		const target = directive.target.trim();

		if (target && !/^local$/i.test(target) && !/^current$/i.test(target)) {
			const reference = this.resolveFileReference(target, renderContext.sourcePath, [
				".md",
			]);
			if (!(reference.file instanceof TFile)) {
				return {
					source: "",
					diagnostics: [
						this.createIncludeDiagnostic(
							"error",
							directive,
							traversal.depth,
							`Could not resolve graph target \"${target}\".`
						),
					],
				};
			}

			rootPath = reference.file.path;
		}

		const neighborLimit = Math.max(
			1,
			Number.isFinite(config.localGraphNeighborLimit)
				? Math.floor(config.localGraphNeighborLimit)
				: DEFAULT_GRAPH_NEIGHBOR_LIMIT
		);
		const snapshot = this.buildLocalGraphSnapshot(rootPath, neighborLimit);
		if (!snapshot) {
			return {
				source: "",
				diagnostics: [
					this.createIncludeDiagnostic(
						"error",
						directive,
						traversal.depth,
						`No local graph context is available for ${rootPath}.`
					),
				],
			};
		}

		const source =
			fenceOptions.renderer === "mockdown"
				? this.renderLocalGraphAsMockdown(snapshot)
				: this.renderLocalGraphAsMermaid(snapshot, directive, traversal);

		return {
			source,
			diagnostics: [],
		};
	}

	private resolveFileReference(
		reference: string,
		sourcePath: string,
		preferredExtensions: string[]
	): ResolvedReference {
		const normalizedReference = normalizeIncludeReference(reference);
		if (!normalizedReference) {
			return {
				file: null,
				subpath: "",
				normalizedReference,
			};
		}

		const parsed = parseLinktext(normalizedReference);
		const linkPath = parsed.path || normalizedReference;
		const attempts = this.buildReferenceAttempts(linkPath, preferredExtensions);

		for (const attempt of attempts) {
			const file = this.app.metadataCache.getFirstLinkpathDest(attempt, sourcePath);
			if (file) {
				return {
					file,
					subpath: parsed.subpath,
					normalizedReference,
				};
			}
		}

		for (const attempt of attempts) {
			const abstractFile = this.app.vault.getAbstractFileByPath(normalizePath(attempt));
			if (abstractFile instanceof TFile) {
				return {
					file: abstractFile,
					subpath: parsed.subpath,
					normalizedReference,
				};
			}
		}

		return {
			file: null,
			subpath: parsed.subpath,
			normalizedReference,
		};
	}

	private buildReferenceAttempts(
		linkPath: string,
		preferredExtensions: string[]
	): string[] {
		const attempts = new Set<string>();
		const normalizedLinkPath = normalizePath(linkPath);
		attempts.add(linkPath);
		attempts.add(normalizedLinkPath);

		const hasExtension = /\.[^/.]+$/.test(linkPath);
		if (!hasExtension) {
			for (const extension of preferredExtensions) {
				attempts.add(`${linkPath}${extension}`);
				attempts.add(`${normalizedLinkPath}${extension}`);
			}
		}

		return Array.from(attempts).filter(Boolean);
	}

	private selectFenceFromNote(
		fences: BmermaidFenceMatch[],
		subpath: string,
		index: number | undefined,
		directive: IncludeDirective,
		depth: number
	): { fence: BmermaidFenceMatch | null; diagnostics: IncludeDiagnostic[] } {
		const diagnostics: IncludeDiagnostic[] = [];

		if (subpath.startsWith("#^")) {
			const blockId = subpath.slice(2);
			const match = fences.find((fence) => fence.blockId === blockId);
			if (match) {
				return { fence: match, diagnostics };
			}

			return {
				fence: null,
				diagnostics: [
					this.createIncludeDiagnostic(
						"error",
						directive,
						depth,
						`Could not find bmermaid block with id ^${blockId}.`
					),
				],
			};
		}

		if (subpath.startsWith("#") && !subpath.startsWith("#^")) {
			diagnostics.push(
				this.createIncludeDiagnostic(
					"warning",
					directive,
					depth,
					"Heading subpaths are not supported for bmermaid includes; using index/first block."
				)
			);
		}

		if (index !== undefined) {
			const selected = fences[index - 1];
			if (!selected) {
				return {
					fence: null,
					diagnostics: [
						...diagnostics,
						this.createIncludeDiagnostic(
							"error",
							directive,
							depth,
							`Requested block index ${index}, but only ${fences.length} bmermaid block(s) are available.`
						),
					],
				};
			}

			return { fence: selected, diagnostics };
		}

		return {
			fence: fences[0] ?? null,
			diagnostics,
		};
	}

	private wrapMermaidIncludeAsSubgraphIfNeeded(
		source: string,
		label: string,
		signature: string
	): string {
		const lines = source.replace(/\r\n?/g, "\n").split("\n");
		const declaration = findMermaidDeclarationLine(lines);
		if (!declaration) {
			return source;
		}

		const bodyLines = lines.filter((_, index) => index !== declaration.index);
		const body = bodyLines.join("\n").trim();
		if (!body.length) {
			return "";
		}

		const subgraphId = toSafeMermaidId("BM_INC", signature);
		const wrapped: string[] = [
			`subgraph ${subgraphId}["${escapeMermaidLabel(label)}"]`,
		];
		if (/^(LR|RL|TB|TD|BT)$/i.test(declaration.direction)) {
			wrapped.push(`direction ${declaration.direction}`);
		}
		wrapped.push(body);
		wrapped.push("end");
		return wrapped.join("\n");
	}

	private renderCanvasIncludeAsMermaid(
		canvas: CanvasData,
		file: TFile,
		directive: IncludeDirective
	): string {
		const subgraphId = toSafeMermaidId("BM_CANVAS", `${file.path}:${directive.payload}`);
		const lines: string[] = [
			`subgraph ${subgraphId}["Canvas: ${escapeMermaidLabel(file.basename)}"]`,
			"direction LR",
		];

		const nodes = Array.isArray(canvas.nodes) ? canvas.nodes : [];
		const edges = Array.isArray(canvas.edges) ? canvas.edges : [];
		if (!nodes.length) {
			const emptyNode = `${subgraphId}_empty`;
			lines.push(`${emptyNode}["Canvas is empty"]`);
			lines.push("end");
			return lines.join("\n");
		}

		const limitedNodes = nodes.slice(0, MAX_CANVAS_NODES);
		const nodeIdMap = new Map<string, string>();
		for (let index = 0; index < limitedNodes.length; index++) {
			const node = limitedNodes[index] ?? {};
			const rawId =
				typeof node.id === "string" && node.id.trim().length
					? node.id
					: `node_${index}`;
			const nodeId = `${subgraphId}_n${index}`;
			nodeIdMap.set(rawId, nodeId);

			const label = this.describeCanvasNode(node);
			lines.push(`${nodeId}["${escapeMermaidLabel(label)}"]`);
		}

		if (nodes.length > limitedNodes.length) {
			const overflowId = `${subgraphId}_overflow`;
			lines.push(
				`${overflowId}["${nodes.length - limitedNodes.length} additional canvas node(s) omitted"]`
			);
		}

		const limitedEdges = edges.slice(0, MAX_CANVAS_EDGES);
		for (const edge of limitedEdges) {
			const fromId =
				typeof edge.fromNode === "string" ? nodeIdMap.get(edge.fromNode) : undefined;
			const toId =
				typeof edge.toNode === "string" ? nodeIdMap.get(edge.toNode) : undefined;
			if (!fromId || !toId) {
				continue;
			}

			const label =
				typeof edge.label === "string" && edge.label.trim().length
					? truncateText(edge.label.replace(/\|/g, "/"), 42)
					: "";
			if (label.length) {
				lines.push(`${fromId} -->|${escapeMermaidLabel(label)}| ${toId}`);
			} else {
				lines.push(`${fromId} --> ${toId}`);
			}
		}

		if (edges.length > limitedEdges.length) {
			const noteId = `${subgraphId}_edge_overflow`;
			lines.push(
				`${noteId}["${edges.length - limitedEdges.length} additional canvas edge(s) omitted"]`
			);
		}

		lines.push("end");
		return lines.join("\n");
	}

	private renderCanvasIncludeAsMockdown(canvas: CanvasData, file: TFile): string {
		const lines: string[] = [`[canvas] ${file.path}`];
		const nodes = Array.isArray(canvas.nodes) ? canvas.nodes : [];
		const edges = Array.isArray(canvas.edges) ? canvas.edges : [];

		if (!nodes.length) {
			lines.push("- no nodes");
			return lines.join("\n");
		}

		for (const node of nodes.slice(0, 24)) {
			lines.push(`- ${this.describeCanvasNode(node)}`);
		}
		if (nodes.length > 24) {
			lines.push(`- ... ${nodes.length - 24} more node(s)`);
		}

		for (const edge of edges.slice(0, 24)) {
			const from = typeof edge.fromNode === "string" ? edge.fromNode : "?";
			const to = typeof edge.toNode === "string" ? edge.toNode : "?";
			lines.push(`  ${from} -> ${to}`);
		}
		if (edges.length > 24) {
			lines.push(`  ... ${edges.length - 24} more edge(s)`);
		}

		return lines.join("\n");
	}

	private describeCanvasNode(node: CanvasNodeData): string {
		if (typeof node.text === "string" && node.text.trim().length) {
			return truncateText(node.text.replace(/\s+/g, " ").trim(), 72);
		}
		if (typeof node.file === "string" && node.file.trim().length) {
			return truncateText(`[[${node.file.trim()}]]`, 72);
		}
		if (typeof node.url === "string" && node.url.trim().length) {
			return truncateText(node.url.trim(), 72);
		}
		if (typeof node.label === "string" && node.label.trim().length) {
			return truncateText(node.label.trim(), 72);
		}

		const typeText = typeof node.type === "string" ? node.type : "node";
		const idText = typeof node.id === "string" ? node.id : "unknown";
		return truncateText(`${typeText}:${idText}`, 72);
	}

	private parseBaseConfig(raw: string): Record<string, unknown> | null {
		const trimmed = raw.trim();
		if (!trimmed.length) {
			return {};
		}

		try {
			const parsedJson = JSON.parse(trimmed);
			if (parsedJson && typeof parsedJson === "object") {
				return parsedJson as Record<string, unknown>;
			}
		} catch {
			// ignore JSON parse error; YAML fallback below
		}

		try {
			const parsedYaml = parseYaml(trimmed);
			if (parsedYaml && typeof parsedYaml === "object") {
				return parsedYaml as Record<string, unknown>;
			}
		} catch {
			return null;
		}

		return null;
	}

	private renderBaseIncludeAsMermaid(
		baseConfig: Record<string, unknown>,
		file: TFile,
		directive: IncludeDirective
	): string {
		const summary = this.collectBaseSummary(baseConfig);
		const subgraphId = toSafeMermaidId("BM_BASE", `${file.path}:${directive.payload}`);
		const rootId = `${subgraphId}_root`;
		const lines: string[] = [
			`subgraph ${subgraphId}["Base: ${escapeMermaidLabel(file.basename)}"]`,
			"direction TB",
			`${rootId}["${escapeMermaidLabel(file.path)}"]`,
		];

		if (!summary.length) {
			const noteId = `${subgraphId}_empty`;
			lines.push(`${noteId}["No structured Base metadata found"]`);
			lines.push(`${rootId} --> ${noteId}`);
			lines.push("end");
			return lines.join("\n");
		}

		for (let index = 0; index < summary.length; index++) {
			const entry = summary[index] ?? "";
			const id = `${subgraphId}_s${index}`;
			lines.push(`${id}["${escapeMermaidLabel(entry)}"]`);
			lines.push(`${rootId} --> ${id}`);
		}

		lines.push("end");
		return lines.join("\n");
	}

	private renderBaseIncludeAsMockdown(
		baseConfig: Record<string, unknown>,
		file: TFile
	): string {
		const summary = this.collectBaseSummary(baseConfig);
		const lines = [`[base] ${file.path}`];

		if (!summary.length) {
			lines.push("- no structured metadata");
			return lines.join("\n");
		}

		for (const entry of summary) {
			lines.push(`- ${entry}`);
		}

		return lines.join("\n");
	}

	private collectBaseSummary(baseConfig: Record<string, unknown>): string[] {
		const summary: string[] = [];

		const viewsValue = baseConfig.views;
		if (Array.isArray(viewsValue) && viewsValue.length) {
			const viewNames = viewsValue
				.map((view) => {
					if (typeof view === "string") {
						return view;
					}
					if (view && typeof view === "object") {
						const maybeName = (view as Record<string, unknown>).name;
						const maybeType = (view as Record<string, unknown>).type;
						if (typeof maybeName === "string" && maybeName.trim().length) {
							return maybeName.trim();
						}
						if (typeof maybeType === "string" && maybeType.trim().length) {
							return maybeType.trim();
						}
					}
					return "view";
				})
				.slice(0, 5);
			summary.push(`views: ${viewNames.join(", ")}`);
		}

		const filtersValue = baseConfig.filters;
		if (filtersValue !== undefined) {
			const compact = toCompactLine(filtersValue, 110);
			if (compact.length) {
				summary.push(`filters: ${compact}`);
			}
		}

		const propertiesValue = baseConfig.properties;
		if (propertiesValue && typeof propertiesValue === "object") {
			summary.push(
				`properties: ${Object.keys(propertiesValue as Record<string, unknown>).length}`
			);
		}

		const formulasValue = baseConfig.formulas;
		if (formulasValue && typeof formulasValue === "object") {
			summary.push(
				`formulas: ${Object.keys(formulasValue as Record<string, unknown>).length}`
			);
		}

		const summariesValue = baseConfig.summaries;
		if (summariesValue && typeof summariesValue === "object") {
			summary.push(
				`summaries: ${Object.keys(summariesValue as Record<string, unknown>).length}`
			);
		}

		const fromValue = (baseConfig as Record<string, unknown>).from;
		if (fromValue !== undefined) {
			const compact = toCompactLine(fromValue, 110);
			if (compact.length) {
				summary.push(`from: ${compact}`);
			}
		}

		return summary.slice(0, MAX_BASE_SUMMARY_LINES);
	}

	private buildLocalGraphSnapshot(
		rootPath: string,
		neighborLimit: number
	): LocalGraphSnapshot | null {
		const rootFile = this.app.vault.getAbstractFileByPath(rootPath);
		if (!(rootFile instanceof TFile)) {
			return null;
		}

		const resolvedLinks = this.app.metadataCache.resolvedLinks;
		const outgoing = Object.entries(resolvedLinks[rootPath] ?? {})
			.map(([path, count]) => ({
				path,
				label: this.getGraphLabel(path, rootPath),
				count,
			}))
			.sort((a, b) => b.count - a.count || a.path.localeCompare(b.path))
			.slice(0, neighborLimit);

		const incoming: LocalGraphNeighbor[] = [];
		for (const [sourcePath, links] of Object.entries(resolvedLinks)) {
			const count = links[rootPath];
			if (!count) {
				continue;
			}

			incoming.push({
				path: sourcePath,
				label: this.getGraphLabel(sourcePath, rootPath),
				count,
			});
		}
		incoming.sort((a, b) => b.count - a.count || a.path.localeCompare(b.path));

		return {
			rootPath,
			rootLabel: this.getGraphLabel(rootPath, rootPath),
			outgoing,
			incoming: incoming.slice(0, neighborLimit),
		};
	}

	private getGraphLabel(path: string, sourcePath: string): string {
		const file = this.app.vault.getAbstractFileByPath(path);
		if (file instanceof TFile) {
			return this.app.metadataCache.fileToLinktext(file, sourcePath, true);
		}

		return path;
	}

	private renderLocalGraphAsMermaid(
		snapshot: LocalGraphSnapshot,
		directive: IncludeDirective,
		traversal: IncludeTraversalState
	): string {
		const subgraphId = toSafeMermaidId(
			"BM_GRAPH",
			`${snapshot.rootPath}:${directive.payload}:${traversal.depth}`
		);
		const rootId = `${subgraphId}_root`;
		const lines: string[] = [
			`subgraph ${subgraphId}["Local graph: ${escapeMermaidLabel(snapshot.rootLabel)}"]`,
			"direction LR",
			`${rootId}["${escapeMermaidLabel(snapshot.rootLabel)}"]`,
		];

		for (const [index, neighbor] of snapshot.outgoing.entries()) {
			const nodeId = `${subgraphId}_out_${index}`;
			lines.push(`${nodeId}["${escapeMermaidLabel(neighbor.label)}"]`);
			if (neighbor.count > 1) {
				lines.push(`${rootId} -->|${neighbor.count}| ${nodeId}`);
			} else {
				lines.push(`${rootId} --> ${nodeId}`);
			}
		}

		for (const [index, neighbor] of snapshot.incoming.entries()) {
			const nodeId = `${subgraphId}_in_${index}`;
			lines.push(`${nodeId}["${escapeMermaidLabel(neighbor.label)}"]`);
			if (neighbor.count > 1) {
				lines.push(`${nodeId} -->|${neighbor.count}| ${rootId}`);
			} else {
				lines.push(`${nodeId} --> ${rootId}`);
			}
		}

		if (!snapshot.incoming.length && !snapshot.outgoing.length) {
			const isolatedId = `${subgraphId}_isolated`;
			lines.push(`${isolatedId}["No resolved links in local graph context"]`);
			lines.push(`${rootId} --> ${isolatedId}`);
		}

		lines.push("end");
		return lines.join("\n");
	}

	private renderLocalGraphAsMockdown(snapshot: LocalGraphSnapshot): string {
		const lines: string[] = [`[graph] local ${snapshot.rootPath}`];
		if (!snapshot.outgoing.length && !snapshot.incoming.length) {
			lines.push("- no resolved links");
			return lines.join("\n");
		}

		if (snapshot.outgoing.length) {
			lines.push("- outgoing:");
			for (const neighbor of snapshot.outgoing) {
				lines.push(`  -> ${neighbor.label} (${neighbor.count})`);
			}
		}

		if (snapshot.incoming.length) {
			lines.push("- incoming:");
			for (const neighbor of snapshot.incoming) {
				lines.push(`  <- ${neighbor.label} (${neighbor.count})`);
			}
		}

		return lines.join("\n");
	}

	private createIncludeDiagnostic(
		level: "warning" | "error",
		directive: IncludeDirective,
		depth: number,
		message: string
	): IncludeDiagnostic {
		return {
			level,
			directive: directive.raw || directive.payload || "bmermaid-include",
			message,
			depth,
		};
	}

	private renderIncludeDiagnostics(
		containerEl: HTMLElement,
		diagnostics: IncludeDiagnostic[]
	) {
		const uniqueDiagnostics = new Map<string, IncludeDiagnostic>();
		for (const diagnostic of diagnostics) {
			const key = `${diagnostic.level}|${diagnostic.directive}|${diagnostic.message}`;
			if (!uniqueDiagnostics.has(key)) {
				uniqueDiagnostics.set(key, diagnostic);
			}
		}

		if (!uniqueDiagnostics.size) {
			return;
		}

		const diagnosticsEl = containerEl.createDiv({
			cls: "beautiful-mermaid-plugin__diagnostics",
		});
		diagnosticsEl.createEl("strong", {
			text: "Nested include diagnostics",
		});

		const listEl = diagnosticsEl.createEl("ul", {
			cls: "beautiful-mermaid-plugin__diagnostics-list",
		});

		for (const diagnostic of uniqueDiagnostics.values()) {
			const itemEl = listEl.createEl("li", {
				cls: `beautiful-mermaid-plugin__diagnostic beautiful-mermaid-plugin__diagnostic--${diagnostic.level}`,
			});
			itemEl.createEl("span", {
				cls: "beautiful-mermaid-plugin__diagnostic-level",
				text: diagnostic.level.toUpperCase(),
			});
			itemEl.createEl("code", {
				cls: "beautiful-mermaid-plugin__diagnostic-directive",
				text: diagnostic.directive.trim() || "bmermaid-include",
			});
			itemEl.createEl("span", {
				text: `${diagnostic.message} (depth ${diagnostic.depth})`,
			});
		}
	}

	private renderMockdownAscii(contentEl: HTMLElement, source: string) {
		contentEl.empty();
		const pre = contentEl.createEl("pre", {
			cls: "beautiful-mermaid-plugin__ascii beautiful-mermaid-plugin__mockdown-ascii",
		});
		pre.createEl("code", { text: source });
	}

	private renderMockdownSvg(source: string, referenceEl: HTMLElement): string {
		const rows = normalizeMockdownRows(source);
		const { maxRow, maxCol } = collectMockdownBounds(rows);

		if (maxRow < 0 || maxCol < 0) {
			throw new Error("Mockdown content does not contain drawable characters.");
		}

		const metrics = this.resolveMockdownMetrics(referenceEl);
		const svgWidth = Math.max(1, (maxCol + 1) * metrics.cellWidth);
		const svgHeight = Math.max(1, (maxRow + 1) * metrics.cellHeight);

		let elements = "";
		for (let row = 0; row <= maxRow; row++) {
			const runs = collectMockdownRuns(rows[row] ?? [], maxCol);
			if (!runs.length) {
				continue;
			}

			const y = (row * metrics.cellHeight + metrics.cellHeight / 2).toFixed(1);
			for (const run of runs) {
				const x = (run.startCol * metrics.cellWidth).toFixed(1);
				const escapedText = escapeXml(run.text);
				if (run.length === 1) {
					elements += `  <text x="${x}" y="${y}">${escapedText}</text>\n`;
					continue;
				}

				const textLength = (run.length * metrics.cellWidth).toFixed(1);
				elements += `  <text x="${x}" y="${y}" textLength="${textLength}" lengthAdjust="spacing">${escapedText}</text>\n`;
			}
		}

		const width = svgWidth.toFixed(0);
		const height = svgHeight.toFixed(0);

		return `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}">
<style>
  text {
    font-family: ${metrics.fontFamily};
    font-size: ${metrics.fontSize}px;
    fill: ${metrics.textColor};
    dominant-baseline: central;
  }
</style>
${elements}</svg>`;
	}

	private resolveMockdownMetrics(referenceEl: HTMLElement): MockdownRenderMetrics {
		if (typeof window === "undefined" || typeof document === "undefined") {
			throw new Error(
				"Mockdown rendering requires browser APIs that are unavailable."
			);
		}

		const canvas = document.createElement("canvas");
		const context = canvas.getContext("2d");
		if (!context) {
			throw new Error(
				"Mockdown rendering requires Canvas 2D support in this environment."
			);
		}

		context.font = `${MOCKDOWN_FONT_SIZE}px ${MOCKDOWN_FONT_FAMILY}`;
		const measuredWidth = context.measureText("M").width;
		const computedStyle = window.getComputedStyle(referenceEl);
		const lineHeight = Number.parseFloat(computedStyle.lineHeight);

		return {
			cellWidth:
				measuredWidth > 0 ? measuredWidth : MOCKDOWN_FALLBACK_CELL_WIDTH,
			cellHeight:
				Number.isFinite(lineHeight) && lineHeight > 0
					? lineHeight
					: MOCKDOWN_FALLBACK_CELL_HEIGHT,
			fontFamily: MOCKDOWN_FONT_FAMILY,
			fontSize: MOCKDOWN_FONT_SIZE,
			textColor: computedStyle.color || "var(--text-normal)",
		};
	}

	private renderMockdownFallback(
		contentEl: HTMLElement,
		source: string,
		message: string
	) {
		contentEl.empty();

		const errorEl = contentEl.createDiv({
			cls: "beautiful-mermaid-plugin__error",
		});
		errorEl.createEl("strong", {
			text: "Mockdown could not render in this environment. Showing raw block fallback.",
		});
		errorEl.createEl("code", {
			cls: "beautiful-mermaid-plugin__message",
			text: message,
		});

		const pre = contentEl.createEl("pre", {
			cls: "beautiful-mermaid-plugin__raw beautiful-mermaid-plugin__mockdown-fallback",
		});
		pre.createEl("code", {
			text: source,
			cls: "language-bmermaid",
		});
	}

	dispose() {
		this.renderGeneration++;
		for (const observer of this.asciiObservers.values()) {
			observer.disconnect();
		}
		this.asciiObservers.clear();
	}

	private clearAsciiObserver(el: HTMLElement) {
		const observer = this.asciiObservers.get(el);
		if (!observer) {
			return;
		}

		observer.disconnect();
		this.asciiObservers.delete(el);
	}

	private renderAsciiToFit(source: string, preEl: HTMLElement): string {
		const availableWidth = Math.max(preEl.clientWidth, 0);
		const charWidth = this.measureMonospaceCharWidth(preEl);
		const maxChars = Math.max(24, Math.floor(availableWidth / charWidth));

		const candidates = [
			{ paddingX: 7, paddingY: 5, boxBorderPadding: 1 },
			{ paddingX: 6, paddingY: 4, boxBorderPadding: 1 },
			{ paddingX: 5, paddingY: 3, boxBorderPadding: 1 },
			{ paddingX: 4, paddingY: 2, boxBorderPadding: 1 },
			{ paddingX: 3, paddingY: 2, boxBorderPadding: 1 },
			{ paddingX: 2, paddingY: 1, boxBorderPadding: 1 },
			{ paddingX: 1, paddingY: 1, boxBorderPadding: 0 },
			{ paddingX: 0, paddingY: 0, boxBorderPadding: 0 },
		];

		let fallback = "";
		for (const candidate of candidates) {
			const ascii = renderMermaidAscii(source, {
				useAscii: true,
				paddingX: candidate.paddingX,
				paddingY: candidate.paddingY,
				boxBorderPadding: candidate.boxBorderPadding,
			});
			fallback = ascii;

			if (this.maxLineLength(ascii) <= maxChars) {
				return ascii;
			}
		}

		return fallback;
	}

	private maxLineLength(text: string): number {
		let maxLength = 0;
		for (const line of text.split("\n")) {
			maxLength = Math.max(maxLength, line.length);
		}
		return maxLength;
	}

	private measureMonospaceCharWidth(referenceEl: HTMLElement): number {
		const probe = document.createElement("span");
		const style = window.getComputedStyle(referenceEl);

		probe.textContent = "0000000000";
		probe.style.position = "absolute";
		probe.style.visibility = "hidden";
		probe.style.whiteSpace = "pre";
		probe.style.fontFamily = style.fontFamily;
		probe.style.fontSize = style.fontSize;
		probe.style.fontWeight = style.fontWeight;
		probe.style.lineHeight = style.lineHeight;

		referenceEl.appendChild(probe);
		const width = probe.getBoundingClientRect().width / 10;
		probe.remove();

		return width > 0 ? width : 8;
	}
}
