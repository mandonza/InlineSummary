// SillyTavern - Inline Summary Extension - Codex
// A simplified lore book: entries stored per-chat in the chat metadata.

// =========================
// Includes/API/Globals
// =========================

import
{
	GetILSInstance,
	IsOperationLockEngaged,
	ShowError,
	ShowWarning,
	SplitSceneMes,
} from './common.js';

import
{
	RunCodexEntrySearch,
} from './search.js';

import
{
	GetCurrentSettings,
	GetCodexAutoSearchMode,
	SetCodexAutoSearchMode,
} from './settings.js';

import
{
	SetupAutoModeButton,
} from './auto-button.js';

import
{
	HasOriginalMessages,
	SwapToSummaryProfile,
	SwapBackFromSummaryProfile,
} from './index.js';

import
{
	MakeCodexAssistantPrompt,
	MakeCodexAssistantEditPrompt,
	ParseCodexAssistantResponse,
	StartGenerate,
	FinishGenerate,
} from './generate.js';

import { promptManager } from '../../../openai.js';

// =========================
// Codex Storage
// =========================

// Entry shape: { uid, title, short, detailed, keywords, abstract, mode, folder, order }
// mode: "none" | "short" | "detailed" - which version is injected into prompts.
// folder: name of the folder the entry belongs to ("" = unfoldered).
// order: position of the entry within its group (folder or unfoldered).

const kCodexModes = ["none", "short", "detailed"];

function GetCodexData(stContext)
{
	stContext.chatMetadata.ils_codex ??= { entries: [], folders: [], nextUid: 1 };

	// Backfill chats created before folders existed
	stContext.chatMetadata.ils_codex.folders ??= [];

	return stContext.chatMetadata.ils_codex;
}

export function GetCodexEntries(stContext)
{
	return GetCodexData(stContext).entries;
}

export function GetCodexFolders(stContext)
{
	return GetCodexData(stContext).folders ?? [];
}

// Returns the folder name if it exists in the folder list, else "" (orphaned
// folder references from removed folders are treated as unfoldered).
function knownFolderOf(stContext, folder)
{
	const name = folder ?? "";
	return GetCodexFolders(stContext).includes(name) ? name : "";
}

export function GetCodexEntry(stContext, uid)
{
	return GetCodexEntries(stContext).find(entry => entry.uid === uid) ?? null;
}

function SaveCodex(stContext)
{
	stContext.saveMetadataDebounced();
	RebuildCodexPanel();

	// Keep the prompt manager box content in sync immediately: generations
	// AND prompt inspections must always see the current Codex state. The
	// generation interceptor re-writes it as a safety net (it also recreates
	// the box if a preset dropped it).
	WriteCodexPromptContent();
}

// Sorts entries of a group by their manual order (stable for ties).
function SortGroup(group)
{
	return group.sort((a, b) => (a.order ?? 0) - (b.order ?? 0) || (a.uid - b.uid));
}

// Assigns consecutive order values to every member of a group.
function RenumberGroup(group)
{
	SortGroup(group).forEach((entry, index) => entry.order = index);
}

export function AddCodexEntry(stContext, data)
{
	const codex = GetCodexData(stContext);
	const folder = data.folder ?? "";
	const group = codex.entries.filter(entry => (entry.folder ?? "") === folder);
	const entry = {
		uid: codex.nextUid++,
		title: data.title ?? "",
		short: data.short ?? "",
		detailed: data.detailed ?? "",
		keywords: data.keywords ?? "",
		abstract: data.abstract ?? "",
		mode: kCodexModes.includes(data.mode) ? data.mode : "none",
		folder,
		order: group.length,
	};
	codex.entries.push(entry);
	SaveCodex(stContext);
	return entry;
}

export function UpdateCodexEntry(stContext, uid, data)
{
	const codex = GetCodexData(stContext);
	const entry = GetCodexEntry(stContext, uid);
	if (!entry)
		return null;

	if (data.title !== undefined) entry.title = data.title;
	if (data.short !== undefined) entry.short = data.short;
	if (data.detailed !== undefined) entry.detailed = data.detailed;
	if (data.keywords !== undefined) entry.keywords = data.keywords;
	if (data.abstract !== undefined) entry.abstract = data.abstract;
	if (data.mode !== undefined && kCodexModes.includes(data.mode)) entry.mode = data.mode;

	// Folder changed: re-number both affected groups so the entry lands at
	// the end of its new folder
	if (data.folder !== undefined && data.folder !== (entry.folder ?? ""))
	{
		RenumberGroup(codex.entries.filter(e => (e.folder ?? "") === (entry.folder ?? "")));
		entry.folder = data.folder;
		entry.order = codex.entries.filter(e => (e.folder ?? "") === data.folder).length - 1;
	}

	SaveCodex(stContext);
	return entry;
}

// Moves an entry up (-1) or down (+1) within its group.
export function MoveCodexEntry(stContext, uid, direction)
{
	const codex = GetCodexData(stContext);
	const entry = GetCodexEntry(stContext, uid);
	if (!entry)
		return false;

	const group = SortGroup(codex.entries.filter(e => (e.folder ?? "") === (entry.folder ?? "")));
	const index = group.findIndex(e => e.uid === uid);
	const target = group[index + direction];
	if (!target)
		return false;

	RenumberGroup(group);
	const temp = entry.order;
	entry.order = target.order;
	target.order = temp;

	SaveCodex(stContext);
	return true;
}

