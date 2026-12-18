// SillyTavern - Inline Summary Extension - Codex
// A simplified lore book: entries stored per-chat in the chat metadata,
// injected into prompts through a sentinel box in the Chat Completion Preset.

// =========================
// Includes/API/Globals
// =========================

import
{
	GetILSInstance,
	IsOperationLockEngaged,
	ShowError,
	ShowWarning,
} from './common.js';

import
{
	GetCurrentSettings,
} from './settings.js';

// =========================
// Codex Storage
// =========================

// Entry shape: { uid, title, short, detailed, keywords, abstract, mode }
// mode: "none" | "short" | "detailed" - which version is injected into prompts.

const kCodexModes = ["none", "short", "detailed"];

function GetCodexData(stContext)
{
	stContext.chatMetadata.ils_codex ??= { entries: [], nextUid: 1 };
	return stContext.chatMetadata.ils_codex;
}

export function GetCodexEntries(stContext)
{
	return GetCodexData(stContext).entries;
}

export function GetCodexEntry(stContext, uid)
{
	return GetCodexEntries(stContext).find(entry => entry.uid === uid) ?? null;
}

function SaveCodex(stContext)
{
	stContext.saveMetadataDebounced();
	RebuildCodexPanel();
}

export function AddCodexEntry(stContext, data)
{
	const codex = GetCodexData(stContext);
	const entry = {
		uid: codex.nextUid++,
		title: data.title ?? "",
		short: data.short ?? "",
		detailed: data.detailed ?? "",
		keywords: data.keywords ?? "",
		abstract: data.abstract ?? "",
		mode: kCodexModes.includes(data.mode) ? data.mode : "none",
	};
	codex.entries.push(entry);
	SaveCodex(stContext);
	return entry;
}

