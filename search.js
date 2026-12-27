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
	GetCodexAutoSearchMode,
} from './settings.js';

import
{
	GetCodexEntries,
	ApplyCodexSearchSelection,
} from './codex.js';

import
{
	HasOriginalMessages,
	SwapToSummaryProfile,
	SwapBackFromSummaryProfile,
} from './index.js';

import
{
	MakeSearchPrompt,
	MakeCodexSearchPrompt,
	StartGenerate,
	FinishGenerate,
	ParseSearchResponse,
	ParseCodexSearchResponse,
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

// Builds the normalized delta text (last two chat messages) and its stem
// set. Returns null when there is nothing to match against.
function GetDeltaData(stContext)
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

	const deltaText = NormalizeMatchText(deltaParts.join(" "));
	if (deltaText === "")
		return null;

	const deltaStems = new Set();
	for (const word of deltaText.split(" "))
	{
		if (word === "")
			continue;
		for (const stem of GetStemCandidates(word))
			deltaStems.add(stem);
	}

	return { deltaText, deltaStems };
}

// True if the comma-separated keywords list hits the delta. Single words
// match leniently through stemming; multi-word keywords must appear as the
// exact phrase.
function KeywordsHit(keywordsRaw, delta)
{
	for (const rawKeyword of keywordsRaw.split(","))
	{
		const keyword = NormalizeMatchText(rawKeyword);
		if (keyword === "")
			continue;

		// Multi-word keywords: exact phrase match
		if (keyword.includes(" "))
		{
			const boundaryRegex = new RegExp(`(^|\\s)${keyword.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}($|\\s)`);
			if (boundaryRegex.test(delta.deltaText))
				return true;
			continue;
		}

		// Single-word keywords: stemmed match
		for (const stem of GetStemCandidates(keyword))
		{
			if (delta.deltaStems.has(stem))
				return true;
		}
	}
	return false;
}

// True if any keyword of any not-injected Codex entry matches the newest
// content: a possible relevant entry that is currently not selected, so the
// AI search should run to confirm.
function CodexKeywordMatchTriggered(stContext)
{
	const delta = GetDeltaData(stContext);
	if (!delta)
		return false;

	for (const entry of GetCodexEntries(stContext))
	{
		// Only entries not currently injected matter: they are the ones a
		// search could newly surface
		if (entry.mode !== "none")
			continue;

		const keywordsRaw = (typeof entry.keywords === "string") ? entry.keywords : "";
		if (keywordsRaw && KeywordsHit(keywordsRaw, delta))
			return true;
	}

	return false;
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
// (the pending user message and the AI response behind it). Single words
// match leniently through stemming; multi-word keywords must appear as the
// exact phrase.
function KeywordMatchTriggered(stContext)
{
	const chat = stContext.chat;
	for (const msg of chat)
	{
		// Only hidden scenes matter: visible ones need no trigger
		if (!HasOriginalMessages(msg) || !msg.is_system)
			continue;

		// Scenes with empty keywords are ignored for the keyword check
		const keywordsRaw = (typeof msg[kExtraDataKey]?.[kKeywordsKey] === "string") ? msg[kExtraDataKey][kKeywordsKey] : "";
		if (keywordsRaw && KeywordsHit(keywordsRaw, GetDeltaData(stContext)))
			return true;
	}

	return false;
}

// =========================
// Auto Search Gate (ST generation interceptor)
// =========================
// The gate runs inside ST's generation interceptor (manifest
// generate_interceptor), which ST awaits AFTER the outgoing history is
// assembled and BEFORE the prompt is combined - the sanctioned blocking
// point. The pending user message is already part of the chat here, so
// the keyword delta (last two messages) always contains it.

// Evaluates the auto search gate. Called from the generation interceptor.
export async function RunAutoSceneSearchGate()
{
	const mode = GetAutoSearchMode();
	if (mode === "off")
		return;

	if (IsOperationLockEngaged())
		return;

	const stContext = SillyTavern.getContext();
	const chat = stContext.chat;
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
			shouldSearch = KeywordMatchTriggered(stContext);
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

	await RunSceneSearch(true);
}

// =========================
// Codex Auto Search Gate
// =========================
// Independent from the scene gate: its own mode, baselines and counters, so
// auto searches can run for scenes and entries separately.

// Evaluates the auto search gate for Codex entries. Called from the
// generation interceptor.
export async function RunAutoCodexSearchGate()
{
	const mode = GetCodexAutoSearchMode();
	if (mode === "off")
		return;

	if (IsOperationLockEngaged())
		return;

	const stContext = SillyTavern.getContext();
	const ilsInstance = GetILSInstance();
	const ilsSettings = GetCurrentSettings();

	// Ensure baselines exist
	ilsInstance.codexAutoSearchLastMsgCount ??= stContext.chat.length;
	ilsInstance.codexAutoSearchSends ??= 0;

	const messagesSinceSearch = Math.max(0, stContext.chat.length - Number(ilsInstance.codexAutoSearchLastMsgCount));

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
			shouldSearch = CodexKeywordMatchTriggered(stContext);
			break;
	}

	// Staleness fallback: force a search after too many sends without one
	const staleness = Math.max(0, Number(ilsSettings.autoSearchStalenessDepth) || 0);
	if (!shouldSearch && staleness > 0 && ilsInstance.codexAutoSearchSends >= staleness)
		shouldSearch = true;

	if (!shouldSearch)
	{
		// Count this send for the staleness fallback
		ilsInstance.codexAutoSearchSends = (Number(ilsInstance.codexAutoSearchSends) || 0) + 1;
		return;
	}

	await RunCodexEntrySearch(true);
}

