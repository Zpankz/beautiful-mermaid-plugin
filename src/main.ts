import { MarkdownView, Notice, Plugin } from "obsidian";
import {
	BeautifulMermaidRenderer,
	type MermaidFenceOptions,
	type MermaidRenderConfig,
} from "./renderer";
import {
	BeautifulMermaidSettingTab,
	DEFAULT_SETTINGS,
	type BeautifulMermaidSettings,
} from "./settings";

const BEAUTIFUL_MERMAID_FENCE = "bmermaid";

export default class BeautifulMermaidPlugin extends Plugin {
	settings: BeautifulMermaidSettings;
	private renderer: BeautifulMermaidRenderer;
	private renderModeEnabled = false;

	async onload() {
		await this.loadSettings();

		this.renderer = new BeautifulMermaidRenderer(
			this.app,
			() => this.getRenderConfig()
		);

		this.registerMarkdownCodeBlockProcessor(
			BEAUTIFUL_MERMAID_FENCE,
			async (source, el, ctx) => {
				if (!this.renderModeEnabled) {
					renderRawCodeBlock(el, source);
					return;
				}

				const fenceOptions = parseFenceOptions(source, ctx.getSectionInfo(el)?.text);
				await this.renderer.render(source, el, fenceOptions, {
					sourcePath: ctx.sourcePath,
				});
			},
			1000
		);

		this.addCommand({
			id: "toggle-render-active-note",
			name: "Toggle rendered bmermaid diagrams",
			callback: () => this.toggleRenderMode(),
		});

		this.addCommand({
			id: "refresh-beautiful-mermaid-diagrams",
			name: "Refresh beautiful-mermaid diagrams",
			callback: () => this.refreshOpenMarkdownPreviews(),
		});

		this.addSettingTab(new BeautifulMermaidSettingTab(this.app, this));
	}

	onunload() {
		this.renderer?.dispose();
	}

	async loadSettings() {
		this.settings = Object.assign(
			{},
			DEFAULT_SETTINGS,
			(await this.loadData()) as Partial<BeautifulMermaidSettings>
		);
	}

	async saveSettings() {
		await this.saveData(this.settings);
	}

	async onSettingsChanged() {
		await this.saveSettings();
		this.refreshOpenMarkdownPreviews();
	}

	private refreshOpenMarkdownPreviews() {
		for (const leaf of this.app.workspace.getLeavesOfType("markdown")) {
			const view = leaf.view;
			if (!(view instanceof MarkdownView)) {
				continue;
			}

			view.previewMode.rerender(true);
		}
	}

	private getRenderConfig(): MermaidRenderConfig {
		return {
			defaultTheme: this.settings.defaultTheme,
			lightTheme: this.settings.lightTheme,
			darkTheme: this.settings.darkTheme,
			followObsidianTheme: this.settings.followObsidianTheme,
			transparentBackground: this.settings.transparentBackground,
			fontFamily: this.settings.fontFamily,
			maxIncludeDepth: this.settings.maxIncludeDepth,
			localGraphNeighborLimit: this.settings.localGraphNeighborLimit,
		};
	}

	private toggleRenderMode() {
		this.renderModeEnabled = !this.renderModeEnabled;
		const stateText = this.renderModeEnabled ? "enabled" : "disabled";
		new Notice(`bmermaid rendered diagram mode ${stateText}.`);

		this.refreshOpenMarkdownPreviews();
	}
}

function parseFenceOptions(
	source: string,
	sectionText: string | undefined
): MermaidFenceOptions {
	const options: MermaidFenceOptions = {
		output: "svg",
		borderless: true,
		renderer: "mermaid",
	};

	const args = extractFenceArgs(sectionText, source);
	if (!args) {
		return options;
	}

	for (const token of args.split(/\s+/).filter(Boolean)) {
		if (token === "--ascii") {
			options.output = "ascii";
		} else if (token === "--svg") {
			options.output = "svg";
		} else if (token === "--mockdown") {
			options.renderer = "mockdown";
		} else if (token === "--mermaid") {
			options.renderer = "mermaid";
		} else if (token === "--border") {
			options.borderless = false;
		} else if (token === "--no-border" || token === "--blend") {
			options.borderless = true;
		} else if (token === "--with-border") {
			options.borderless = false;
		}
	}

	return options;
}

function extractFenceArgs(sourceText: string | undefined, source: string): string {
	if (!sourceText) {
		return "";
	}

	const fenceRegex = /```bmermaid([^\n]*)\n([\s\S]*?)```/gi;
	const normalizedSource = source.trim();
	let match: RegExpExecArray | null;
	let firstArgs = "";

	while ((match = fenceRegex.exec(sourceText)) !== null) {
		const args = match[1]?.trim() ?? "";
		const body = match[2]?.trim() ?? "";
		if (!firstArgs) {
			firstArgs = args;
		}

		if (body === normalizedSource) {
			return args;
		}
	}

	return firstArgs;
}

function renderRawCodeBlock(el: HTMLElement, source: string) {
	el.empty();
	el.addClass("beautiful-mermaid-plugin");
	el.removeClass("beautiful-mermaid-plugin--borderless");

	const contentEl = el.createDiv({ cls: "beautiful-mermaid-plugin__content" });
	const pre = contentEl.createEl("pre", { cls: "beautiful-mermaid-plugin__raw" });
	pre.createEl("code", { text: source, cls: "language-bmermaid" });
}
