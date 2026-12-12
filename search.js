// SillyTavern - Inline Summary Extension - AI Scene Search

// =========================
// Includes/API/Globals
// =========================

import
{
	kExtraDataKey,
	kAbstractKey,
	GetILSInstance,
	IsOperationLockEngaged,
	ShowError,
	ShowWarning,
	SplitSceneMes,
} from './common.js';

import
{
	GetCurrentSettings,
} from './settings.js';

import
{
	HasOriginalMessages,
	SwapToSummaryProfile,
	SwapBackFromSummaryProfile,
} from './index.js';

import
{
	MakeSearchPrompt,
	StartGenerate,
	FinishGenerate,
	ParseSearchResponse,
} from './generate.js';

import
{
	RebuildScenePanel
} from './panel.js';

// =========================
// AI Scene Search Main
// =========================

// Selects which scenes are relevant to the current moment of the story and
// makes exactly those visible (all other scenes hidden, normal messages untouched).
export async function RunSceneSearch()
{
	const ilsInstance = GetILSInstance();
	if (IsOperationLockEngaged())
		return;

	const stContext = SillyTavern.getContext();
	const ilsSettings = GetCurrentSettings();

	// Collect candidate scenes: structured scenes with a non-empty abstract.
	// Legacy scenes without abstracts are skipped.
	const scenes = [];
	for (let i = 0; i < stContext.chat.length; ++i)
	{
		const msg = stContext.chat[i];
		if (!HasOriginalMessages(msg))
			continue;

		const abstract = (typeof msg[kExtraDataKey]?.[kAbstractKey] === "string") ? msg[kExtraDataKey][kAbstractKey].trim() : "";
		if (abstract !== "")
			scenes.push({ msgIndex: i, abstract });
	}

	if (scenes.length === 0)
	{
		ShowWarning("No scenes with abstracts to search.\n(Generate summaries first, legacy scenes without abstracts are skipped.)");
		return;
	}

	// Collect the most recent non-hidden messages as context.
	// Scene messages contribute their header + body without the internal delimiter.
	const depth = Math.max(0, Number(ilsSettings.searchMsgDepth) || 0);
	const contextMessages = [];
	for (let i = stContext.chat.length - 1; i >= 0 && contextMessages.length < depth; --i)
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

	ilsInstance.operationLock = true;
	stContext.deactivateSendButtons();

	let success = false;

	try
	{
		// Swap to the search connection profile if one is configured
		const profileShim = {
			useDifferentProfile: ilsSettings.searchProfileName !== "<None>" && ilsInstance.connProfEnabled,
			profileName: ilsSettings.searchProfileName,
			useDifferentApiPreset: false,
			apiPresets: {},
		};

		const profileSwap = await SwapToSummaryProfile(stContext, ilsInstance, profileShim);
		if (!profileSwap.success)
			throw null; // Error already shown by the swap helper

		try
		{
			const promptMsg = MakeSearchPrompt(scenes, contextMessages, ilsSettings);
			const genStart = await StartGenerate(stContext, promptMsg, 0);
			const genResponse = await FinishGenerate(stContext, genStart);

			if (!genResponse.isOk)
				throw new Error("Failed to get a response from the LLM.");

			// Parse and validate: only indexes that were in the candidate list are applied
			const entries = ParseSearchResponse(genResponse.mainMsg);
			const reasons = {};
			for (const entry of entries)
			{
				if (scenes.some(scene => scene.msgIndex === entry.index))
					reasons[entry.index] = entry.reason;
			}

			// Session-only selection reasons (cleared on chat change or manual eye toggle)
			ilsInstance.searchReasons = reasons;

			// Apply: selected scenes visible, all other scenes hidden, normal messages untouched
			for (let i = 0; i < stContext.chat.length; ++i)
			{
				const msg = stContext.chat[i];
				if (!HasOriginalMessages(msg))
					continue;

				msg.is_system = !Object.prototype.hasOwnProperty.call(reasons, i);
				$(`.mes[mesid="${i}"]`).attr('is_system', String(msg.is_system));
			}

			await stContext.saveChat();
			RebuildScenePanel();

			const selectedCount = Object.keys(reasons).length;
			if (selectedCount === 0)
				ShowWarning("The scene search selected no relevant scenes. All scenes have been hidden.");
			else
				toastr.success(`[ILS] Scene search complete: ${selectedCount} of ${scenes.length} scenes are now visible.`);

			success = true;
		}
		finally
		{
			await SwapBackFromSummaryProfile(stContext, profileSwap, profileShim);
		}
	}
	catch (e)
	{
		if (e)
			ShowError("AI Scene Search failed.", e);
	}
	finally
	{
		stContext.activateSendButtons();
		ilsInstance.operationLock = false;
	}

	return success;
}
