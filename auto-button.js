// SillyTavern - Inline Summary Extension - Auto Mode Button
// Shared component for the Scene Index / Codex panels' Auto button:
// bolt button + mode dropdown, one instance per panel, zero duplication.

// =========================
// Includes/API/Globals
// =========================

const kAutoModeInfo = {
	off: { icon: "fa-ban", name: "off" },
	everyTurn: { icon: "fa-rotate", name: "every turn" },
	afterMessages: { icon: "fa-list-ol", name: "after N messages" },
	keywords: { icon: "fa-key", name: "on keyword match" },
};

// =========================
// Component
// =========================

// Wires an Auto button + mode dropdown pair. `getMode`/`setMode` are the
// per-panel settings accessors, so each panel keeps an independent mode.
export function SetupAutoModeButton({ buttonId, menuId, label, getMode, setMode })
{
	const button = $(`#${buttonId}`);
	const menu = $(`#${menuId}`);

	const update = () =>
	{
		const mode = getMode();
		const info = kAutoModeInfo[mode] ?? kAutoModeInfo.off;
		button.find('i').attr('class', "fa-solid " + info.icon);
		button.toggleClass('ils_auto_active', mode !== "off");
		button.attr('title', `${label}: ${info.name}`);
		menu.find('.ils_scene_auto_option').each(function()
		{
			$(this).toggleClass('ils_auto_selected', $(this).attr('data-mode') === mode);
		});
	};

	button.on('click', function(e)
	{
		menu.toggle();
		e.stopPropagation();
	});

	menu.find('.ils_scene_auto_option').on('click', async function(e)
	{
		await setMode($(this).attr('data-mode'));
		update();
		menu.hide();
		e.stopPropagation();
	});

	// Close the menu when clicking anywhere else
	$(document).on('click', function(e)
	{
		if (!menu.is(':visible'))
			return;
		if ($(e.target).closest(`#${menuId}, #${buttonId}`).length)
			return;
		menu.hide();
	});

	update();
}
