// SillyTavern - Inline Summary Extension - AI Scene Search

// =========================
// Includes/API/Globals
// =========================

import
{
	kExtraDataKey,
	kAbstractKey,
	kKeywordsKey,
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

// Lightweight English stemming: returns the set of stem candidates for a
// word so morphological variants still match each other (dream/dreams/
// dreamed/dreaming). A trailing doubled consonant variant covers words
// like running -> runn -> run.
function GetStemCandidates(word)
{
	const candidates = new Set([word]);

	let stem = word;
	if (stem.length > 4 && stem.endsWith("ies"))
		stem = stem.slice(0, -3) + "y"; // studies -> study
	else if (stem.length > 4 && stem.endsWith("ves"))
		stem = stem.slice(0, -3) + "f"; // knives -> knife
	else if (stem.length > 5 && stem.endsWith("ing"))
		stem = stem.slice(0, -3); // dreaming -> dream
	else if (stem.length > 4 && stem.endsWith("ed"))
		stem = stem.slice(0, -2); // dreamed -> dream
	else if (stem.length > 4 && stem.endsWith("es"))
		stem = stem.slice(0, -2); // boxes -> box
	else if (stem.length > 3 && stem.endsWith("s"))
		stem = stem.slice(0, -1); // dreams -> dream

	candidates.add(stem);

	if (stem.length > 3 && stem.endsWith("e"))
		candidates.add(stem.slice(0, -1)); // knife -> knif (matches knives)

	if (stem.length > 3 && stem[stem.length - 1] === stem[stem.length - 2])
		candidates.add(stem.slice(0, -1)); // running -> runn -> run

	return candidates;
}

// True if any keyword of any hidden scene matches the newest content
// (the pending user message text and the AI response behind it). Single
// words match leniently through stemming; multi-word keywords must appear
// as the exact phrase.
function KeywordMatchTriggered(stContext, pendingText)
{
	const chat = stContext.chat;

	let deltaParts = [];
	if (chat.length > 0)
	{
		deltaParts = chat.slice(-2).map(msg =>
		{
			if (HasOriginalMessages(msg))
			{
				const { header, body } = SplitSceneMes(msg.mes);
				return (header !== "" ? header + " " : "") + body;
			}
			return msg.mes;
		});
	}

	if (pendingText)
		deltaParts.push(pendingText);

	const deltaText = NormalizeMatchText(deltaParts.join(" "));
	if (deltaText === "")
		return false;

	// Stem candidates for every word of the delta text
	const deltaStems = new Set();
	for (const word of deltaText.split(" "))
	{
		if (word === "")
			continue;
		for (const stem of GetStemCandidates(word))
			deltaStems.add(stem);
	}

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

			// Multi-word keywords: exact phrase match
			if (keyword.includes(" "))
			{
				const boundaryRegex = new RegExp(`(^|\\s)${keyword.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}($|\\s)`);
				if (boundaryRegex.test(deltaText))
					return true;
				continue;
			}

			// Single-word keywords: stemmed match
			for (const stem of GetStemCandidates(keyword))
			{
				if (deltaStems.has(stem))
					return true;
			}
		}
	}

	return false;
}

// =========================
// Pre-Send Interception
// =========================
// The auto search must NEVER run nested inside ST's Generate() (shared
// generation globals get polluted). Instead, the send trigger itself is
// intercepted before Generate is ever entered: the search runs to full
// completion first, then the send is re-triggered natively.

let gInterceptionInstalled = false;
let gSuppressNextSend = false;

function HandleInterceptedSend(e)
{
	// Re-triggered send after a search, let it through untouched
	if (gSuppressNextSend)
	{
		gSuppressNextSend = false;
		return;
	}

	// A generation is already streaming: ST handles queued sends natively,
	// never intercept mid-generation
	if ($("#mes_stop").css("display") !== "none")
		return;

	if (IsOperationLockEngaged())
		return;

	const mode = GetAutoSearchMode();
	if (mode === "off")
		return;

	const stContext = SillyTavern.getContext();
	const chat = stContext.chat;
	const pendingText = String($("#send_textarea").val() ?? "").trim();
	const lastMessage = chat[chat.length - 1];

	// Empty input with the last message from the character is ST's native
	// "continue": no new content, so no search is warranted.
	if (pendingText === "" && lastMessage && !lastMessage.is_user)
		return;

	const ilsInstance = GetILSInstance();
	const ilsSettings = GetCurrentSettings();

	// Ensure baselines exist
	ilsInstance.autoSearchLastMsgCount ??= chat.length;
	ilsInstance.autoSearchSends ??= 0;

	const messagesSinceSearch = Math.max(0, chat.length - Number(ilsInstance.autoSearchLastMsgCount));

	let shouldSearch = false;
	switch (mode)
	{
		case "everyTurn":
			shouldSearch = true;
			break;
		case "afterMessages":
			shouldSearch = messagesSinceSearch >= Math.max(1, Number(ilsSettings.autoSearchMessageDepth) || 5);
			break;
		case "keywords":
			shouldSearch = KeywordMatchTriggered(stContext, pendingText);
			break;
	}

	// Staleness fallback: force a search after too many sends without one
	const staleness = Math.max(0, Number(ilsSettings.autoSearchStalenessDepth) || 0);
	if (!shouldSearch && staleness > 0 && ilsInstance.autoSearchSends >= staleness)
		shouldSearch = true;

	if (!shouldSearch)
	{
		// Count this send for the staleness fallback
		ilsInstance.autoSearchSends = (Number(ilsInstance.autoSearchSends) || 0) + 1;
		return;
	}

	// Hold the send, run the search to completion, then replay it natively.
	// The two generations never overlap.
	e.preventDefault();
	e.stopPropagation();

	RunSceneSearch(true).finally(() =>
	{
		gSuppressNextSend = true;
		$("#send_but").trigger("click");
	});
}

