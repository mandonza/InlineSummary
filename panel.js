// SillyTavern - Inline Summary Extension - Scene Index Panel

// =========================
// Includes/API/Globals
// =========================

import { doNavbarIconClick } from "../../../../script.js";

import
{
	kExtraDataKey,
	kAbstractKey,
	GetILSInstance,
	IsOperationLockEngaged,
	SplitSceneMes,
} from './common.js';

import
{
	HasOriginalMessages
} from './index.js';

import
{
	HandleTopButtonForCodex,
	RebuildCodexPanel,
} from './codex.js';

import
{
	RunCodexEntrySearch,
} from './search.js';

import
{
	GetAutoSearchMode,
	SetAutoSearchMode,
} from './settings.js';

import
{
	RunSceneSearch
} from './search.js';

// =========================
// Panel Injection
// =========================

let gPanelInjected = false;

export function InjectScenePanel()
{
	if (gPanelInjected)
		return;

	const holder = document.getElementById("top-settings-holder");
	if (!holder)
	{
		console.error("[ILS] Could not find '#top-settings-holder' to inject the Scene Index panel.");
		return;
	}

	const drawer = document.createElement("div");
	drawer.id = "ils-drawer";
	drawer.className = "drawer";
	drawer.innerHTML = `
		<div class="drawer-toggle drawer-header">
			<div class="drawer-icon fa-solid fa-list-ul fa-fw closedIcon" title="Scene Index"></div>
		</div>
		<div id="ils-scene-panel" class="drawer-content fillLeft closedDrawer">
			<div class="ils_scene_panel_toolbar">
				<div id="ils_scene_panel_title">Scene Index</div>
				<div id="ils_scene_panel_total" class="ils_total_green" title="Total tokens of scenes included in prompts">~0t</div>
				<div id="ils_scene_panel_pin" class="interactable fa-solid fa-thumbtack" title="Pin panel open"></div>
			</div>
			<div id="ils_scene_panel_scroll" class="scrollableInner"></div>
			<div class="ils_scene_panel_bottom">
				<div id="ils_scene_search_btn" class="menu_button menu_button_icon interactable" title="Ask the LLM which scenes are relevant to the current moment and show only those">
					<i class="fa-solid fa-magnifying-glass"></i>
					<span>Find Relevant Scenes</span>
				</div>
				<div id="ils_scene_auto_btn" class="menu_button menu_button_icon interactable" title="Automatic scene search: off">
					<i class="fa-solid fa-bolt"></i>
					<span>Auto</span>
				</div>
				<div id="ils_scene_auto_menu" class="ils_scene_auto_menu" style="display:none">
					<div class="ils_scene_auto_option interactable" data-mode="off"><i class="fa-solid fa-ban"></i> Off (manual only)</div>
					<div class="ils_scene_auto_option interactable" data-mode="everyTurn"><i class="fa-solid fa-rotate"></i> Every turn</div>
					<div class="ils_scene_auto_option interactable" data-mode="afterMessages"><i class="fa-solid fa-list-ol"></i> After N messages</div>
					<div class="ils_scene_auto_option interactable" data-mode="keywords"><i class="fa-solid fa-key"></i> On keyword match</div>
				</div>
			</div>
		</div>`;

	holder.appendChild(drawer);

	// ST's auto-binding only covers drawers present at load, bind manually.
	// The top button opens both panels; only unpinned panels are closed by it.
	$('#ils-drawer .drawer-toggle').on('click', function()
	{
		const scenePanel = $('#ils-scene-panel');
		if (!scenePanel.hasClass('openDrawer') || !scenePanel.hasClass('pinnedOpen'))
		{
			doNavbarIconClick.call(this);
		}
		HandleTopButtonForCodex();
		RebuildCodexPanel();
	});
	$('#ils-drawer .drawer-toggle').on('click', function()
	{
		// Rebuild after the open/close toggle settles, if the panel is now open and dirty.
		setTimeout(() =>
		{
			if ($('#ils-scene-panel').hasClass('openDrawer'))
			{
				const ilsInstance = GetILSInstance();
				if (ilsInstance.panelDirty)
					RebuildScenePanel();
			}
		}, 50);
	});

	// Pin toggle: keeps the drawer open when other drawers open or the user clicks elsewhere.
	// Uses ST's own 'pinnedOpen' / 'drawerPinnedOpen' classes so its auto-close logic respects it.
	$('#ils_scene_panel_pin').on('click', function()
	{
		const pinned = $('#ils-scene-panel').toggleClass('pinnedOpen').hasClass('pinnedOpen');
		$('#ils-drawer .drawer-icon').toggleClass('drawerPinnedOpen', pinned);
		$(this).toggleClass('ils_panel_pinned', pinned);
	});

	// AI Scene Search trigger
	$('#ils_scene_search_btn').on('click', function()
	{
		RunSceneSearch();
	});

	// Auto search mode selector
	const autoMenu = $('#ils_scene_auto_menu');
	const updateAutoButton = () =>
	{
		const mode = GetAutoSearchMode();
		const modeInfo = {
			off: { icon: "fa-ban", name: "off" },
			everyTurn: { icon: "fa-rotate", name: "every turn" },
			afterMessages: { icon: "fa-list-ol", name: "after N messages" },
			keywords: { icon: "fa-key", name: "on keyword match" },
		};
		const info = modeInfo[mode] ?? modeInfo.off;
		$('#ils_scene_auto_btn').find('i').attr('class', "fa-solid " + info.icon);
		$('#ils_scene_auto_btn').toggleClass('ils_auto_active', mode !== "off");
		$('#ils_scene_auto_btn').attr('title', "Automatic scene search: " + info.name);
		autoMenu.find('.ils_scene_auto_option').each(function()
		{
			$(this).toggleClass('ils_auto_selected', $(this).attr('data-mode') === mode);
		});
	};

	$('#ils_scene_auto_btn').on('click', function(e)
	{
		autoMenu.toggle();
		e.stopPropagation();
	});

	autoMenu.find('.ils_scene_auto_option').on('click', async function(e)
	{
		await SetAutoSearchMode($(this).attr('data-mode'));
		updateAutoButton();
		autoMenu.hide();
		e.stopPropagation();
	});

	// Close the menu when clicking anywhere else
	$(document).on('click', function(e)
	{
		if (!autoMenu.is(':visible'))
			return;
		if ($(e.target).closest('#ils_scene_auto_menu, #ils_scene_auto_btn').length)
			return;
		autoMenu.hide();
	});

	updateAutoButton();

	gPanelInjected = true;
}