// Creates a folder. Returns false if the name is empty or already exists.
export function CreateCodexFolder(stContext, name)
{
	const trimmed = String(name ?? "").trim();
	if (trimmed === "")
		return false;

	const folders = GetCodexFolders(stContext);
	if (folders.some(folder => folder.toLowerCase() === trimmed.toLowerCase()))
		return false;

	folders.push(trimmed);
	SaveCodex(stContext);
	return true;
}

// Renames a folder, updating all member entries. Returns false if the new
// name is empty or collides with another folder.
export function RenameCodexFolder(stContext, oldName, newName)
{
	const trimmed = String(newName ?? "").trim();
	if (trimmed === "" || trimmed === oldName)
		return false;

	const folders = GetCodexFolders(stContext);
	if (!folders.includes(oldName) || folders.some(folder => folder.toLowerCase() === trimmed.toLowerCase()))
		return false;

	folders[folders.indexOf(oldName)] = trimmed;
	for (const entry of GetCodexEntries(stContext))
	{
		if ((entry.folder ?? "") === oldName)
			entry.folder = trimmed;
	}

	SaveCodex(stContext);
	return true;
}

// Deletes a folder: entries are kept and become unfoldered.
export function DeleteCodexFolder(stContext, name)
{
	const folders = GetCodexFolders(stContext);
	const index = folders.indexOf(name);
	if (index === -1)
		return false;

	folders.splice(index, 1);
	for (const entry of GetCodexEntries(stContext))
	{
		if ((entry.folder ?? "") === name)
		{
			entry.folder = "";
			entry.order = 0;
		}
	}

	SaveCodex(stContext);
	return true;
}

export function SetCodexEntryMode(stContext, uid, mode)
{
	return UpdateCodexEntry(stContext, uid, { mode });
}

export async function DeleteCodexEntry(stContext, uid)
{
	const codex = GetCodexData(stContext);
	const index = codex.entries.findIndex(entry => entry.uid === uid);
	if (index === -1)
		return false;

	const { POPUP_RESULT, Popup } = await import('../../../../scripts/popup.js');
	const entry = codex.entries[index];
	const confirm = await Popup.show.confirm("Delete Codex Entry", `Are you sure you want to delete '${entry.title || "untitled entry"}'?`);
	if (confirm !== POPUP_RESULT.AFFIRMATIVE)
		return false;

	codex.entries.splice(index, 1);
	SaveCodex(stContext);
	return true;
}

// =========================
// Prompt Manager Injection
// =========================

// A single "ILS Codex Entries" box is registered into the Chat Completion
// Preset's prompt list (same pattern as other extensions). The user drags it
// to control the injection position; at generation time the interceptor
// writes the composed entry text into its content.

const kCodexPromptId = "ils_codex_entries";

// Idempotent: patches stale rows, adds the row if missing, inserts it into
// the character's prompt order after 'main'/'chatHistory'. Safe to call often.
export function EnsureCodexPromptRegistered()
{
	if (!promptManager)
		return false;

	const existing = promptManager.getPromptById(kCodexPromptId);
	if (!existing)
	{
		// system_prompt MUST be false: ST only honors the drag position for
		// non-system-prompt entries; flagged ones are dropped from completions.
		promptManager.addPrompt({
			name: "ILS Codex Entries",
			content: "",
			system_prompt: false,
			role: "system",
			marker: false,
			enabled: true,
			extension: true,
		}, kCodexPromptId);
	}
	else
	{
		if (!existing.role) existing.role = "system";
		if (!existing.extension) existing.extension = true;
		existing.system_prompt = false;
		if (existing.name !== "ILS Codex Entries") existing.name = "ILS Codex Entries";
	}

	if (promptManager.activeCharacter)
	{
		const order = promptManager.getPromptOrderForCharacter(promptManager.activeCharacter);
		if (order && !order.find(e => e.identifier === kCodexPromptId))
		{
			const anchorIdx = order.findIndex(e => e.identifier === "main" || e.identifier === "chatHistory");
			if (anchorIdx >= 0)
				order.splice(anchorIdx + 1, 0, { identifier: kCodexPromptId, enabled: true });
			else
				order.push({ identifier: kCodexPromptId, enabled: true });
		}
	}

	return true;
}

// Converts an entry title into a snake_case XML-ish tag name.
function SlugifyTag(title)
{
	const slug = String(title ?? "")
		.toLowerCase()
		.replace(/[^a-z0-9]+/g, "_")
		.replace(/_+/g, "_")
		.replace(/^_+|_+$/g, "");

	return slug || "codex_entry";
}

