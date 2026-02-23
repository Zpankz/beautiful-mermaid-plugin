import {
	App,
	DropdownComponent,
	PluginSettingTab,
	Setting,
} from "obsidian";
import { THEMES } from "beautiful-mermaid";
import type BeautifulMermaidPlugin from "./main";

const THEME_NAMES = Object.keys(THEMES).sort();
const FALLBACK_THEME = "tokyo-night";

export interface BeautifulMermaidSettings {
	defaultTheme: string;
	followObsidianTheme: boolean;
	lightTheme: string;
	darkTheme: string;
	transparentBackground: boolean;
	fontFamily: string;
	maxIncludeDepth: number;
	localGraphNeighborLimit: number;
}

export const DEFAULT_SETTINGS: BeautifulMermaidSettings = {
	defaultTheme: FALLBACK_THEME,
	followObsidianTheme: true,
	lightTheme: "zinc-light",
	darkTheme: FALLBACK_THEME,
	transparentBackground: false,
	fontFamily: "Inter",
	maxIncludeDepth: 4,
	localGraphNeighborLimit: 8,
};

function normalizeThemeName(value: string): string {
	if (THEMES[value]) {
		return value;
	}

	return FALLBACK_THEME;
}

function populateThemeDropdown(
	dropdown: DropdownComponent,
	selectedTheme: string
) {
	for (const name of THEME_NAMES) {
		dropdown.addOption(name, name);
	}

	dropdown.setValue(normalizeThemeName(selectedTheme));
}

export class BeautifulMermaidSettingTab extends PluginSettingTab {
	plugin: BeautifulMermaidPlugin;

	constructor(app: App, plugin: BeautifulMermaidPlugin) {
		super(app, plugin);
		this.plugin = plugin;
	}

	display(): void {
		const { containerEl } = this;
		containerEl.empty();

		containerEl.createEl("h2", { text: "Beautiful Mermaid settings" });

		new Setting(containerEl)
			.setName("Follow Obsidian theme")
			.setDesc(
				"Use separate light/dark beautiful-mermaid themes based on Obsidian's active theme."
			)
			.addToggle((toggle) =>
				toggle
					.setValue(this.plugin.settings.followObsidianTheme)
					.onChange(async (value) => {
						this.plugin.settings.followObsidianTheme = value;
						await this.plugin.onSettingsChanged();
						this.display();
					})
			);

		if (this.plugin.settings.followObsidianTheme) {
			new Setting(containerEl)
				.setName("Dark theme")
				.setDesc("Theme used while Obsidian is in dark mode.")
				.addDropdown((dropdown) => {
					populateThemeDropdown(dropdown, this.plugin.settings.darkTheme);
					dropdown.onChange(async (value) => {
						this.plugin.settings.darkTheme = normalizeThemeName(value);
						await this.plugin.onSettingsChanged();
					});
				})
				.addExtraButton((button) =>
					button.setIcon("reset").setTooltip("Reset to default").onClick(async () => {
						this.plugin.settings.darkTheme = DEFAULT_SETTINGS.darkTheme;
						await this.plugin.onSettingsChanged();
						this.display();
					})
				);

			new Setting(containerEl)
				.setName("Light theme")
				.setDesc("Theme used while Obsidian is in light mode.")
				.addDropdown((dropdown) => {
					populateThemeDropdown(dropdown, this.plugin.settings.lightTheme);
					dropdown.onChange(async (value) => {
						this.plugin.settings.lightTheme = normalizeThemeName(value);
						await this.plugin.onSettingsChanged();
					});
				})
				.addExtraButton((button) =>
					button.setIcon("reset").setTooltip("Reset to default").onClick(async () => {
						this.plugin.settings.lightTheme = DEFAULT_SETTINGS.lightTheme;
						await this.plugin.onSettingsChanged();
						this.display();
					})
				);
		} else {
			new Setting(containerEl)
				.setName("Theme")
				.setDesc("Use one built-in beautiful-mermaid theme for all diagrams.")
				.addDropdown((dropdown) => {
					populateThemeDropdown(dropdown, this.plugin.settings.defaultTheme);
					dropdown.onChange(async (value) => {
						this.plugin.settings.defaultTheme = normalizeThemeName(value);
						await this.plugin.onSettingsChanged();
					});
				})
				.addExtraButton((button) =>
					button.setIcon("reset").setTooltip("Reset to default").onClick(async () => {
						this.plugin.settings.defaultTheme = DEFAULT_SETTINGS.defaultTheme;
						await this.plugin.onSettingsChanged();
						this.display();
					})
				);
		}

		new Setting(containerEl)
			.setName("Transparent background")
			.setDesc("Render diagram SVG with transparent background.")
			.addToggle((toggle) =>
				toggle
					.setValue(this.plugin.settings.transparentBackground)
					.onChange(async (value) => {
						this.plugin.settings.transparentBackground = value;
						await this.plugin.onSettingsChanged();
					})
			);

		new Setting(containerEl)
			.setName("Font family")
			.setDesc("Font passed to beautiful-mermaid renderer.")
			.addText((text) =>
				text
					.setPlaceholder("Inter")
					.setValue(this.plugin.settings.fontFamily)
					.onChange(async (value) => {
						this.plugin.settings.fontFamily = value.trim() || "Inter";
						await this.plugin.onSettingsChanged();
					})
			);

		new Setting(containerEl)
			.setName("Maximum nested include depth")
			.setDesc(
				"Stop recursive bmermaid includes after this depth to prevent loops."
			)
			.addSlider((slider) =>
				slider
					.setLimits(1, 8, 1)
					.setDynamicTooltip()
					.setValue(this.plugin.settings.maxIncludeDepth)
					.onChange(async (value) => {
						this.plugin.settings.maxIncludeDepth = value;
						await this.plugin.onSettingsChanged();
					})
			)
			.addExtraButton((button) =>
				button.setIcon("reset").setTooltip("Reset to default").onClick(async () => {
					this.plugin.settings.maxIncludeDepth = DEFAULT_SETTINGS.maxIncludeDepth;
					await this.plugin.onSettingsChanged();
					this.display();
				})
			);

		new Setting(containerEl)
			.setName("Local graph neighbor limit")
			.setDesc(
				"Maximum incoming and outgoing links included by graph:local directives."
			)
			.addSlider((slider) =>
				slider
					.setLimits(1, 20, 1)
					.setDynamicTooltip()
					.setValue(this.plugin.settings.localGraphNeighborLimit)
					.onChange(async (value) => {
						this.plugin.settings.localGraphNeighborLimit = value;
						await this.plugin.onSettingsChanged();
					})
			)
			.addExtraButton((button) =>
				button.setIcon("reset").setTooltip("Reset to default").onClick(async () => {
					this.plugin.settings.localGraphNeighborLimit =
						DEFAULT_SETTINGS.localGraphNeighborLimit;
					await this.plugin.onSettingsChanged();
					this.display();
				})
			);

		new Setting(containerEl)
			.setName("Refresh diagrams now")
			.setDesc("Rerender open markdown previews after manual changes.")
			.addButton((button) =>
				button.setButtonText("Refresh").setCta().onClick(async () => {
					await this.plugin.onSettingsChanged();
				})
			);
	}
}