export function SetupAutoSearchInterception()
{
	if (gInterceptionInstalled)
		return;
	gInterceptionInstalled = true;

	// Capture phase so we run before ST's own handlers
	document.addEventListener("click", (e) =>
	{
		if (!(e.target instanceof Element) || !e.target.closest("#send_but"))
			return;

		HandleInterceptedSend(e);
	}, true);

	document.addEventListener("keydown", (e) =>
	{
		if (e.key !== "Enter" || e.shiftKey || e.ctrlKey || e.altKey || e.metaKey)
			return;

		if (!(e.target instanceof Element) || e.target.id !== "send_textarea")
			return;

		HandleInterceptedSend(e);
	}, true);
}

// =========================
// AI Scene Search Main
// =========================

function UpdateSearchBaselines(stContext, ilsInstance)
{
	ilsInstance.autoSearchLastMsgCount = stContext.chat.length;
	ilsInstance.autoSearchSends = 0;
}

// Performs the search generation via the connection-manager's side-profile
// request service: the configured profile is used directly, without ever
// changing SillyTavern's currently active connection.
async function GenerateSearchResponseViaService(stContext, ilsSettings, promptMsg)
{
	const profiles = stContext.extensionSettings?.connectionManager?.profiles ?? [];
	const profile = profiles.find(p => p.name === ilsSettings.searchProfileName);
	if (!profile)
		throw new Error(`Connection profile '${ilsSettings.searchProfileName}' not found.`);

	const maxTokens = (ilsSettings.tokenLimit > 0) ? ilsSettings.tokenLimit : 1024;

	// Text completion profiles take a single prompt string, chat completion takes messages
	const isTextGen = profile.api === "textgenerationwebui";
	const prompt = isTextGen
		? promptMsg.map(msg => msg.content).join("\n")
		: promptMsg;

	const result = await stContext.ConnectionManagerRequestService.sendRequest(profile.id, prompt, maxTokens);
	return String(result?.content ?? "");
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
			scenes.push({ msgIndex: i, abstract, tokens: Number(msg.extra?.token_count) || 0 });
	}

	if (scenes.length === 0)
	{
		if (!isAuto)
			ShowWarning("No scenes with abstracts to search.\n(Generate summaries first, legacy scenes without abstracts are skipped.)");
		return false;
	}

	// Collect the most recent messages as context, walking from the bottom of
	// the chat (depth 0) up to the depth limit. The first summarized scene
	// message reached ends the walk: it is included (header + body) and
	// nothing above it, so older scenes never leak into the context. If the
	// limit is reached on normal messages alone, no scene is sent.
	const depth = Math.max(0, Number(ilsSettings.searchMsgDepth) || 0);
	const contextMessages = [];
	let normalCount = 0;
	for (let i = stContext.chat.length - 1; i >= 0; --i)
	{
		const msg = stContext.chat[i];
		if (msg.is_system || !msg.mes || msg.mes.trim() === "")
			continue;

		if (HasOriginalMessages(msg))
		{
			// Scene reached: include only this scene and stop
			const { header, body } = SplitSceneMes(msg.mes);
			const text = (header !== "" ? header + "\n" : "") + body;
			contextMessages.unshift({ content: text.trim(), role: msg.is_user ? "user" : "assistant" });
			break;
		}

		contextMessages.unshift({ content: msg.mes.trim(), role: msg.is_user ? "user" : "assistant" });
		++normalCount;

		if (normalCount >= depth)
			break;
	}

	ilsInstance.operationLock = true;
	stContext.deactivateSendButtons();

	// Block input while the search is running (manual or auto, the send is
	// replayed after it completes in the auto case)
	const sendTextarea = $("#send_textarea");
	sendTextarea.prop("readonly", true);

	let success = false;

	try
	{
		const profileShim = {
			useDifferentProfile: ilsSettings.searchProfileName !== "<None>" && ilsInstance.connProfEnabled,
			profileName: ilsSettings.searchProfileName,
			useDifferentApiPreset: false,
			apiPresets: {},
		};

		// Prefer a side-profile request: performs the generation with the
		// configured profile without ever changing SillyTavern's active connection.
		const useService = (ilsSettings.searchProfileName !== "<None>")
			&& ilsInstance.connProfEnabled
			&& !!stContext.ConnectionManagerRequestService;

		let profileSwap = null;
		if (!useService)
		{
			// Fallback: swap to the search connection profile for the call
			profileSwap = await SwapToSummaryProfile(stContext, ilsInstance, profileShim);
			if (!profileSwap.success)
				throw null; // Error already shown by the swap helper
		}

		try
		{
			const promptMsg = MakeSearchPrompt(scenes, contextMessages, ilsSettings);
			let responseText = "";
			let isOk = true;

			if (useService)
			{
				responseText = await GenerateSearchResponseViaService(stContext, ilsSettings, promptMsg);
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

			// Parse and validate: only indexes that were in the candidate list are applied
			const entries = ParseSearchResponse(responseText);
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
			if (profileSwap)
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
		sendTextarea.prop("readonly", false);
		stContext.activateSendButtons();
		ilsInstance.operationLock = false;
	}

	return success;
}