// Composes the text of all entries selected for injection. Each entry is
// enclosed in a tag derived from its title; entries belonging to a folder
// are additionally wrapped in a folder tag (folders alphabetical first),
// and the whole set is wrapped in a <codex> block. `excludeUid` removes one
// entry from the composition (used when that entry is sent for editing).
function GetCodexInjectionText(stContext, excludeUid = null)
{
	const allEntries = GetCodexEntries(stContext);
	const entries = allEntries.filter(entry => entry.mode !== "none" && entry.uid !== excludeUid);
	const folders = [...GetCodexFolders(stContext)].sort((a, b) => a.localeCompare(b));

	const usedTags = new Set();
	const uniqueTag = (base) =>
	{
		let tag = base;
		let suffix = 2;
		while (usedTags.has(tag))
			tag = `${base}_${suffix++}`;
		usedTags.add(tag);
		return tag;
	};

	const composeEntry = (entry) =>
	{
		const content = ((entry.mode === "short") ? entry.short : entry.detailed) ?? "";
		if (content.trim() === "")
			return "";

		const tag = uniqueTag(SlugifyTag(entry.title));
		return `<${tag}>\n${content.trim()}\n</${tag}>`;
	};

	const composeGroup = (group) =>
		SortGroup(group)
			.map(composeEntry)
			.filter(text => text !== "")
			.join("\n");

	const parts = [];
	for (const folder of folders)
	{
		const groupText = composeGroup(entries.filter(entry => knownFolderOf(stContext, entry.folder ?? "") === folder));
		if (groupText === "")
			continue;

		const tag = uniqueTag(SlugifyTag(folder));
		parts.push(`<${tag}>\n${groupText}\n</${tag}>`);
	}

	const unfolderedText = composeGroup(entries.filter(entry => knownFolderOf(stContext, entry.folder ?? "") === ""));
	if (unfolderedText !== "")
		parts.push(unfolderedText);

	if (parts.length === 0)
		return "";

	return `<codex>\n${parts.join("\n")}\n</codex>`;
}

// Writes the composed entry text into the prompt manager box. Called by the
// generation interceptor, before the prompt is assembled.
export function WriteCodexPromptContent()
{
	if (!EnsureCodexPromptRegistered())
		return;

	const stContext = SillyTavern.getContext();
	const pmEntry = promptManager.getPromptById(kCodexPromptId);
	if (pmEntry)
		pmEntry.content = GetCodexInjectionText(stContext);
}

// Applies an AI search selection: selected entries get the chosen mode,
// unselected entries are set to none. Reasons are memory-only and shown in
// the entry tooltips; cleared by manual visibility toggles.
export function ApplyCodexSearchSelection(stContext, selections)
{
	const ilsInstance = GetILSInstance();
	ilsInstance.codexReasons = {};

	const codex = GetCodexData(stContext);
	for (const entry of codex.entries)
	{
		const selection = Object.prototype.hasOwnProperty.call(selections, entry.uid) ? selections[entry.uid] : null;
		if (selection)
		{
			entry.mode = selection.mode;
			ilsInstance.codexReasons[entry.uid] = selection.reason;
		}
		else
		{
			entry.mode = "none";
		}
	}

	SaveCodex(stContext);
}

// =========================
// Codex AI Assistant
// =========================

// Performs an assistant generation with the configured side-profile,
// falling back to the active connection when no profile is configured.
// Returns the response text; throws on failure.
async function RunAssistantGeneration(stContext, ilsInstance, ilsSettings, profileName, promptMsg)
{
	const profileShim = {
		useDifferentProfile: profileName !== "<None>" && ilsInstance.connProfEnabled,
		profileName,
		useDifferentApiPreset: false,
		apiPresets: {},
	};

	const useService = (profileName !== "<None>")
		&& ilsInstance.connProfEnabled
		&& !!stContext.ConnectionManagerRequestService;

	let profileSwap = null;
	if (!useService)
	{
		profileSwap = await SwapToSummaryProfile(stContext, ilsInstance, profileShim);
		if (!profileSwap.success)
			throw new Error("Failed to swap to the connection profile. Generation aborted.");
	}

	try
	{
		let responseText = "";
		let isOk = true;

		if (useService)
		{
			const profiles = stContext.extensionSettings?.connectionManager?.profiles ?? [];
			const profile = profiles.find(p => p.name === profileName);
			if (!profile)
				throw new Error(`Connection profile '${profileName}' not found.`);

			const maxTokens = (ilsSettings.tokenLimit > 0) ? ilsSettings.tokenLimit : (Number(ilsSettings.codexAssistantMaxTokens) || 4096);
			const reasoningEffort = ilsSettings.codexAssistantReasoningEffort || "max";
			const isTextGen = profile.api === "textgenerationwebui";
			const prompt = isTextGen
				? promptMsg.map(msg => msg.content).join("\n")
				: promptMsg;

			const result = await stContext.ConnectionManagerRequestService.sendRequest(
				profile.id, prompt, maxTokens, undefined,
				{ reasoning_effort: reasoningEffort, include_reasoning: true });
			responseText = String(result?.content ?? "");
		}
		else
		{
			const genStart = await StartGenerate(stContext, promptMsg, 0);
			const genResponse = await FinishGenerate(stContext, genStart);
			responseText = genResponse.mainMsg;
			isOk = genResponse.isOk;
		}

		if (!isOk)
			throw new Error("Failed to get a response from the LLM.");

		return responseText;
	}
	finally
	{
		if (profileSwap)
			await SwapBackFromSummaryProfile(stContext, profileSwap, profileShim);
	}
}

