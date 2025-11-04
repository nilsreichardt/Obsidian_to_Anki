import { Notice, Plugin, addIcon, TFile, TFolder } from 'obsidian'
import * as AnkiConnect from './src/anki'
import { PluginSettings, ParsedSettings } from './src/interfaces/settings-interface'
import { DEFAULT_IGNORED_FILE_GLOBS, SettingsTab } from './src/settings'
import { ANKI_ICON } from './src/constants'
import { settingToData } from './src/setting-to-data'
import { FileManager } from './src/files-manager'
import multimatch from 'multimatch'

export default class MyPlugin extends Plugin {

	settings: PluginSettings
	note_types: Array<string>
	fields_dict: Record<string, string[]>
	added_media: string[]
	file_hashes: Record<string, string>

	private usesGlobSyntax(input: string): boolean {
		const trimmed = input.trim()
		const candidate = trimmed.startsWith('!') ? trimmed.slice(1) : trimmed
		return /[*?\[\]\{\}]/.test(candidate)
	}

	private normalizeFolderKey(path: string): string {
		const trimmed = path.trim()
		const withoutLeading = trimmed.replace(/^\/+/, '')
		return withoutLeading.replace(/\/+$/, '')
	}

	private normalizeGlobPattern(pattern: string): string {
		const trimmed = pattern.trim()
		if (trimmed.startsWith('!')) {
			const inner = trimmed.slice(1).replace(/^\/+/, '')
			return `!${inner}`
		}
		return trimmed.replace(/^\/+/, '')
	}

	private getFolderMapByPath(): Map<string, TFolder> {
		const folderMap = new Map<string, TFolder>()
		for (const abstract of this.app.vault.getAllLoadedFiles()) {
			if (abstract instanceof TFolder) {
				const key = this.normalizeFolderKey(abstract.path)
				folderMap.set(key, abstract)
			}
		}
		return folderMap
	}

	private addUniqueFilesFromFolder(folder: TFolder, seenFilePaths: Set<string>, accumulator: TFile[]): void {
		const files = this.getAllTFilesInFolder(folder)
		for (const file of files) {
			if (!seenFilePaths.has(file.path)) {
				seenFilePaths.add(file.path)
				accumulator.push(file)
			}
		}
	}

	private getFolderDisplayPath(folder: TFolder): string {
		return folder.isRoot() ? '/' : folder.path
	}

	async getDefaultSettings(): Promise<PluginSettings> {
		let settings: PluginSettings = {
			CUSTOM_REGEXPS: {},
			FILE_LINK_FIELDS: {},
			CONTEXT_FIELDS: {},
			FOLDER_DECKS: {},
			FOLDER_TAGS: {},
			Syntax: {
				"Begin Note": "START",
				"End Note": "END",
				"Begin Inline Note": "STARTI",
				"End Inline Note": "ENDI",
				"Target Deck Line": "TARGET DECK",
				"File Tags Line": "FILE TAGS",
				"Delete Note Line": "DELETE",
				"Frozen Fields Line": "FROZEN"
			},
			Defaults: {
				"Scan Directories": [],
				"Tag": "Obsidian_to_Anki",
				"Deck": "Default",
				"Scheduling Interval": 0,
				"Add File Link": false,
				"Add Context": false,
				"CurlyCloze": false,
				"CurlyCloze - Highlights to Clozes": false,
				"ID Comments": true,
				"Add Obsidian Tags": false,
			},
			IGNORED_FILE_GLOBS: DEFAULT_IGNORED_FILE_GLOBS,
		}
		/*Making settings from scratch, so need note types*/
		this.note_types = await AnkiConnect.invoke('modelNames') as Array<string>
		this.fields_dict = await this.generateFieldsDict()
		for (let note_type of this.note_types) {
			settings["CUSTOM_REGEXPS"][note_type] = ""
			const field_names: string[] = await AnkiConnect.invoke(
				'modelFieldNames', {modelName: note_type}
			) as string[]
			this.fields_dict[note_type] = field_names
			settings["FILE_LINK_FIELDS"][note_type] = field_names[0]
		}
		return settings
	}