// =========================
// Panel Rebuild
// =========================

function GetSceneRowLabel(msgObject)
{
	const { header, body } = SplitSceneMes(msgObject.mes);

	let labelText = header.trim();

	// Legacy fallback: first non-empty line of the body
	if (!labelText)
	{
		for (const line of body.split("\n"))
		{
			const trimmed = line.trim();
			if (trimmed)
			{
				labelText = trimmed;
				break;
			}
		}
	}

	return labelText || "(untitled scene)";
}

export function RebuildScenePanel()
{
	const ilsInstance = GetILSInstance();

	const scroll = document.getElementById("ils_scene_panel_scroll");
	if (!scroll)
		return;

	if (IsOperationLockEngaged())
	{
		ilsInstance.panelDirty = true;
		return;
	}

	// Don't burn cycles rebuilding a drawer the user can't see
	if (!$("#ils-scene-panel").hasClass("openDrawer"))
	{
		ilsInstance.panelDirty = true;
		return;
	}
	ilsInstance.panelDirty = false;

	const stContext = SillyTavern.getContext();
	const panel = $(scroll);
	panel.empty();

	let visibleSceneTokens = 0;

	stContext.chat.forEach((msg, i) =>
	{
		if (!HasOriginalMessages(msg))
			return;

		if (!msg.is_system)
			visibleSceneTokens += Number(msg.extra?.token_count) || 0;

		const row = document.createElement("div");
		row.className = "ils_scene_panel_row";
		row.setAttribute("data-msgid", i);

		const label = document.createElement("div");
		label.className = "ils_scene_panel_label";
		label.textContent = GetSceneRowLabel(msg);

		// Hover tooltip: header text plus the abstract (if present) so the
		// scene's content can be recalled without jumping to it. A reason from
		// the last AI scene search is appended below, if one exists.
		const abstract = (typeof msg[kExtraDataKey]?.[kAbstractKey] === "string") ? msg[kExtraDataKey][kAbstractKey].trim() : "";
		let tooltip = abstract
			? label.textContent + "\n\n" + abstract
			: label.textContent;

		if (ilsInstance.searchReasons && Object.prototype.hasOwnProperty.call(ilsInstance.searchReasons, i))
			tooltip += "\n\nReason: " + (ilsInstance.searchReasons[i] || "(none given)");

		label.title = tooltip;

		// Reserved for future AI-search results
		const matchCol = document.createElement("div");
		matchCol.className = "ils_scene_panel_match";

		const tokens = document.createElement("div");
		tokens.className = "ils_scene_panel_tokens";
		tokens.textContent = "~" + (msg.extra?.token_count ?? "--") + "t";
		tokens.title = "Header + summary body tokens";

		const eye = document.createElement("div");
		eye.className = "ils_scene_panel_btn interactable fa-solid " + (msg.is_system ? "fa-eye-slash" : "fa-eye");
		eye.title = msg.is_system ? "Include scene in prompts" : "Exclude scene from prompts";
		eye.tabIndex = 0;
		eye.addEventListener("click", async () =>
		{
			if (IsOperationLockEngaged())
				return;

			// A manual toggle invalidates the search's reasoning for this scene
			if (ilsInstance.searchReasons)
				delete ilsInstance.searchReasons[i];

			msg.is_system = !msg.is_system;
			$(`.mes[mesid="${i}"]`).attr('is_system', String(msg.is_system));
			await stContext.saveChat();

			eye.className = "ils_scene_panel_btn interactable fa-solid " + (msg.is_system ? "fa-eye-slash" : "fa-eye");
			eye.title = msg.is_system ? "Include scene in prompts" : "Exclude scene from prompts";
		});

		const jump = document.createElement("div");
		jump.className = "ils_scene_panel_btn interactable fa-solid fa-crosshairs";
		jump.title = "Jump to scene";
		jump.tabIndex = 0;
		jump.addEventListener("click", async () =>
		{
			await stContext.executeSlashCommandsWithOptions(`/chat-scrollto ${i}`);
		});

		row.appendChild(label);
		row.appendChild(matchCol);
		row.appendChild(tokens);
		row.appendChild(eye);
		row.appendChild(jump);

		panel.append(row);
	});

	if (panel.children().length === 0)
	{
		const empty = document.createElement("div");
		empty.className = "ils_scene_panel_empty";
		empty.textContent = "No scenes in this chat.";
		panel.append(empty);
	}

	// Update the total token display (green <= 10k, yellow <= 20k, red above)
	const totalEl = document.getElementById("ils_scene_panel_total");
	if (totalEl)
	{
		totalEl.textContent = "~" + visibleSceneTokens + "t";
		totalEl.classList.remove("ils_total_green", "ils_total_yellow", "ils_total_red");
		if (visibleSceneTokens > 20000)
			totalEl.classList.add("ils_total_red");
		else if (visibleSceneTokens > 10000)
			totalEl.classList.add("ils_total_yellow");
		else
			totalEl.classList.add("ils_total_green");
	}
}