// Collects ALL visible chat content (hidden messages skipped): normal
// messages as-is, scenes as header + body. The user curates visibility, so
// no depth cap applies.
function CollectVisibleContext(stContext)
{
	const contextMessages = [];
	for (let i = 0; i < stContext.chat.length; ++i)
	{
		const msg = stContext.chat[i];
		if (msg.is_system || !msg.mes || msg.mes.trim() === "")
			continue;

		let text;
		if (HasOriginalMessages(msg))
		{
			const { header, body } = SplitSceneMes(msg.mes);
			text = (header !== "" ? header + "\n" : "") + body;
		}
		else
		{
			text = msg.mes;
		}

		contextMessages.unshift({ content: text.trim(), role: msg.is_user ? "user" : "assistant" });
	}

	return contextMessages;
}

// Creates a new Codex entry with AI assistance from a user instruction.
// On success the entry editor opens pre-filled: Save creates the entry,
// Discard creates nothing.
export async function RunCodexAssistant(instruction)
{
	const trimmed = String(instruction ?? "").trim();
	if (trimmed === "")
		return;

	if (IsOperationLockEngaged())
	{
		ShowWarning("Codex AI Assistant: another operation is in progress. Try again when it finishes.");
		return;
	}

	console.info("[ILS] Codex AI Assistant: composing entry for instruction:", trimmed);

	const stContext = SillyTavern.getContext();
	const ilsSettings = GetCurrentSettings();
	const ilsInstance = GetILSInstance();

	ilsInstance.operationLock = true;
	stContext.deactivateSendButtons();

	// Composing over the full visible context can take a while: keep the
	// user informed
	let progressToast = null;

	try
	{
		progressToast = toastr.info("[ILS] Codex AI Assistant: composing entry...", "", { timeOut: 0, extendedTimeOut: 0 });

		const contextMessages = CollectVisibleContext(stContext);
		const currentCodexText = GetCodexInjectionText(stContext);
		const responseText = await RunAssistantGeneration(stContext, ilsInstance, ilsSettings, ilsSettings.codexAssistantProfileName, MakeCodexAssistantPrompt(contextMessages, currentCodexText, trimmed, ilsSettings));

		const entryData = ParseCodexAssistantResponse(responseText);
		if (!entryData)
			throw new Error("Could not parse the entry fields from the LLM response.");

		toastr.clear(progressToast);
		progressToast = null;
		toastr.success("[ILS] Codex entry composed. Review it and Save to create it.");
		await OpenCodexEntryEditor(null, entryData);
	}
	catch (e)
	{
		if (e)
			ShowError("Codex AI Assistant failed.", e);
	}
	finally
	{
		if (progressToast)
			toastr.clear(progressToast);

		stContext.activateSendButtons();
		ilsInstance.operationLock = false;
	}
}

// =========================
// Codex Drawer
// =========================

let gCodexInjected = false;