export function UpdateCodexEntry(stContext, uid, data)
{
	const entry = GetCodexEntry(stContext, uid);
	if (!entry)
		return null;

	if (data.title !== undefined) entry.title = data.title;
	if (data.short !== undefined) entry.short = data.short;
	if (data.detailed !== undefined) entry.detailed = data.detailed;
	if (data.keywords !== undefined) entry.keywords = data.keywords;
	if (data.abstract !== undefined) entry.abstract = data.abstract;
	if (data.mode !== undefined && kCodexModes.includes(data.mode)) entry.mode = data.mode;

	SaveCodex(stContext);
	return entry;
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
// Sentinel Injection
// =========================

const kCodexInjectKey = "ILS_Codex";

// Composes the text of all entries selected for injection.
function GetCodexInjectionText(stContext)
{
	const entries = GetCodexEntries(stContext).filter(entry => entry.mode !== "none");

	const parts = [];
	for (const entry of entries)
	{
		const content = ((entry.mode === "short") ? entry.short : entry.detailed) ?? "";
		if (content.trim() === "")
			continue;
		const title = (entry.title ?? "").trim();
		parts.push(title !== "" ? `${title}\n${content.trim()}` : content.trim());
	}

	return parts.join("\n\n");
}

// Called when a real (non-background) generation starts: primes the Codex
// content into an extension prompt slot so it is included even when the
// sentinel box is missing from the preset. Chat completion APIs only, as
// text completion prompts bake extension prompts into the string, which
// would double-inject when the sentinel is also present.
export function PrimeCodexInjection()
{
	const stContext = SillyTavern.getContext();
	const ilsSettings = GetCurrentSettings();

	if ((stContext.mainApi ?? "").toLowerCase() !== "openai")
		return;

	const text = GetCodexInjectionText(stContext);
	if (text === "")
	{
		stContext.setExtensionPrompt(kCodexInjectKey, "", 0, 0);
		return;
	}

	const depth = Math.max(0, Number(ilsSettings.codexDepth) || 4);
	stContext.setExtensionPrompt(kCodexInjectKey, text, 0, depth, false, "system"); // 0 = extension_prompt_types.IN_PROMPT
}

function ClearCodexInjection(stContext)
{
	stContext.setExtensionPrompt(kCodexInjectKey, "", 0, 0);
}

// Replaces the sentinel message in the final assembled prompt with the
// injected Codex content. `chat` may be a messages array (chat completion)
// or a flat string (text completion). When the sentinel is absent, the
// extension prompt primed at generation start does the injecting instead.
export function ApplyCodexInjection(prompt)
{
	const settings = GetCurrentSettings();
	const sentinel = (typeof settings.codexSentinel === "string") ? settings.codexSentinel.trim() : "";
	if (sentinel === "")
		return prompt;

	const stContext = SillyTavern.getContext();
	const injectedText = GetCodexInjectionText(stContext);

	// Chat completion: messages array, replace the sentinel message keeping its role
	if (Array.isArray(prompt))
	{
		const index = prompt.findIndex(message => typeof message?.content === "string" && message.content.includes(sentinel));

		// Clear the primed extension prompt: the injection either happened
		// through the sentinel or through the extension prompt already.
		ClearCodexInjection(stContext);

		if (index === -1)
		{
			// No sentinel: the primed extension prompt did the injecting
			if (injectedText !== "")
				console.info("[ILS] Sentinel box not found in the prompt, Codex injected via extension prompt instead.");
			return prompt;
		}

		if (injectedText !== "")
			prompt[index] = { ...prompt[index], content: injectedText };
		else
			prompt.splice(index, 1); // Nothing to inject, remove the sentinel so no placeholder leaks
		return prompt;
	}

	// Text completion: flat string
	if (typeof prompt === "string")
	{
		if (!prompt.includes(sentinel))
		{
			// No sentinel: the primed extension prompt did the injecting
			ClearCodexInjection(stContext);
			return prompt;
		}

		const result = prompt.replaceAll(sentinel, injectedText);
		ClearCodexInjection(stContext);
		return result;
	}

	return prompt;
}

// =========================
// Codex Drawer
// =========================

let gCodexInjected = false;

export function InjectCodexPanel()
{
	if (gCodexInjected)
		return;

	const holder = document.getElementById("top-settings-holder");
	if (!holder)
		return;

	// No wrapper drawer element and no top bar button: the panel is driven
	// entirely by the Scene Index top button, so the top bar layout is
	// untouched (the panel itself is position:fixed when open).
	const drawer = document.createElement("div");
	drawer.id = "codex-panel";
	drawer.className = "drawer-content fillRight closedDrawer";
	drawer.innerHTML = `
		<div class="ils_scene_panel_toolbar">
			<div id="codex_panel_title">Codex</div>
			<div id="codex_panel_count" title="Number of entries"></div>
			<div id="codex_panel_total" title="Tokens of the entries injected into prompts (based on their selected visibility)">~0t</div>
			<div id="codex_panel_pin" class="interactable fa-solid fa-thumbtack" title="Pin panel open"></div>
		</div>
		<div id="codex_panel_scroll" class="scrollableInner"></div>
		<div class="codex_panel_bottom">
			<div id="codex_add_btn" class="menu_button menu_button_icon interactable" title="Create a new Codex entry">
				<i class="fa-solid fa-plus"></i>
				<span>Add new entry</span>
			</div>
			<div id="codex_search_btn" class="menu_button menu_button_icon interactable" title="Ask the LLM which entries are relevant to the current moment (coming soon)">
				<i class="fa-solid fa-magnifying-glass"></i>
				<span>Find Relevant Entries</span>
			</div>
			<div id="codex_auto_btn" class="menu_button menu_button_icon interactable" title="Automatic Codex search (coming soon)">
				<i class="fa-solid fa-bolt"></i>
				<span>Auto</span>
			</div>
		</div>`;

	holder.appendChild(drawer);

	// The Codex drawer has no top bar button of its own: it is opened and
	// closed together with the Scene Index panel (see SyncDrawersFromScene).
	$('#codex_panel_pin').on('click', function()
	{
		const pinned = $('#codex-panel').toggleClass('pinnedOpen').hasClass('pinnedOpen');
		$(this).toggleClass('ils_panel_pinned', pinned);
	});

	$('#codex_add_btn').on('click', () => OpenCodexEntryEditor(null));
	$('#codex_search_btn').on('click', () => ShowWarning("The Codex AI search is not implemented yet."));
	$('#codex_auto_btn').on('click', () => ShowWarning("The Codex AI search is not implemented yet."));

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
	const panel = $(scroll);
	panel.empty();

	const countEl = document.getElementById("codex_panel_count");
	if (countEl)
		countEl.textContent = entries.length + (entries.length === 1 ? " entry" : " entries");

	for (const entry of entries)
	{
		const row = document.createElement("div");
		row.className = "codex_panel_row";
		row.setAttribute("data-uid", entry.uid);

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

		// Tooltip shows the short description
		row.title = entry.short || "";

		// Click anywhere else on the row opens the editor
		row.addEventListener("click", (e) =>
		{
			if (e.target.closest(".codex_panel_btn"))
				return;
			OpenCodexEntryEditor(entry.uid);
		});

		row.appendChild(contentCol);
		row.appendChild(buttonRow);
		panel.append(row);
	}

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

async function OpenCodexEntryEditor(uid)
{
	try
	{
		await OpenCodexEntryEditorInner(uid);
	}
	catch (e)
	{
		ShowError("Codex entry editor failed.", e);
	}
}

async function OpenCodexEntryEditorInner(uid)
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

	if (entry)
	{
		titleInput.value = entry.title;
		shortInput.value = entry.short;
		detailedInput.value = entry.detailed;
		keywordsInput.value = entry.keywords;
		abstractInput.value = entry.abstract;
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