	async generateFieldsDict(): Promise<Record<string, string[]>> {
		let fields_dict = {}
		for (let note_type of this.note_types) {
			const field_names: string[] = await AnkiConnect.invoke(
				'modelFieldNames', {modelName: note_type}
			) as string[]
			fields_dict[note_type] = field_names
		}
		return fields_dict
	}

	async saveDefault(): Promise<void> {
		const default_sets = await this.getDefaultSettings()
		this.saveData(
			{
				settings: default_sets,
				"Added Media": [],
				"File Hashes": {},
				fields_dict: {}
			}
		)
	}

	async loadSettings(): Promise<PluginSettings> {
		let current_data = await this.loadData()
		if (current_data == null || Object.keys(current_data).length != 4) {
			new Notice("Need to connect to Anki generate default settings...")
			const default_sets = await this.getDefaultSettings()
			this.saveData(
				{
					settings: default_sets,
					"Added Media": [],
					"File Hashes": {},
					fields_dict: {}
				}
			)
			new Notice("Default settings successfully generated!")
			return default_sets
		} else {
			return current_data.settings
		}
	}

	async loadAddedMedia(): Promise<string[]> {
		let current_data = await this.loadData()
		if (current_data == null) {
			await this.saveDefault()
			return []
		} else {
			return current_data["Added Media"]
		}
	}

	async loadFileHashes(): Promise<Record<string, string>> {
		let current_data = await this.loadData()
		if (current_data == null) {
			await this.saveDefault()
			return {}
		} else {
			return current_data["File Hashes"]
		}
	}

	async loadFieldsDict(): Promise<Record<string, string[]>> {
		let current_data = await this.loadData()
		if (current_data == null) {
			await this.saveDefault()
			const fields_dict = await this.generateFieldsDict()
			return fields_dict
		}
		return current_data.fields_dict
	}

	async saveAllData(): Promise<void> {
		this.saveData(
				{
					settings: this.settings,
					"Added Media": this.added_media,
					"File Hashes": this.file_hashes,
					fields_dict: this.fields_dict
				}
		)
	}

	regenerateSettingsRegexps() {
		let regexp_section = this.settings["CUSTOM_REGEXPS"]
		// For new note types
		for (let note_type of this.note_types) {
			this.settings["CUSTOM_REGEXPS"][note_type] = regexp_section.hasOwnProperty(note_type) ? regexp_section[note_type] : ""
		}
		// Removing old note types
		for (let note_type of Object.keys(this.settings["CUSTOM_REGEXPS"])) {
			if (!this.note_types.includes(note_type)) {
				delete this.settings["CUSTOM_REGEXPS"][note_type]
			}
		}
	}

	/**
	 * Recursively traverse a TFolder and return all TFiles.
	 * @param tfolder - The TFolder to start the traversal from.
	 * @returns An array of TFiles found within the folder and its subfolders.
	 */
	getAllTFilesInFolder(tfolder) {
		const allTFiles = [];
		// Check if the provided object is a TFolder
		if (!(tfolder instanceof TFolder)) {
			return allTFiles;
		}
		// Iterate through the contents of the folder
		tfolder.children.forEach((child) => {
			// If it's a TFile, add it to the result
			if (child instanceof TFile) {
				allTFiles.push(child);
			} else if (child instanceof TFolder) {
				// If it's a TFolder, recursively call the function on it
				const filesInSubfolder = this.getAllTFilesInFolder(child);
				allTFiles.push(...filesInSubfolder);
			}
			// Ignore other types of files or objects
		});
		return allTFiles;
	}