// =========================
// AI Scene Search Main
// =========================

function UpdateSearchBaselines(stContext, ilsInstance)
{
	ilsInstance.autoSearchLastMsgCount = stContext.chat.length;
	ilsInstance.autoSearchSends = 0;
}

function UpdateCodexSearchBaselines(stContext, ilsInstance)
{
	ilsInstance.codexAutoSearchLastMsgCount = stContext.chat.length;
	ilsInstance.codexAutoSearchSends = 0;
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

	const maxTokens = (ilsSettings.tokenLimit > 0) ? ilsSettings.tokenLimit : (Number(ilsSettings.sceneSearchMaxTokens) || 4096);
	const reasoningEffort = ilsSettings.sceneSearchReasoningEffort || "max";

	// Text completion profiles take a single prompt string, chat completion takes messages
	const isTextGen = profile.api === "textgenerationwebui";
	const prompt = isTextGen
		? promptMsg.map(msg => msg.content).join("\n")
		: promptMsg;

	const result = await stContext.ConnectionManagerRequestService.sendRequest(
		profile.id, prompt, maxTokens, undefined,
		{ reasoning_effort: reasoningEffort, include_reasoning: true });
	return String(result?.content ?? "");
}

// Collects the most recent messages as search context, walking from the
// bottom of the chat (depth 0) up to the depth limit. The first summarized
// scene message reached ends the walk: it is included (header + body) and
// nothing above it, so older scenes never leak into the context. If the
// limit is reached on normal messages alone, no scene is sent.
function CollectSearchContext(stContext, depth)
{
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

	return contextMessages;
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

	// Collect the most recent messages as search context
	const depth = Math.max(0, Number(ilsSettings.searchMsgDepth) || 0);
	const contextMessages = CollectSearchContext(stContext, depth);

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

// =========================
// Codex AI Search
// =========================

// Selects which Codex entries are relevant to the current moment of the
// story and for each one whether the short or detailed description fits.
// Selected entries get their mode set; unselected entries are set to none.
export async function RunCodexEntrySearch(isAuto = false)
{
	const ilsInstance = GetILSInstance();
	if (IsOperationLockEngaged())
		return false;

	const stContext = SillyTavern.getContext();
	const ilsSettings = GetCurrentSettings();

	// Candidates: entries with a non-empty abstract. Entries without one are
	// skipped - they cannot be judged intelligently.
	const entries = GetCodexEntries(stContext)
		.filter(entry => (entry.abstract ?? "").trim() !== "")
		.map(entry => ({ uid: entry.uid, abstract: entry.abstract.trim() }));

	if (entries.length === 0)
	{
		if (!isAuto)
			ShowWarning("No Codex entries with abstracts to search.");
		return false;
	}

	// Same context walk as the scene search
	const depth = Math.max(0, Number(ilsSettings.searchMsgDepth) || 0);
	const contextMessages = CollectSearchContext(stContext, depth);

	ilsInstance.operationLock = true;
	stContext.deactivateSendButtons();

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
			profileSwap = await SwapToSummaryProfile(stContext, ilsInstance, profileShim);
			if (!profileSwap.success)
				throw null; // Error already shown by the swap helper
		}

		try
		{
			const promptMsg = MakeCodexSearchPrompt(entries, contextMessages, ilsSettings);
			let responseText = "";
			let isOk = true;

			if (useService)
			{
				const profiles = stContext.extensionSettings?.connectionManager?.profiles ?? [];
				const profile = profiles.find(p => p.name === ilsSettings.searchProfileName);
				if (!profile)
					throw new Error(`Connection profile '${ilsSettings.searchProfileName}' not found.`);

				const maxTokens = (ilsSettings.tokenLimit > 0) ? ilsSettings.tokenLimit : (Number(ilsSettings.codexSearchMaxTokens) || 4096);
				const reasoningEffort = ilsSettings.codexSearchReasoningEffort || "max";
				const isTextGen = (stContext.mainApi ?? "").toLowerCase() !== "openai";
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

			// Parse and validate: only uids that were in the candidate list are applied
			const parsed = ParseCodexSearchResponse(responseText);
			const selections = {};
			for (const item of parsed)
			{
				if (entries.some(entry => entry.uid === item.uid))
				{
					const entry = GetCodexEntries(stContext).find(e => e.uid === item.uid);
					selections[item.uid] = {
						mode: item.mode,
						reason: item.reason,
						// An empty description for the chosen mode contributes nothing,
						// fall back to the other one
						...(contentForMode(entry, item.mode).trim() === "" ? { mode: item.mode === "short" ? "detailed" : "short" } : {}),
					};
				}
			}

			ApplyCodexSearchSelection(stContext, selections);
			UpdateCodexSearchBaselines(stContext, ilsInstance);

			const selectedCount = Object.keys(selections).length;
			if (selectedCount === 0)
				ShowWarning("The Codex search selected no relevant entries. All entries have been set to 'none'.");
			else
				toastr.success(`[ILS] Codex search complete: ${selectedCount} of ${entries.length} entries are now injected.`);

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
			ShowError("Codex AI search failed.", e);
	}
	finally
	{
		sendTextarea.prop("readonly", false);
		stContext.activateSendButtons();
		ilsInstance.operationLock = false;
	}

	return success;
}

function contentForMode(entry, mode)
{
	if (!entry)
		return "";
	return ((mode === "short") ? entry.short : entry.detailed) ?? "";
}
