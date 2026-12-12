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
	GetAutoSearchMode,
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
// Auto Search Gate
// =========================

function NormalizeMatchText(text)
{
	return String(text ?? "")
		.toLowerCase()
		.replace(/[^a-z0-9\s']/g, " ")
		.replace(/\s+/g, " ");
}

// True if any keyword of any hidden scene matches the messages added since the last search.
function KeywordMatchTriggered(stContext, ilsInstance)
{
	const chat = stContext.chat;
	const baseline = Number(ilsInstance.autoSearchLastMsgCount);
	const startIndex = Number.isFinite(baseline) ? Math.max(0, Math.min(baseline, chat.length)) : 0;

	if (startIndex >= chat.length)
		return false;

	const deltaText = NormalizeMatchText(chat.slice(startIndex).map(msg =>
	{
		if (HasOriginalMessages(msg))
		{
			const { header, body } = SplitSceneMes(msg.mes);
			return (header !== "" ? header + " " : "") + body;
		}
		return msg.mes;
	}).join(" "));

	if (deltaText === "")
		return false;

	for (const msg of chat)
	{
		// Only hidden scenes matter: visible ones need no trigger
		if (!HasOriginalMessages(msg) || !msg.is_system)
			continue;

		// Scenes with empty keywords are ignored for the keyword check
		const keywordsRaw = (typeof msg[kExtraDataKey]?.[kKeywordsKey] === "string") ? msg[kExtraDataKey][kKeywordsKey] : "";
		for (const rawKeyword of keywordsRaw.split(","))
		{
			const keyword = NormalizeMatchText(rawKeyword);
			if (keyword === "")
				continue;

			const boundaryRegex = new RegExp(`(^|\\s)${keyword.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}($|\\s)`);
			if (boundaryRegex.test(deltaText))
				return true;
		}
	}

	return false;
}

// Evaluates the auto search gate. Called (blocking) from GENERATION_STARTED
// for new user message sends only.
export async function OnAutoSceneSearchTrigger()
{
	const mode = GetAutoSearchMode();
	if (mode === "off")
		return;

	const ilsInstance = GetILSInstance();
	const stContext = SillyTavern.getContext();
	const ilsSettings = GetCurrentSettings();

	// Count this send
	ilsInstance.autoSearchSends = (Number(ilsInstance.autoSearchSends) || 0) + 1;

	// Ensure baselines exist
	ilsInstance.autoSearchLastMsgCount ??= stContext.chat.length;

	const messagesSinceSearch = Math.max(0, stContext.chat.length - Number(ilsInstance.autoSearchLastMsgCount));

	let shouldSearch = false;
	switch (mode)
	{
		case "everyTurn":
			shouldSearch = true;
			break;
		case "afterMessages":
			shouldSearch = messagesSinceSearch >= Math.max(1, Number(ilsSettings.autoSearchMessageDepth) || 10);
			break;
		case "keywords":
			shouldSearch = KeywordMatchTriggered(stContext, ilsInstance);
			break;
	}

	// Staleness fallback: force a search after too many sends without one
	const staleness = Math.max(0, Number(ilsSettings.autoSearchStalenessDepth) || 0);
	if (!shouldSearch && staleness > 0 && ilsInstance.autoSearchSends >= staleness)
		shouldSearch = true;

	if (!shouldSearch)
		return;

	await RunSceneSearch(true);
}

// =========================
// AI Scene Search Main
// =========================

function UpdateSearchBaselines(stContext, ilsInstance)
{
	ilsInstance.autoSearchLastMsgCount = stContext.chat.length;
	ilsInstance.autoSearchSends = 0;
}

// Selects which scenes are relevant to the current moment of the story and
// makes exactly those visible (all other scenes hidden, normal messages untouched).
export async function RunSceneSearch(isAuto = false)
{
	const ilsInstance = GetILSInstance();
	if (IsOperationLockEngaged())
		return false;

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
		if (!isAuto)
			ShowWarning("No scenes with abstracts to search.\n(Generate summaries first, legacy scenes without abstracts are skipped.)");
		return false;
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

			// Session-only selection reasons (removed when manually unpicked or by a later search)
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
			UpdateSearchBaselines(stContext, ilsInstance);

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