	async scanVault() {
		new Notice('Scanning vault, check console for details...');
		console.info("Checking connection to Anki...")
		try {
			await AnkiConnect.invoke('modelNames')
		}
		catch(e) {
			new Notice("Error, couldn't connect to Anki! Check console for error message.")
			return
		}
		new Notice("Successfully connected to Anki! This could take a few minutes - please don't close Anki until the plugin is finished")
		const data: ParsedSettings = await settingToData(this.app, this.settings, this.fields_dict)
		const configuredScanDirs = (this.settings.Defaults["Scan Directories"] ?? []).map(dir => dir.trim()).filter(dir => dir !== "")
		let manager: FileManager
		if (configuredScanDirs.length > 0) {
			const folderMap = this.getFolderMapByPath()
			const folderPaths = Array.from(folderMap.keys())
			const markdownFiles: TFile[] = []
			const seenFilePaths = new Set<string>()
			const processedFolders = new Set<string>()

			for (const pattern of configuredScanDirs) {
				if (this.usesGlobSyntax(pattern)) {
					const normalizedPattern = this.normalizeGlobPattern(pattern)
					const matchedPaths = multimatch(folderPaths, normalizedPattern)
					if (matchedPaths.length === 0) {
						new Notice(`No directories matched pattern "${pattern}"`)
						continue
					}
					for (const matchedPath of matchedPaths) {
						const folder = folderMap.get(matchedPath)
						if (!folder) {
							continue
						}
						if (!processedFolders.has(folder.path)) {
							processedFolders.add(folder.path)
							console.info(`Using custom scan directory from pattern "${pattern}": ${this.getFolderDisplayPath(folder)}`)
						}
						this.addUniqueFilesFromFolder(folder, seenFilePaths, markdownFiles)
					}
				} else {
					const normalizedPath = this.normalizeFolderKey(pattern)
					let folder = folderMap.get(normalizedPath)
					if (!folder) {
						const candidatePaths = Array.from(new Set([pattern, normalizedPath]))
						for (const candidate of candidatePaths) {
							const directFolder = this.app.vault.getAbstractFileByPath(candidate)
							if (directFolder instanceof TFolder) {
								folder = directFolder
								break
							}
						}
					}

					if (folder) {
						if (!processedFolders.has(folder.path)) {
							processedFolders.add(folder.path)
							console.info("Using custom scan directory: " + this.getFolderDisplayPath(folder))
						}
						this.addUniqueFilesFromFolder(folder, seenFilePaths, markdownFiles)
					} else {
						new Notice("Error: incorrect path for scan directory " + pattern)
					}
				}
			}
			manager = new FileManager(this.app, data, markdownFiles, this.file_hashes, this.added_media)
		} else {
			manager = new FileManager(this.app, data, this.app.vault.getMarkdownFiles(), this.file_hashes, this.added_media);
		}
		
		await manager.initialiseFiles()
		await manager.requests_1()
		this.added_media = Array.from(manager.added_media_set)
		const hashes = manager.getHashes()
		for (let key in hashes) {
			this.file_hashes[key] = hashes[key]
		}
		new Notice("All done! Saving file hashes and added media now...")
		this.saveAllData()
	}

	async onload() {
		console.log('loading Obsidian_to_Anki...');
		addIcon('anki', ANKI_ICON)

		try {
			this.settings = await this.loadSettings()
		}
		catch(e) {
			new Notice("Couldn't connect to Anki! Check console for error message.")
			return
		}

		this.note_types = Object.keys(this.settings["CUSTOM_REGEXPS"])
		this.fields_dict = await this.loadFieldsDict()
		if (Object.keys(this.fields_dict).length == 0) {
			new Notice('Need to connect to Anki to generate fields dictionary...')
			try {
				this.fields_dict = await this.generateFieldsDict()
				new Notice("Fields dictionary successfully generated!")
			}
			catch(e) {
				new Notice("Couldn't connect to Anki! Check console for error message.")
				return
			}
		}
		this.added_media = await this.loadAddedMedia()
		this.file_hashes = await this.loadFileHashes()

		this.addSettingTab(new SettingsTab(this.app, this));

		this.addRibbonIcon('anki', 'Obsidian_to_Anki - Scan Vault', async () => {
			await this.scanVault()
		})

		this.addCommand({
			id: 'anki-scan-vault',
			name: 'Scan Vault',
			callback: async () => {
			 	await this.scanVault()
			 }
		})
	}

	async onunload() {
		console.log("Saving settings for Obsidian_to_Anki...")
		this.saveAllData()
		console.log('unloading Obsidian_to_Anki...');
	}
}