export function InjectCodexPanel()
{
	if (gCodexInjected)
		return;

	// No top bar button: the panel is driven entirely by the Scene Index top
	// button. Appended to <body> (not the top bar) so its stacking stays low
	// and does not inherit the top bar's elevated context.
	const drawer = document.createElement("div");
	drawer.id = "codex-panel";
	drawer.className = "drawer-content fillRight closedDrawer";
	drawer.innerHTML = `
		<div class="ils_scene_panel_toolbar">
			<div id="codex_panel_title">Codex</div>
			<div id="codex_panel_count" title="Number of entries"></div>
			<div id="codex_panel_total" title="Tokens of the entries injected into prompts (based on their selected visibility)">~0t</div>
			<div id="codex_folder_btn" class="interactable fa-solid fa-folder-plus" title="New folder"></div>
			<div id="codex_panel_pin" class="interactable fa-solid fa-thumbtack" title="Pin panel open"></div>
		</div>
		<div id="codex_panel_scroll" class="scrollableInner"></div>
		<div class="codex_panel_bottom">
			<div id="codex_add_btn" class="menu_button menu_button_icon interactable fa-solid fa-plus" title="Create a new Codex entry manually"></div>
			<div id="codex_assistant_btn" class="menu_button menu_button_icon interactable fa-solid fa-wand-magic-sparkles" title="Create a new Codex entry with AI assistance"></div>
			<div id="codex_search_btn" class="menu_button menu_button_icon interactable" title="Ask the LLM which entries are relevant to the current moment and which description to inject">
				<i class="fa-solid fa-magnifying-glass"></i>
				<span>Find Relevant Entries</span>
			</div>
			<div id="codex_auto_btn" class="menu_button menu_button_icon interactable" title="Automatic Codex search: off">
				<i class="fa-solid fa-bolt"></i>
				<span>Auto</span>
			</div>
			<div id="codex_auto_menu" class="ils_scene_auto_menu" style="display:none">
				<div class="ils_scene_auto_option interactable" data-mode="off"><i class="fa-solid fa-ban"></i> Off (manual only)</div>
				<div class="ils_scene_auto_option interactable" data-mode="everyTurn"><i class="fa-solid fa-rotate"></i> Every turn</div>
				<div class="ils_scene_auto_option interactable" data-mode="afterMessages"><i class="fa-solid fa-list-ol"></i> After N messages</div>
				<div class="ils_scene_auto_option interactable" data-mode="keywords"><i class="fa-solid fa-key"></i> On keyword match</div>
			</div>
		</div>`;

	document.body.appendChild(drawer);

	// AI Assistant inline input area, inserted above the bottom buttons
	const assistantArea = document.createElement("div");
	assistantArea.id = "codex_assistant_area";
	assistantArea.style.display = "none";
	assistantArea.innerHTML = `
		<textarea id="codex_assistant_input" class="text_pole textarea_compact" rows="3" placeholder="Describe the entry you want to create..."></textarea>
		<div class="codex_assistant_buttons">
			<div id="codex_assistant_confirm" class="menu_button interactable fa-solid fa-check" title="Create entry with AI assistance"></div>
			<div id="codex_assistant_cancel" class="menu_button interactable fa-solid fa-xmark" title="Cancel"></div>
		</div>`;
	drawer.insertBefore(assistantArea, drawer.querySelector(".codex_panel_bottom"));

	// The Codex drawer has no top bar button of its own: it is opened and
	// closed together with the Scene Index panel (see SyncDrawersFromScene).
	$('#codex_panel_pin').on('click', function()
	{
		const pinned = $('#codex-panel').toggleClass('pinnedOpen').hasClass('pinnedOpen');
		$(this).toggleClass('ils_panel_pinned', pinned);
	});

	$('#codex_add_btn').on('click', () => OpenCodexEntryEditor(null));
	$('#codex_assistant_btn').on('click', function()
	{
		const area = $('#codex_assistant_area');
		area.toggle();
		if (area.is(':visible'))
			$('#codex_assistant_input').trigger('focus');
	});
	$('#codex_assistant_cancel').on('click', function()
	{
		$('#codex_assistant_area').hide();
		$('#codex_assistant_input').val('');
	});
	$('#codex_assistant_confirm').on('click', async function()
	{
		const instruction = String($('#codex_assistant_input').val() ?? "").trim();
		if (instruction === "")
			return;

		$('#codex_assistant_area').hide();
		$('#codex_assistant_input').val('');
		await RunCodexAssistant(instruction);
	});
	$('#codex_folder_btn').on('click', async () =>
	{
		const { Popup } = await import('../../../../scripts/popup.js');
		const name = await Popup.show.input("New Folder", "Folder name:", "");
		if (name && CreateCodexFolder(SillyTavern.getContext(), name))
		{
			toastr.success("[ILS] Folder created.");
		}
		else if (name)
		{
			ShowWarning("Could not create the folder: the name is empty or already exists.");
		}
	});
	$('#codex_search_btn').on('click', () =>
	{
		RunCodexEntrySearch(false);
	});

	// Auto search mode selector (shared component, independent mode)
	SetupAutoModeButton({
		buttonId: "codex_auto_btn",
		menuId: "codex_auto_menu",
		label: "Automatic Codex search",
		getMode: GetCodexAutoSearchMode,
		setMode: SetCodexAutoSearchMode,
	});

	gCodexInjected = true;
	RebuildCodexPanel();
}

// Top button behaviour for the Codex drawer: closed drawers open, open
// drawers close, pinned drawers are never closed by the button.
export function HandleTopButtonForCodex()
{
	const drawer = $('#codex-panel');
	const isOpen = drawer.hasClass('openDrawer');
	if (isOpen && drawer.hasClass('pinnedOpen'))
		return;

	drawer.toggleClass('closedDrawer openDrawer');
}

// =========================
// Codex Panel Rebuild
// =========================

export function RebuildCodexPanel()
{
	const ilsInstance = GetILSInstance();

	const scroll = document.getElementById("codex_panel_scroll");
	if (!scroll)
		return;

	// Don't rebuild while the drawer is closed, do it when it opens
	if (!$("#codex-panel").hasClass("openDrawer"))
	{
		ilsInstance.codexPanelDirty = true;
		return;
	}
	ilsInstance.codexPanelDirty = false;

	const stContext = SillyTavern.getContext();
	const entries = GetCodexEntries(stContext);
	const folders = [...GetCodexFolders(stContext)].sort((a, b) => a.localeCompare(b));
	const panel = $(scroll);
	panel.empty();

	const countEl = document.getElementById("codex_panel_count");
	if (countEl)
		countEl.textContent = entries.length + (entries.length === 1 ? " entry" : " entries");

	// Session-only collapse state: folders start collapsed every session,
	// only explicitly expanded ones render open
	ilsInstance.codexExpandedFolders ??= new Set();

	const knownFolders = new Set(folders);
	const groupOf = (entry) =>
	{
		const folder = entry.folder ?? "";
		return knownFolders.has(folder) ? folder : "";
	};

	const createFolderHeader = (name, count) =>
	{
		const header = document.createElement("div");
		header.className = "codex_folder_header";
		header.setAttribute("data-folder", name);

		const caret = document.createElement("div");
		caret.className = "codex_folder_caret fa-solid " + (ilsInstance.codexExpandedFolders.has(name) ? "fa-caret-down" : "fa-caret-right");

		const icon = document.createElement("div");
		icon.className = "codex_folder_icon fa-solid fa-folder";

		const label = document.createElement("div");
		label.className = "codex_folder_label";
		label.textContent = name;

		const countEl = document.createElement("div");
		countEl.className = "codex_folder_count";
		countEl.textContent = count;

		const renameBtn = document.createElement("div");
		renameBtn.className = "codex_panel_btn interactable fa-solid fa-pen";
		renameBtn.title = "Rename folder";
		renameBtn.tabIndex = 0;
		renameBtn.addEventListener("click", async (e) =>
		{
			e.stopPropagation();
			const { Popup } = await import('../../../../scripts/popup.js');
			const newName = await Popup.show.input("Rename Folder", `New name for '${name}':`, name);
			if (newName && RenameCodexFolder(stContext, name, newName) === false)
				ShowWarning("Could not rename the folder: the name is empty or already exists.");
		});

		const deleteBtn = document.createElement("div");
		deleteBtn.className = "codex_panel_btn interactable fa-solid fa-trash";
		deleteBtn.title = "Delete folder (entries are kept, they become unfoldered)";
		deleteBtn.tabIndex = 0;
		deleteBtn.addEventListener("click", async (e) =>
		{
			e.stopPropagation();
			const { POPUP_RESULT, Popup } = await import('../../../../scripts/popup.js');
			const confirm = await Popup.show.confirm("Delete Folder", `Delete folder '${name}'? Its entries are kept and become unfoldered.`);
			if (confirm === POPUP_RESULT.AFFIRMATIVE)
				DeleteCodexFolder(stContext, name);
		});

		header.appendChild(caret);
		header.appendChild(icon);
		header.appendChild(label);
		header.appendChild(countEl);
		header.appendChild(renameBtn);
		header.appendChild(deleteBtn);

		// Click anywhere else on the header toggles collapse
		header.addEventListener("click", (e) =>
		{
			if (e.target.closest(".codex_panel_btn"))
				return;

			const expanded = ilsInstance.codexExpandedFolders;
			if (expanded.has(name))
				expanded.delete(name);
			else
				expanded.add(name);

			RebuildCodexPanel();
		});

		return header;
	};

	const createEntryRow = (entry) =>
	{
		const row = document.createElement("div");
		row.className = "codex_panel_row";
		row.setAttribute("data-uid", entry.uid);

		// Reorder arrows (left side)
		const arrowsCol = document.createElement("div");
		arrowsCol.className = "codex_panel_arrows";

		const upBtn = document.createElement("div");
		upBtn.className = "codex_panel_arrow interactable fa-solid fa-caret-up";
		upBtn.title = "Move up";
		upBtn.tabIndex = 0;
		upBtn.addEventListener("click", (e) =>
		{
			e.stopPropagation();
			MoveCodexEntry(stContext, entry.uid, -1);
		});

		const downBtn = document.createElement("div");
		downBtn.className = "codex_panel_arrow interactable fa-solid fa-caret-down";
		downBtn.title = "Move down";
		downBtn.tabIndex = 0;
		downBtn.addEventListener("click", (e) =>
		{
			e.stopPropagation();
			MoveCodexEntry(stContext, entry.uid, 1);
		});

		arrowsCol.appendChild(upBtn);
		arrowsCol.appendChild(downBtn);

		// Text content column (title + abstract)
		const contentCol = document.createElement("div");
		contentCol.className = "codex_panel_content";

		const label = document.createElement("div");
		label.className = "codex_panel_label";
		label.textContent = entry.title || "(untitled entry)";

		const abstract = document.createElement("div");
		abstract.className = "codex_panel_abstract";
		abstract.textContent = entry.abstract || entry.short || "";
		abstract.title = abstract.textContent;

		contentCol.appendChild(label);
		contentCol.appendChild(abstract);

		const buttonRow = document.createElement("div");
		buttonRow.className = "codex_panel_buttons";

		// Visibility buttons: short / detailed, mutually exclusive
		const shortBtn = document.createElement("div");
		shortBtn.className = "codex_panel_btn interactable fa-solid fa-file";
		shortBtn.title = "Inject the short description";
		shortBtn.tabIndex = 0;
		if (entry.mode === "short")
			shortBtn.classList.add("codex_btn_active");

		const detailedBtn = document.createElement("div");
		detailedBtn.className = "codex_panel_btn interactable fa-solid fa-copy";
		detailedBtn.title = "Inject the detailed description";
		detailedBtn.tabIndex = 0;
		if (entry.mode === "detailed")
			detailedBtn.classList.add("codex_btn_active");

		const modeClick = (mode) =>
		{
			if (IsOperationLockEngaged())
				return;

			// A manual visibility toggle invalidates the AI search's reason
			if (ilsInstance.codexReasons)
				delete ilsInstance.codexReasons[entry.uid];

			SetCodexEntryMode(stContext, entry.uid, entry.mode === mode ? "none" : mode);
			const updated = GetCodexEntry(stContext, entry.uid);
			shortBtn.classList.toggle("codex_btn_active", updated.mode === "short");
			detailedBtn.classList.toggle("codex_btn_active", updated.mode === "detailed");
			UpdateCodexTotal(stContext);
		};
		shortBtn.addEventListener("click", () => modeClick("short"));
		detailedBtn.addEventListener("click", () => modeClick("detailed"));

		const deleteBtn = document.createElement("div");
		deleteBtn.className = "codex_panel_btn codex_panel_delete interactable fa-solid fa-trash";
		deleteBtn.title = "Delete entry";
		deleteBtn.tabIndex = 0;
		deleteBtn.addEventListener("click", async () =>
		{
			if (IsOperationLockEngaged())
				return;
			if (await DeleteCodexEntry(stContext, entry.uid))
			{
				RebuildCodexPanel();
				toastr.info("[ILS] Codex entry deleted.");
			}
		});

		buttonRow.appendChild(shortBtn);
		buttonRow.appendChild(detailedBtn);
		buttonRow.appendChild(deleteBtn);

		// Tooltip shows the short description, plus the AI search's reason
		// for this entry when one exists
		let tooltip = entry.short || "";
		if (ilsInstance.codexReasons && Object.prototype.hasOwnProperty.call(ilsInstance.codexReasons, entry.uid))
			tooltip += (tooltip ? "\n\n" : "") + "Reason: " + (ilsInstance.codexReasons[entry.uid] || "(none given)");

		row.title = tooltip;

		// Click anywhere else on the row opens the editor
		row.addEventListener("click", (e) =>
		{
			if (e.target.closest(".codex_panel_btn"))
				return;
			OpenCodexEntryEditor(entry.uid);
		});

		row.appendChild(arrowsCol);
		row.appendChild(contentCol);
		row.appendChild(buttonRow);

		return row;
	};

	// Folders first (alphabetical), then unfoldered entries
	for (const folder of folders)
	{
		const group = SortGroup(entries.filter(entry => groupOf(entry) === folder));

		panel.append(createFolderHeader(folder, group.length));

		if (!ilsInstance.codexExpandedFolders.has(folder))
			continue;

		for (const entry of group)
		{
			const row = createEntryRow(entry);
			row.classList.add("codex_panel_row_indented");
			panel.append(row);
		}
	}

	const unfoldered = SortGroup(entries.filter(entry => groupOf(entry) === ""));
	for (const entry of unfoldered)
		panel.append(createEntryRow(entry));

	if (entries.length === 0)
	{
		const empty = document.createElement("div");
		empty.className = "ils_scene_panel_empty";
		empty.textContent = "No Codex entries yet. Use 'Add new entry'.";
		panel.append(empty);
	}

	UpdateCodexTotal(stContext);
}

// Counts the tokens of all injected entries (short or detailed, as selected)
// and updates the panel total. Runs async, updates the display when done.
async function UpdateCodexTotal(stContext)
{
	const entries = GetCodexEntries(stContext).filter(entry => entry.mode !== "none");

	let text = "";
	for (const entry of entries)
	{
		const content = ((entry.mode === "short") ? entry.short : entry.detailed) ?? "";
		if (content.trim() === "")
			continue;
		const title = (entry.title ?? "").trim();
		text += (title !== "" ? title + "\n" : "") + content + "\n\n";
	}

	let tokens = 0;
	if (text.trim() !== "")
	{
		try
		{
			tokens = await stContext.getTokenCountAsync(text);
		}
		catch (e)
		{
			tokens = 0;
		}
	}

	const totalEl = document.getElementById("codex_panel_total");
	if (totalEl)
		totalEl.textContent = "~" + tokens + "t";
}

// =========================
// Codex Entry Editor
// =========================

async function OpenCodexEntryEditor(uid, prefill = null)
{
	try
	{
		await OpenCodexEntryEditorInner(uid, prefill);
	}
	catch (e)
	{
		ShowError("Codex entry editor failed.", e);
	}
}

async function OpenCodexEntryEditorInner(uid, prefill = null)
{
	const stContext = SillyTavern.getContext();
	const entry = (uid !== null) ? GetCodexEntry(stContext, uid) : null;

	const { callGenericPopup, POPUP_TYPE, POPUP_RESULT } = await import('../../../../scripts/popup.js');

	const form = document.createElement("div");
	form.className = "codex_editor_form";

	const makeField = (labelText, id, isTextarea, rows) =>
	{
		const label = document.createElement("label");
		label.textContent = labelText;
		label.setAttribute("for", id);
		const input = isTextarea ? document.createElement("textarea") : document.createElement("input");
		input.id = id;
		input.className = "text_pole textarea_compact";
		if (isTextarea)
		{
			input.rows = rows;
			input.style.width = "100%";
			input.style.resize = "vertical";
		}
		else
		{
			input.type = "text";
			input.style.width = "100%";
		}
		form.appendChild(label);
		form.appendChild(input);
		return input;
	};

	const titleInput = makeField("Title", "codex_edit_title", false);
	const shortInput = makeField("Short Description (injected with the short visibility)", "codex_edit_short", true, 3);
	const detailedInput = makeField("Detailed Description (injected with the detailed visibility)", "codex_edit_detailed", true, 7);
	const keywordsInput = makeField("Keywords", "codex_edit_keywords", false);
	const abstractInput = makeField("Abstract (one succinct sentence describing the entry, used by the AI search)", "codex_edit_abstract", true, 2);

	// Folder selector
	const folders = [...GetCodexFolders(stContext)].sort((a, b) => a.localeCompare(b));
	const folderLabel = document.createElement("label");
	folderLabel.textContent = "Folder";
	folderLabel.setAttribute("for", "codex_edit_folder");
	const folderSelect = document.createElement("select");
	folderSelect.id = "codex_edit_folder";
	folderSelect.className = "text_pole";
	folderSelect.style.width = "100%";
	folderSelect.appendChild(new Option("(no folder)", ""));
	for (const folder of folders)
		folderSelect.appendChild(new Option(folder, folder));
	form.appendChild(folderLabel);
	form.appendChild(folderSelect);

	// AI Edit (existing entries only): composes updated fields into the
	// editor inputs; nothing is saved until the user clicks Save
	if (uid !== null && entry)
	{
		const aiRow = document.createElement("div");
		aiRow.className = "codex_edit_ai_row";

		const aiBtn = document.createElement("div");
		aiBtn.className = "menu_button menu_button_icon interactable fa-solid fa-wand-magic-sparkles";
		aiBtn.title = "Edit this entry with AI assistance";
		aiRow.appendChild(aiBtn);

		const aiArea = document.createElement("div");
		aiArea.className = "codex_edit_ai_area";
		aiArea.style.display = "none";

		const aiInput = document.createElement("textarea");
		aiInput.className = "text_pole textarea_compact";
		aiInput.rows = 2;
		aiInput.placeholder = "Describe the changes to apply to this entry...";
		aiInput.style.width = "100%";
		aiInput.style.resize = "vertical";

		const aiConfirm = document.createElement("div");
		aiConfirm.className = "menu_button interactable fa-solid fa-check";
		aiConfirm.title = "Apply";

		aiArea.appendChild(aiInput);
		aiArea.appendChild(aiConfirm);
		form.appendChild(aiRow);
		form.appendChild(aiArea);

		aiBtn.addEventListener("click", () =>
		{
			aiArea.style.display = (aiArea.style.display === "none") ? "flex" : "none";
			if (aiArea.style.display !== "none")
				aiInput.focus();
		});

		aiConfirm.addEventListener("click", async () =>
		{
			const instruction = String(aiInput.value ?? "").trim();
			if (instruction === "" || IsOperationLockEngaged())
				return;

			aiConfirm.classList.remove("fa-check");
			aiConfirm.classList.add("fa-spinner", "fa-spin");

			const progressToast = toastr.info("[ILS] Codex AI Assistant: editing entry...", "", { timeOut: 0, extendedTimeOut: 0 });

			try
			{
				const ilsSettings = GetCurrentSettings();
				const ilsInstance = GetILSInstance();
				ilsInstance.operationLock = true;

				const contextMessages = CollectVisibleContext(stContext);
				const currentCodexText = GetCodexInjectionText(stContext, uid);
				const responseText = await RunAssistantGeneration(stContext, ilsInstance, ilsSettings, ilsSettings.codexAssistantProfileName, MakeCodexAssistantEditPrompt(entry, contextMessages, currentCodexText, instruction, ilsSettings));

				const result = ParseCodexAssistantResponse(responseText);
				if (!result)
					throw new Error("Could not parse the entry fields from the LLM response.");

				// Apply to the editor inputs only; nothing is saved until the
				// user clicks Save. Empty results keep the current value.
				if (result.title) titleInput.value = result.title;
				if (result.short) shortInput.value = result.short;
				if (result.detailed) detailedInput.value = result.detailed;
				if (result.keywords) keywordsInput.value = result.keywords;
				if (result.abstract) abstractInput.value = result.abstract;

				toastr.success("[ILS] Entry updated in the editor. Review it and Save to keep the changes.");
				aiArea.style.display = "none";
				aiInput.value = "";
			}
			catch (e)
			{
				ShowError("Codex AI Assistant failed.", e);
			}
			finally
			{
				GetILSInstance().operationLock = false;
				aiConfirm.classList.add("fa-check");
				aiConfirm.classList.remove("fa-spinner", "fa-spin");
				toastr.clear(progressToast);
			}
		});
	}

	if (entry)
	{
		titleInput.value = entry.title;
		shortInput.value = entry.short;
		detailedInput.value = entry.detailed;
		keywordsInput.value = entry.keywords;
		abstractInput.value = entry.abstract;
		folderSelect.value = knownFolderOf(stContext, entry.folder ?? "");
	}
	else if (prefill)
	{
		// AI-composed entry under review: Save creates it, Discard keeps nothing
		titleInput.value = prefill.title ?? "";
		shortInput.value = prefill.short ?? "";
		detailedInput.value = prefill.detailed ?? "";
		keywordsInput.value = prefill.keywords ?? "";
		abstractInput.value = prefill.abstract ?? "";
	}

	const result = await callGenericPopup(form, POPUP_TYPE.CONFIRM, "", {
		okButton: "Save",
		cancelButton: "Discard",
		wide: true,
		large: true,
	});

	if (result !== POPUP_RESULT.AFFIRMATIVE)
		return;

	const data = {
		title: String(titleInput.value).trim(),
		short: String(shortInput.value),
		detailed: String(detailedInput.value),
		keywords: String(keywordsInput.value).trim(),
		abstract: String(abstractInput.value).trim(),
		folder: folderSelect.value,
	};

	if (uid !== null)
	{
		UpdateCodexEntry(stContext, uid, data);
		toastr.success("[ILS] Codex entry updated.");
	}
	else
	{
		AddCodexEntry(stContext, data);
		toastr.success("[ILS] Codex entry created.");
	}

	RebuildCodexPanel();
}
