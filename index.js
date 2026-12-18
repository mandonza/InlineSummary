// SillyTavern - Inline Summary Extension

// =========================
// Constants
// =========================
const kMsgBtnColours = {
	default: null,
	selected: "#4CAF50",
	alt1: "#54e0d9",
	alt2: "#ecc7ec",
	between: "#FFEB3B",
	clearable: "#2196F3",
};

const kDepthColours = [
	"#FF9AA2",
	"#FFB347",
	"#FFF275",
	"#B5E550",
	"#8EE5D8",
	"#89CFF0",
	"#A28CFF",
	"#FFB7CE",
	"#C7FF8F",
];

// =========================
// Includes/API/Globals
// =========================

import { getGeneratingApi, getGeneratingModel, this_chid, system_avatar, default_avatar } from "../../../../script.js";
import { timestampToMoment } from '../../../../scripts/utils.js';
import { getMessageTimeStamp } from '../../../../scripts/RossAscends-mods.js';
import { power_user } from '../../../../scripts/power-user.js';
import { getRegexedString, regex_placement } from "../../../extensions/regex/engine.js";

import
{
	kSettingsFile,
	kExtraDataKey,
	kOriginalMessagesKey,
	kMessageEstimatedTokenCountKey,
	kAbstractKey,
	kKeywordsKey,
	ShowError,
	ShowWarning,
	Sleep,
	SafeJsonStringify,
	Debounce,
	GetILSInstance,
	IsOperationLockEngaged,
	GetMessageByIndex,
	SplitSceneMes,
	JoinSceneMes,
	IsStructuredScene
} from './common.js';

import
{
	GetCurrentSettings,
	IsAlternativeSettingsUsed,
	LoadSettings,
	UpdateSettingsUI,
	SetupOnSettingChangeEvents
} from './settings.js'

import
{
	MakeSummaryPrompt,
	StartGenerate,
	FinishGenerate,
	ParseStructuredSceneResponse,
	BuildSceneFieldPrompt,
	BuildMigrateScenePrompt,
	ParseMigrateSceneResponse,
	ExtractFieldText,
	AppendPostHistoryInstructions,
} from './generate.js'

import
{
	InjectScenePanel,
	RebuildScenePanel
} from './panel.js'

import
{
	SetupAutoSearchInterception,
} from './search.js'

import
{
	InjectCodexPanel,
	RebuildCodexPanel,
	ApplyCodexInjection,
	PrimeCodexInjection,
} from './codex.js'

// =========================
// Helpers
// =========================
function GetDepthColour(depth)
{
	return kDepthColours[depth % kDepthColours.length];
}

function GetDepthColourWithAlpha(depth, alpha)
{
	const alphaHex = Math.round(alpha * 255).toString(16).padStart(2, "0").toUpperCase();
	return GetDepthColour(depth) + alphaHex;
}

function MakeSpinner()
{
	const spinner = document.createElement("div");
	spinner.className = "ils_loading_spinner";
	spinner.innerHTML = '<i class="fa-solid fa-spinner"></i>';

	return spinner;
}

async function SaveAndReloadChat(stContext, errorMsg = null)
{
	try
	{
		await stContext.saveChat();
		await stContext.reloadCurrentChat();
	}
	catch (e)
	{
		if (errorMsg)
			ShowError(errorMsg);

		return false;
	}

	return true;
}

// =========================
// Selection Helpers
// =========================
function GetSelection(stContext)
{
	if (!stContext.chatMetadata.ils_selection)
		stContext.chatMetadata.ils_selection = { start: null, end: null };
	return stContext.chatMetadata.ils_selection;
}

function ClearSelection(stContext, refresh = true)
{
	stContext.chatMetadata.ils_selection = { start: null, end: null };
	if (refresh)
		RefreshAllMessageButtons();
}

function IsMsgInRange(msgIndex, selection)
{
	return selection.start !== null
		&& selection.end !== null
		&& msgIndex >= selection.start
		&& msgIndex <= selection.end;
}

function IsValidRangeSelection(selection)
{
	return selection.start !== null
		&& selection.end !== null
		&& (selection.end - selection.start) >= 0;
}

// =========================
// Legacy Functions
// =========================

function HasLegacyOriginalMessages(msgObject)
{
	return msgObject && msgObject.extra && msgObject.extra[kExtraDataKey] && Array.isArray(msgObject.extra[kExtraDataKey][kOriginalMessagesKey]);
}

function RecoverOldData(msgObject)
{
	if (HasLegacyOriginalMessages(msgObject))
	{
		msgObject[kExtraDataKey] = msgObject.extra[kExtraDataKey];
		delete msgObject.extra[kExtraDataKey];

		for (const swipe of msgObject.swipe_info)
		{
			delete swipe.extra[kExtraDataKey];
		}

		const originalMessges = msgObject[kExtraDataKey][kOriginalMessagesKey] ?? null;
		if (originalMessges)
		{
			for (let msg of originalMessges)
			{
				RecoverOldData(msg);
			}
		}

		return true;
	}

	return false;
}

// =========================
// Chat Message Functions
// =========================

export function HasOriginalMessages(msgObject)
{
	return msgObject && msgObject[kExtraDataKey] && Array.isArray(msgObject[kExtraDataKey][kOriginalMessagesKey]);
}

async function CreateEmptySummaryMessage(originalMessages, stContext, ilsSettings)
{
	const summary = {
		is_user: false,
		is_system: false,
		mes: "Generating...",
		extra: {}
	};

	switch (ilsSettings.summaryNameMode)
	{
		case "user":
			summary.name = stContext.name1;
			summary.is_user = true;
			break;
		case "character":
			summary.name = stContext.name2;
			break;
		case "custom":
		default:
			summary.name = ilsSettings.summaryName;
			break;
	}

	// Store original messages
	summary[kExtraDataKey] = {};
	summary[kExtraDataKey][kOriginalMessagesKey] = originalMessages;
	summary[kExtraDataKey][kMessageEstimatedTokenCountKey] = await Promise.all(originalMessages.map(item => stContext.getTokenCountAsync(item.mes)));
	summary[kExtraDataKey][kAbstractKey] = "";
	summary[kExtraDataKey][kKeywordsKey] = "";

	return summary;
}

async function BringIntoView(msgIndex, ilsSettings)
{
	if (!ilsSettings.autoScroll)
		return;

	// Still need sleep since 'chat-scrollto' is not 100% reliable
	await Sleep(100);

	const stContext = SillyTavern.getContext();
	await stContext.executeSlashCommandsWithOptions(`/chat-scrollto ${msgIndex}`);
}

// =========================
// Generation Functions
// =========================

export async function SwapToSummaryProfile(stContext, ilsInstance, ilsSettings)
{
	const apiMode = stContext.mainApi?.toLowerCase();
	const presetName = ilsSettings?.apiPresets?.[apiMode] ?? "";

	let useDifferentProfile = ilsSettings.useDifferentProfile && ilsSettings.profileName !== "" && ilsSettings.profileName !== "<None>" && ilsInstance.connProfEnabled;
	let useDifferentApiPreset = ilsSettings.useDifferentApiPreset && presetName !== "" && ilsInstance.connProfEnabled;

	let success = true;

	let prevProfile = "";
	let prevPreset = "";
	if (useDifferentProfile)
	{
		prevProfile = (await stContext.executeSlashCommandsWithOptions("/profile")).pipe;

		const swapResult = await stContext.executeSlashCommandsWithOptions("/profile " + ilsSettings.profileName);
		stContext = SillyTavern.getContext(); // Update context just in case
		if (swapResult.isError)
		{
			ShowError("Failed to swap connection profile to:\n" + ilsSettings.profileName + "\nGeneration Aborted.");
			success = false;
		}
	}

	if (useDifferentApiPreset && success)
	{
		const presetManager = stContext.getPresetManager();
		prevPreset = presetManager.getSelectedPresetName();

		const swapResult = await stContext.executeSlashCommandsWithOptions("/preset " + presetName);
		stContext = SillyTavern.getContext(); // Update context just in case
		if (swapResult.isError)
		{
			ShowError("Failed to swap API Preset " + apiMode + " to:\n" + presetName + "\nGeneration Aborted.");
			success = false;
		}
	}

	return { success, useDifferentProfile, prevProfile, useDifferentApiPreset, prevPreset };
}

export async function SwapBackFromSummaryProfile(stContext, profileSwap, ilsSettings)
{
	if (profileSwap.useDifferentProfile)
	{
		const swapResult = await stContext.executeSlashCommandsWithOptions("/profile " + profileSwap.prevProfile);
		if (swapResult.isError)
		{
			ShowError("Failed to restore connection profile to:\n" + ilsSettings.profileName + "\nPlease check the profile manually.");
		}
	}

	if (profileSwap.useDifferentApiPreset)
	{
		const swapResult = await stContext.executeSlashCommandsWithOptions("/preset " + profileSwap.prevPreset);
		if (swapResult.isError)
		{
			ShowError("Failed to restore preset to:\n" + ilsSettings.profileName + "\nPlease check the preset manually.");
		}
	}
}

async function PopulateSummaryMessage(stContext, summaryMsg, msgText, msgReasoning, ilsSettings)
{
	const ilsInstance = GetILSInstance();
	const runRegex = (ilsInstance.regexEnabled && ilsSettings.regexPostGenerate);
	const applyRegex = (text) => runRegex
		? getRegexedString(text, regex_placement.AI_OUTPUT, { isPrompt: false, isEdit: true, depth: 0 })
		: text;

	if (msgText != null)
	{
		// Distribute the structured scene response into its fields:
		// header + body go into `mes`, abstract and keywords into ILS_Data.
		const { header, body, abstract, keywords } = ParseStructuredSceneResponse(msgText);
		summaryMsg.mes = JoinSceneMes(applyRegex(header), applyRegex(body));
		summaryMsg[kExtraDataKey] ??= {};
		summaryMsg[kExtraDataKey][kAbstractKey] = applyRegex(abstract);
		summaryMsg[kExtraDataKey][kKeywordsKey] = keywords.trim();
	}

	if (msgReasoning != null)
		summaryMsg.extra.reasoning = runRegex ? getRegexedString(msgReasoning, regex_placement.REASONING, { isPrompt: false, isEdit: true, depth: 0 }) : msgReasoning;

	summaryMsg.send_date = getMessageTimeStamp();
	summaryMsg.extra.api = getGeneratingApi();
	summaryMsg.extra.model = getGeneratingModel();
	summaryMsg.extra.token_count = await stContext.getTokenCountAsync(summaryMsg.mes);
}

async function GenerateSummaryAI(ilsSettings = GetCurrentSettings())
{
	let stContext = SillyTavern.getContext();
	const selection = GetSelection(stContext);
	if (!IsValidRangeSelection(selection))
		return false;

	const ilsInstance = GetILSInstance()
	if (ilsInstance.operationLock)
		return false;

	ilsInstance.operationLock = true;
	stContext.deactivateSendButtons();

	// Swap Profile
	const profileSwap = await SwapToSummaryProfile(stContext, ilsInstance, ilsSettings);

	if (!profileSwap.success)
	{
		stContext.activateSendButtons();
		ilsInstance.operationLock = false;
		return false;
	}

	// Prepare original messages and prompt
	const originalMessages = stContext.chat.slice(selection.start, selection.end + 1);
	const { promptOk, promptMsg, promptError } = await MakeSummaryPrompt(selection.start, stContext.chat.length - (selection.end + 1), originalMessages, stContext, ilsSettings);

	if (!promptOk)
	{
		ShowError("Failed to make summary prompt.\n" + promptError);
		stContext.activateSendButtons();
		ilsInstance.operationLock = false;
		return false;
	}

	// Start LLM generation asynchronously without awaiting yet
	let genStart = await StartGenerate(stContext, promptMsg, ilsSettings.tokenLimit);

	// create empty summary message while generation runs
	const newSummaryMsg = await CreateEmptySummaryMessage(originalMessages, stContext, ilsSettings);

	// Delete Originals
	stContext.chat.splice(selection.start, originalMessages.length);
	// Insert summary message into chat and save/reload
	stContext.chat.splice(selection.start, 0, newSummaryMsg);

	const chatReload1 = await SaveAndReloadChat(stContext, "Failed to Save and Reload chat. Summary generation could not be completed. Refreshing the page is recommended.");
	if (!chatReload1)
	{
		await FinishGenerate(stContext, genStart);
		await SwapBackFromSummaryProfile(stContext, profileSwap, ilsSettings);

		stContext.activateSendButtons();
		ilsInstance.operationLock = false;

		return false;
	}

	await BringIntoView(selection.start, ilsSettings);

	// Find and update the HTML element for the summary message with a loading spinner
	{
		const summaryMsgElement = document.querySelector(`.mes[mesid="${selection.start}"]`);
		if (summaryMsgElement)
		{
			const mesTextElement = summaryMsgElement.querySelector(".mes_text");
			if (mesTextElement)
			{
				// Make sure it's visible, scenes normally hide it in favour of the scene boxes
				mesTextElement.style.display = "";

				// Create and insert loading spinner
				// We don't need to delete the spinner as reloading the chat will destroy it for us.
				const spinner = MakeSpinner();
				mesTextElement.innerHTML = "";
				mesTextElement.appendChild(spinner);

				// Hide the scene boxes while the generation is in progress,
				// they would just sit there empty
				summaryMsgElement.querySelectorAll(".ils_scene_fields_block").forEach((block) => block.style.display = "none");
			}
		}
	}

	// Now await for the LLM response to complete
	let genResponse = await FinishGenerate(stContext, genStart);

	await PopulateSummaryMessage(stContext, stContext.chat[selection.start], genResponse.mainMsg, genResponse.reasoning, ilsSettings);

	await stContext.eventSource.emit("ILS_SummaryAdded", { msgIndex: selection.start, originalMessages: originalMessages, isManual: false, isRegenerate: false });

	ClearSelection(stContext, false);

	// Save and reload to reflect the final response in the UI
	const chatReload2 = await SaveAndReloadChat(stContext, "Failed to Save and Reload chat. Summary could not be saved. Refreshing the page is recommended.");

	await SwapBackFromSummaryProfile(stContext, profileSwap, ilsSettings);

	stContext.activateSendButtons();
	ilsInstance.operationLock = false;

	if (chatReload2)
		BringIntoView(selection.start, ilsSettings);

	RebuildScenePanel();

	return genResponse.isOk && chatReload2;
}

async function GenerateSummaryManual()
{
	const stContext = SillyTavern.getContext();
	const ilsSettings = GetCurrentSettings();
	const selection = GetSelection(stContext);
	if (!IsValidRangeSelection(selection))
		return false;

	const ilsInstance = GetILSInstance();
	if (ilsInstance.operationLock)
		return false;

	ilsInstance.operationLock = true;

	// Prepare original messages and prompt
	const originalMessages = stContext.chat.slice(selection.start, selection.end + 1);

	const newSummaryMsg = await CreateEmptySummaryMessage(originalMessages, stContext, ilsSettings);
	newSummaryMsg.mes = JoinSceneMes("Manual Summary", "_Edit and replace this message with a summary_");
	newSummaryMsg[kExtraDataKey][kAbstractKey] = "_Edit and replace this field with a short abstract_";
	newSummaryMsg[kExtraDataKey][kKeywordsKey] = "";
	newSummaryMsg.send_date = getMessageTimeStamp();
	newSummaryMsg.extra.api = "custom";
	newSummaryMsg.extra.model = "Inline Summary Extension - Manual Summary";
	newSummaryMsg.extra.token_count = await stContext.getTokenCountAsync(newSummaryMsg.mes);

	// Delete Originals
	stContext.chat.splice(selection.start, originalMessages.length);
	// Add Summary
	stContext.chat.splice(selection.start, 0, newSummaryMsg);

	await stContext.eventSource.emit("ILS_SummaryAdded", { msgIndex: selection.start, originalMessages: originalMessages, isManual: true, isRegenerate: false });

	ClearSelection(stContext, false);

	const chatReload = await SaveAndReloadChat(stContext, "Failed to Save and Reload chat. Summary could not be saved. Refreshing the page is recommended.");

	if (chatReload)
		BringIntoView(selection.start, ilsSettings);
	ilsInstance.operationLock = false;

	RebuildScenePanel();

	return chatReload;
}

async function RegenerateSummary(msgIndex, ilsSettings = GetCurrentSettings())
{
	let stContext = SillyTavern.getContext();

	const summaryMsg = GetMessageByIndex(msgIndex, stContext);
	if (!HasOriginalMessages(summaryMsg))
		return;

	const ilsInstance = GetILSInstance()
	if (ilsInstance.operationLock)
		return;

	ilsInstance.operationLock = true;
	stContext.deactivateSendButtons();

	// Swap Profile
	const profileSwap = await SwapToSummaryProfile(stContext, ilsInstance, ilsSettings);

	if (!profileSwap.success)
	{
		stContext.activateSendButtons();
		ilsInstance.operationLock = false;
		return;
	}

	const originalMessages = summaryMsg[kExtraDataKey][kOriginalMessagesKey];
	const { promptOk, promptMsg, promptError } = await MakeSummaryPrompt(msgIndex, stContext.chat.length - (msgIndex + 1), originalMessages, stContext, ilsSettings);

	if (!promptOk)
	{
		ShowError("Failed to make summary prompt.\n" + promptError);
		stContext.activateSendButtons();
		ilsInstance.operationLock = false;
		return
	}

	// Start LLM generation asynchronously without awaiting yet
	let genStart = await StartGenerate(stContext, promptMsg, ilsSettings.tokenLimit);

	summaryMsg[kExtraDataKey][kMessageEstimatedTokenCountKey] = await Promise.all(originalMessages.map(item => stContext.getTokenCountAsync(item.mes)));

	const summaryMsgElement = document.querySelector(`.mes[mesid="${msgIndex}"]`);
	if (summaryMsgElement)
	{
		// Clear reasoning element to make it neater.
		const reasoningElement = summaryMsgElement.querySelector(".mes_reasoning_details");
		if (reasoningElement)
			reasoningElement.remove();

		const mesTextElement = summaryMsgElement.querySelector(".mes_text");
		if (mesTextElement)
		{
			// Make sure it's visible, scenes normally hide it in favour of the scene boxes
			mesTextElement.style.display = "";

			// Create and insert loading spinner
			// We don't need to delete the spinner as reloading the chat will destroy it for us.
			const spinner = MakeSpinner();
			mesTextElement.innerHTML = "";
			mesTextElement.appendChild(spinner);

			// Hide the scene boxes while the generation is in progress,
			// the reload after completion brings them back with fresh content
			summaryMsgElement.querySelectorAll(".ils_scene_fields_block").forEach((block) => block.style.display = "none");
		}
	}

	// Now await for the LLM response to complete
	let genResponse = await FinishGenerate(stContext, genStart);

	await PopulateSummaryMessage(stContext, summaryMsg, genResponse.mainMsg, genResponse.reasoning, ilsSettings);

	await stContext.eventSource.emit("ILS_SummaryAdded", { msgIndex: msgIndex, originalMessages: originalMessages, isManual: false, isRegenerate: true });

	// Save and reload to reflect the final response in the UI
	await SaveAndReloadChat(stContext, "Failed to Save and Reload chat. New Summary could not be saved. Refreshing the page is recommended.");

	await SwapBackFromSummaryProfile(stContext, profileSwap, ilsSettings);

	stContext.activateSendButtons();
	ilsInstance.operationLock = false;

	BringIntoView(msgIndex, ilsSettings);

	RebuildScenePanel();
}

// =========================
// Scene Field Generation
// =========================

function ShowBoxSpinner(msgIndex, field)
{
	const box = document.querySelector(`.mes[mesid="${msgIndex}"] .ils_scene_box[data-ils-scene-field="${field}"]`);
	if (!box)
		return;

	const content = box.querySelector(".ils_scene_box_content");
	if (!content)
		return;

	content.style.display = "";
	content.innerHTML = "";
	content.appendChild(MakeSpinner());
}

// A scene is migratable when it is legacy (no structured fields at all) or
// structured but with header, abstract and keywords all empty.
function SceneNeedsMigration(msgObject)
{
	if (!HasOriginalMessages(msgObject))
		return false;

	if (!IsStructuredScene(msgObject))
		return true;

	const { header } = SplitSceneMes(msgObject.mes);
	const abstract = (typeof msgObject[kExtraDataKey]?.[kAbstractKey] === "string") ? msgObject[kExtraDataKey][kAbstractKey].trim() : "";
	const keywords = (typeof msgObject[kExtraDataKey]?.[kKeywordsKey] === "string") ? msgObject[kExtraDataKey][kKeywordsKey].trim() : "";

	return header.trim() === "" && abstract === "" && keywords === "";
}

// Generates the missing Header/Abstract/Keywords of a legacy or empty-fields
// scene from its own summary body, keeping the body untouched. Uses the user's
// active connection.
async function MigrateScene(msgIndex)
{
	if (IsOperationLockEngaged())
		return;

	const stContext = SillyTavern.getContext();
	const msgObject = GetMessageByIndex(msgIndex, stContext);
	if (!SceneNeedsMigration(msgObject))
		return;

	const ilsInstance = GetILSInstance();
	const ilsSettings = GetCurrentSettings();

	ilsInstance.operationLock = true;
	stContext.deactivateSendButtons();

	try
	{
		const { body } = SplitSceneMes(msgObject.mes);
		const sourceText = (body !== "") ? body : msgObject.mes;

		ShowBoxSpinner(msgIndex, "body");

		const promptMsg = AppendPostHistoryInstructions([{ content: BuildMigrateScenePrompt(sourceText, ilsSettings), role: "user" }], ilsSettings);
		const genStart = await StartGenerate(stContext, promptMsg, ilsSettings.tokenLimit);
		const genResponse = await FinishGenerate(stContext, genStart);

		if (!genResponse.isOk)
			throw new Error("Failed to get a response from the LLM.");

		const fields = ParseMigrateSceneResponse(genResponse.mainMsg);
		if (!fields)
			throw new Error("Could not parse the fields from the LLM response. The scene was left untouched.");

		if (fields.header)
			SetSceneFieldValue(msgObject, "header", fields.header);
		if (fields.abstract)
			SetSceneFieldValue(msgObject, "abstract", fields.abstract);
		if (fields.keywords)
			SetSceneFieldValue(msgObject, "keywords", fields.keywords);

		msgObject.extra.token_count = await stContext.getTokenCountAsync(msgObject.mes);
		await stContext.saveChat();

		RebuildSceneFieldsBlock(msgIndex);
		RefreshAllMessageButtons(); // hides the migrate button, the scene is structured now
		RebuildScenePanel();

		toastr.success("[ILS] Scene migrated: the missing fields were generated.");
	}
	catch (e)
	{
		ShowError("Failed to migrate the scene.", e);
		// Restore the box UI, the scene data was left untouched
		RebuildSceneFieldsBlock(msgIndex);
	}
	finally
	{
		stContext.activateSendButtons();
		ilsInstance.operationLock = false;
	}
}

// Regenerates a single aux scene field (header/abstract/keywords) from the
// scene's own summary body. Uses the user's active connection.
async function RegenerateSceneField(msgIndex, field)
{
	// The body is regenerated by the main Re-Summarise button, from the original messages
	if (field === "body")
		return;

	if (IsOperationLockEngaged())
		return;

	const stContext = SillyTavern.getContext();
	const msgObject = GetMessageByIndex(msgIndex, stContext);
	if (!msgObject || !HasOriginalMessages(msgObject) || !IsStructuredScene(msgObject))
		return;

	const ilsInstance = GetILSInstance();
	const ilsSettings = GetCurrentSettings();

	ilsInstance.operationLock = true;
	stContext.deactivateSendButtons();

	try
	{
		const { header, body } = SplitSceneMes(msgObject.mes);

		// Source material: the summary body, plus the header when available.
		// The header field itself is regenerated from the body only.
		let sourceText = (field === "header") ? body : (header !== "" ? header + "\n\n" + body : body);
		if (sourceText === "")
			sourceText = msgObject.mes;

		ShowBoxSpinner(msgIndex, field);

		const promptMsg = AppendPostHistoryInstructions([{ content: BuildSceneFieldPrompt(field, sourceText, ilsSettings), role: "user" }], ilsSettings);
		const genStart = await StartGenerate(stContext, promptMsg, ilsSettings.tokenLimit);
		const genResponse = await FinishGenerate(stContext, genStart);

		if (!genResponse.isOk)
			throw new Error("Failed to get a response from the LLM.");

		SetSceneFieldValue(msgObject, field, ExtractFieldText(genResponse.mainMsg));

		if (field === "header")
			msgObject.extra.token_count = await stContext.getTokenCountAsync(msgObject.mes);

		await stContext.saveChat();
		RebuildSceneFieldsBlock(msgIndex);
	}
	catch (e)
	{
		ShowError("Failed to regenerate the scene field.", e);
		// Restore the box UI, the scene data was left untouched
		RebuildSceneFieldsBlock(msgIndex);
	}
	finally
	{
		stContext.activateSendButtons();
		ilsInstance.operationLock = false;
	}
}

// =========================
// Message Action Buttons
// =========================
const kMsgActionButtons = [
	// Select Message Range End
	{
		className: "ils_msg_btn_selectEnd",
		icon: "fa-arrow-right-to-bracket",
		title: "Select Summary End",

		async OnClick(msgIndex)
		{
			if (IsOperationLockEngaged())
				return;

			const stContext = SillyTavern.getContext();
			const selection = GetSelection(stContext);
			selection.end = msgIndex;
			RefreshAllMessageButtons();

			await stContext.eventSource.emit("ILS_EndMsgSelected", { msgIndex });
		},

		GetColor(msgIndex)
		{
			const stContext = SillyTavern.getContext();
			const selection = GetSelection(stContext);
			if (selection.end === null)
				return kMsgBtnColours.default;
			if (msgIndex === selection.end)
				return kMsgBtnColours.selected;
			if (IsMsgInRange(msgIndex, selection))
				return kMsgBtnColours.between;
			return kMsgBtnColours.default;
		}
	},
	// Select Message Range Start
	{
		className: "ils_msg_btn_selectStart",
		icon: "fa-arrow-right-from-bracket",
		title: "Select Summary Start",

		async OnClick(msgIndex)
		{
			if (IsOperationLockEngaged())
				return;

			const stContext = SillyTavern.getContext();
			const selection = GetSelection(stContext);
			selection.start = msgIndex;
			RefreshAllMessageButtons();

			await stContext.eventSource.emit("ILS_StartMsgSelected", { msgIndex });
		},

		GetColor(msgIndex)
		{
			const stContext = SillyTavern.getContext();
			const selection = GetSelection(stContext);
			if (selection.start === null)
				return kMsgBtnColours.default;
			if (msgIndex === selection.start)
				return kMsgBtnColours.selected;
			if (IsMsgInRange(msgIndex, selection))
				return kMsgBtnColours.between;
			return kMsgBtnColours.default;
		}
	},
	// Clear Selection
	{
		className: "ils_msg_btn_clearSel",
		icon: "fa-broom",
		title: "Clear Selection",

		ShowCondition(msgIndex)
		{
			const stContext = SillyTavern.getContext();
			const selection = GetSelection(stContext);
			return IsMsgInRange(msgIndex, selection) || selection.start === msgIndex || selection.end === msgIndex;
		},

		async OnClick(msgIndex)
		{
			if (IsOperationLockEngaged())
				return;

			const stContext = SillyTavern.getContext();
			ClearSelection(stContext);

			await stContext.eventSource.emit("ILS_SelectionCleared", {});
		},

		GetColor(msgIndex)
		{
			const stContext = SillyTavern.getContext();
			const selection = GetSelection(stContext);
			const canClear = selection.start !== null || selection.end !== null;
			return canClear ? kMsgBtnColours.clearable : kMsgBtnColours.default;
		}
	},
	// Summarise Selected Range - LLM
	{
		className: "ils_msg_btn_summarise",
		icon: "fa-robot",
		title: "Summarise (AI)",

		ShowCondition(msgIndex)
		{
			const stContext = SillyTavern.getContext();
			const selection = GetSelection(stContext);
			return IsMsgInRange(msgIndex, selection);
		},

		async OnClick(msgIndex)
		{
			await GenerateSummaryAI();
		},

		GetColor(msgIndex)
		{
			const stContext = SillyTavern.getContext();
			const selection = GetSelection(stContext);
			const valid = selection.start !== null && selection.end !== null && selection.end >= selection.start;
			return valid ? kMsgBtnColours.selected : kMsgBtnColours.default;
		}
	},
	// Summarise Selected Range - Alternative 1
	{
		className: "ils_msg_btn_summarise_alt1",
		icon: "fa-robot",
		title: "Summarise (AI, Alternative 1)",

		ShowCondition(msgIndex)
		{
			const stContext = SillyTavern.getContext();
			const selection = GetSelection(stContext);
			return IsAlternativeSettingsUsed(1) && IsMsgInRange(msgIndex, selection);
		},

		async OnClick(msgIndex)
		{
			await GenerateSummaryAI(GetCurrentSettings(1));
		},

		GetColor(msgIndex)
		{
			const stContext = SillyTavern.getContext();
			const selection = GetSelection(stContext);
			const valid = selection.start !== null && selection.end !== null && selection.end >= selection.start;
			return valid ? kMsgBtnColours.alt1 : kMsgBtnColours.default;
		}
	},
	// Summarise Selected Range - Alternative 2
	{
		className: "ils_msg_btn_summarise_alt2",
		icon: "fa-robot",
		title: "Summarise (AI, Alternative 2)",

		ShowCondition(msgIndex)
		{
			const stContext = SillyTavern.getContext();
			const selection = GetSelection(stContext);
			return IsAlternativeSettingsUsed(2) && IsMsgInRange(msgIndex, selection);
		},

		async OnClick(msgIndex)
		{
			await GenerateSummaryAI(GetCurrentSettings(2));
		},

		GetColor(msgIndex)
		{
			const stContext = SillyTavern.getContext();
			const selection = GetSelection(stContext);
			const valid = selection.start !== null && selection.end !== null && selection.end >= selection.start;
			return valid ? kMsgBtnColours.alt2 : kMsgBtnColours.default;
		}
	},
	// Summarise Selected Range - Manual
	{
		className: "ils_msg_btn_summarise_manual",
		icon: "fa-user-tag",
		title: "Summarise (Manual)",

		ShowCondition(msgIndex)
		{
			const stContext = SillyTavern.getContext();
			const selection = GetSelection(stContext);
			return IsMsgInRange(msgIndex, selection);
		},

		async OnClick(msgIndex)
		{
			await GenerateSummaryManual();
		},

		GetColor(msgIndex)
		{
			const stContext = SillyTavern.getContext();
			const selection = GetSelection(stContext);
			const valid = selection.start !== null && selection.end !== null && selection.end >= selection.start;
			return valid ? kMsgBtnColours.selected : kMsgBtnColours.default;
		}
	},
];

// =========================
// Header Buttons
// =========================
const kHeaderButtons = [
	// Restore Original Messages
	{
		className: "ils_hrd_btn_restore",
		icon: "fa-file-arrow-up",
		title: "Restore Original and Delete Summary",

		async OnClick(msgIndex)
		{
			const ilsInstance = GetILSInstance()
			if (ilsInstance.operationLock)
				return;

			const stContext = SillyTavern.getContext();
			const ilsSettings = GetCurrentSettings();

			ilsInstance.operationLock = true;
			stContext.deactivateSendButtons();

			await stContext.eventSource.emit("ILS_RestoreOriginalsBegin", { msgIndex });

			const summaryMsg = GetMessageByIndex(msgIndex, stContext);

			// Technically this being false should be an error, since we shouldn't be able to click restore
			// on a message that doesn't have Original Messages.
			if (HasOriginalMessages(summaryMsg))
			{
				// TODO: move this into a separate function
				let originals = summaryMsg[kExtraDataKey][kOriginalMessagesKey];

				stContext.chat.splice(msgIndex + 1, 0, ...originals);
				stContext.chat.splice(msgIndex, 1);
			}

			ClearSelection(stContext, false);

			await stContext.eventSource.emit("ILS_RestoreOriginalsEnd", { msgIndex });

			await SaveAndReloadChat(stContext, "Failed to Save and Reload chat. Original Messages could not be restored. Refreshing the page is recommended.");

			stContext.activateSendButtons();
			ilsInstance.operationLock = false;

			BringIntoView(msgIndex, ilsSettings);

			RebuildScenePanel();
		}
	},
	// Regenerate
	{
		className: "ils_hdr_btn_regenerate",
		icon: "fa-robot",
		title: "Re-Summarise (AI)",

		async OnClick(msgIndex)
		{
			await RegenerateSummary(msgIndex);
		}
	},
	// Regenerate Summary - Alternative 1
	{
		className: "ils_hdr_btn_regenerate_alt1",
		icon: "fa-robot",
		title: "Re-Summarise (AI, Alt 1)",

		ShowCondition()
		{
			return IsAlternativeSettingsUsed(1);
		},

		async OnClick(msgIndex)
		{
			await RegenerateSummary(msgIndex, GetCurrentSettings(1));
		}
	},
	// Regenerate Summary - Alternative 2
	{
		className: "ils_hdr_btn_regenerate_alt2",
		icon: "fa-robot",
		title: "Re-Summarise (AI, Alt 2)",

		ShowCondition()
		{
			return IsAlternativeSettingsUsed(2);
		},

		async OnClick(msgIndex)
		{
			await RegenerateSummary(msgIndex, GetCurrentSettings(2));
		}
	},
	// Migrate scene: generate Header/Abstract/Keywords from the summary body
	{
		className: "ils_hdr_btn_migrate",
		icon: "fa-wand-magic-sparkles",
		title: "Migrate Scene (generate missing fields from the summary body)",

		ShowCondition(msgIndex)
		{
			const stContext = SillyTavern.getContext();
			return SceneNeedsMigration(GetMessageByIndex(msgIndex, stContext));
		},

		async OnClick(msgIndex)
		{
			await MigrateScene(msgIndex);
		}
	},
];

// =========================
// Message Action Button Rendering
// =========================
function GetValidMesid(node)
{
	// Number(null) and Number("") are both 0 - a .mes element without a valid mesid
	// must never be treated as message 0, or the first message's data (scene boxes,
	// hidden mes_text) would be rendered onto every element in the chat.
	const attr = node.getAttribute("mesid");
	if (attr === null || attr === "")
		return NaN;

	const msgId = Number(attr);
	if (isNaN(msgId) || msgId < 0)
		return NaN;

	return msgId;
}

function RefreshAllMessageButtons()
{
	document.querySelectorAll(".mes").forEach(node =>
	{
		const msgId = GetValidMesid(node);
		if (!isNaN(msgId))
			RefreshMessageElements(node, msgId);
	});
}

function RefreshMessageElements(messageDiv, msgIndex)
{
	const stContext = SillyTavern.getContext();

	const msgObject = GetMessageByIndex(msgIndex, stContext);
	if (!msgObject)
		return;

	kMsgActionButtons.forEach(def =>
	{
		const msgButton = messageDiv.querySelector("." + def.className);
		if (msgButton)
		{
			msgButton.style.display = (def.ShowCondition && !def.ShowCondition(msgIndex)) ? "none" : null;
			msgButton.style.color = def.GetColor ? def.GetColor(msgIndex) : kMsgBtnColours.default;
		}
	});

	messageDiv.querySelectorAll(".ils_msg_container_header .mes_button").forEach(button =>
	{
		const headerButton = kHeaderButtons.find(def => button.classList.contains(def.className));
		if (headerButton?.ShowCondition)
			button.style.display = headerButton.ShowCondition(msgIndex) ? null : "none";
	});

	const existingOrigMsgDiv = messageDiv.querySelector(".ils_original_messages_root");

	// Remove a stale scene fields block if it belongs to a different message
	const existingSceneBlock = messageDiv.querySelector(".ils_scene_fields_block");
	if (existingSceneBlock && existingSceneBlock.getAttribute("mesid") != msgIndex)
		existingSceneBlock.remove();

	if (HasOriginalMessages(msgObject))
	{
		if (existingOrigMsgDiv)
		{
			// This is a strange one, for some reason we can end up with a div with a wrong `mesid`
			// And just deleting the existing one seems fine too as the refresh is actually called twice
			// I'm guessing one call might be manual, the other caused by the observer?

			// In any case, I think chat refresh may not destroy all ofthe chat message html elements
			// so some retain the original message blocks

			// We do a few sanity checks and delete the blocks if they're invalid

			// Ensure the correct ID
			if (existingOrigMsgDiv.getAttribute("mesid") != msgIndex)
			{
				existingOrigMsgDiv.remove();
				return;
			}

			// Ensure correct message count
			const containerElement = messageDiv.querySelector(".ils_messages_container_root");
			if (containerElement)
			{
				if (containerElement.getAttribute("msgCount") != msgObject[kExtraDataKey][kOriginalMessagesKey].length)
				{
					existingOrigMsgDiv.remove();
					return;
				}
			}
		}
		else
		{
			const newOrigMsgDiv = document.createElement("div");
			newOrigMsgDiv.className = "ils_original_messages_root";
			newOrigMsgDiv.setAttribute("mesid", msgIndex);

			newOrigMsgDiv.appendChild(CreateOriginalMessagesContainer(msgIndex, msgObject));

			messageDiv.querySelector(".mes_block")?.appendChild(newOrigMsgDiv);
		}

		// Scene field boxes (Header / Summary / Abstract), inserted before the originals root
		if (!messageDiv.querySelector(".ils_scene_fields_block"))
		{
			const sceneBlock = CreateSceneFieldsBlock(msgIndex, msgObject);
			const mesBlock = messageDiv.querySelector(".mes_block");
			const origRoot = messageDiv.querySelector(".ils_original_messages_root");
			if (origRoot)
				mesBlock.insertBefore(sceneBlock, origRoot);
			else
				mesBlock?.appendChild(sceneBlock);
		}

		// Hide the native edit pencil on scenes: it edits raw `mes` and would corrupt the header/body delimiter.
		// Per-field editing is provided by the scene box pencils instead.
		const mesEdit = messageDiv.querySelector(".mes_edit");
		if (mesEdit)
			mesEdit.style.display = "none";

		// The scene boxes present the full content, hide the raw message text
		// as it would show the internal header delimiter.
		const mesText = messageDiv.querySelector(".mes_text");
		if (mesText)
			mesText.style.display = "none";

		// Optionally remove swipe buttons on scenes as swiping on a summary would likely break stuff.
		// Off by default, was previously reverted due to mobile issues.
		if (GetCurrentSettings().hideSceneSwipeButtons)
		{
			const swipeButton = messageDiv.querySelector(".swipeRightBlock");
			if (swipeButton)
				swipeButton.remove();
		}
	}
	else if (existingOrigMsgDiv)
	{
		existingOrigMsgDiv.remove();
	}
}

// =========================
// Original Message Display Handling
// =========================
function GetMessageFromPath(path, stContext)
{
	if (!Array.isArray(path) || path.length === 0)
		return null;

	const [msgIndex, ...subpath] = path;

	let msg = GetMessageByIndex(msgIndex, stContext);
	if (!msg || !HasOriginalMessages(msg))
		return null;

	for (const index of subpath)
	{
		if (!HasOriginalMessages(msg))
			return null;

		msg = msg[kExtraDataKey][kOriginalMessagesKey][index];
		if (!msg)
			return null;
	}

	return msg;
}

function CreateOriginalMessagesContainer(msgIndex, msgObject, depth = 0, path = [])
{
	const originals = (msgObject[kExtraDataKey] && Array.isArray(msgObject[kExtraDataKey][kOriginalMessagesKey]))
		? msgObject[kExtraDataKey][kOriginalMessagesKey]
		: [];

	const containerRoot = document.createElement("div");
	containerRoot.setAttribute("msgCount", originals.length);
	containerRoot.className = "ils_messages_container_root";
	containerRoot.style.borderLeft = `2px solid ${GetDepthColour(depth)}`;
	containerRoot.style.paddingLeft = "2px";

	// Header (flex with label on left and expand icon on right)
	const containerHeader = document.createElement("div");
	containerHeader.className = "ils_msg_container_header";
	containerHeader.setAttribute("ils-msg-depth", depth);
	containerHeader.setAttribute("ils-msg-index", msgIndex);
	containerHeader.setAttribute("ils-msg-path", JSON.stringify([...path, msgIndex]));
	containerHeader.style.background = `linear-gradient(90deg, ${GetDepthColourWithAlpha(depth, 0.3)}, transparent)`;
	containerHeader.style.border = `1px solid ${GetDepthColourWithAlpha(depth, 0.18)}`;

	const buttonsDiv = document.createElement("div");
	if (depth === 0)
	{
		kHeaderButtons.forEach(def =>
		{
			const btn = document.createElement("div");
			btn.className = `mes_button fa-solid ${def.icon} interactable ${def.className}`;
			btn.setAttribute("mesid", msgIndex);
			btn.title = def.title;
			btn.tabIndex = 0;
			if (def.ShowCondition && !def.ShowCondition(msgIndex))
				btn.style.display = "none";

			buttonsDiv.appendChild(btn);
		});
	}
	containerHeader.appendChild(buttonsDiv);

	const headerLabel = document.createElement("div");
	let origTokens = 0;
	let visMsg = 0;
	for (let i = 0; i < originals.length; ++i)
	{
		const msg = originals[i];

		if (msg?.is_system)
			continue;

		visMsg++;

		const cachedTokenCount = msgObject?.extra?.[kExtraDataKey]?.[kMessageEstimatedTokenCountKey]?.[i];
		// token_count does include reasoning, which we do not summarise, so only use it on chats where we do our own maths.
		origTokens += Number((cachedTokenCount == null) ? (msg?.extra?.token_count ?? 0) : cachedTokenCount) || 0;
	}
	headerLabel.textContent = `Original Messages: ${visMsg}/${originals.length} used | ~${origTokens} tokens`;

	const expandIcon = document.createElement("div");
	expandIcon.className = "ils_expand_icon mes_button fa-solid fa-caret-right";

	containerHeader.appendChild(headerLabel);
	containerHeader.appendChild(expandIcon);

	// Contents - Empty by default, filled in when expanding
	const containerContents = document.createElement("div");
	containerContents.className = "ils_msg_container_contents";
	containerContents.setAttribute("ils-msg-depth", depth);

	// Add to root
	containerRoot.appendChild(containerHeader);
	containerRoot.appendChild(containerContents);

	return containerRoot;
}
function OrigMsgHeaderSeparator(depth)
{
	const sep = document.createElement("div");
	sep.className = "ils_separator";
	sep.style.background = `${GetDepthColourWithAlpha(depth, 0.22)}`;
	return sep;
}

function CreateOriginalMessageBody(msgIndex, msgObject, stContext, depth = 0, path = [])
{
	// Main Element
	const messageRoot = document.createElement("div");
	messageRoot.className = "ils_original_message";
	messageRoot.style.border = `1px solid ${GetDepthColourWithAlpha(depth, 0.22)}`;

	// Header
	const headerRow = document.createElement("div");
	headerRow.className = "ils_original_message_header flex-container";
	messageRoot.appendChild(headerRow);

	// Avatar Image
	if (!power_user.hideChatAvatars_enabled)
	{
		const avatarImg = document.createElement("img");
		avatarImg.className = "ils_avi_img";
		if (!msgObject.is_user)
		{
			if (msgObject.force_avatar)
				avatarImg.src = msgObject.force_avatar;
			else if (this_chid === undefined)
				avatarImg.src = system_avatar;
			else if (stContext.characters[this_chid] && stContext.characters[this_chid].avatar !== 'none')
				avatarImg.src = stContext.getThumbnailUrl('avatar', stContext.characters[this_chid].avatar);
			else
				avatarImg.src = default_avatar;
		}
		else if (msgObject.is_user && msgObject.force_avatar)
		{
			avatarImg.src = msgObject.force_avatar;
		}
		headerRow.appendChild(avatarImg);

		headerRow.appendChild(OrigMsgHeaderSeparator(depth));
	}

	// Message Index
	const msgIndexElem = document.createElement("div");
	msgIndexElem.className = "mesIDDisplay";
	msgIndexElem.textContent = `#${msgIndex}`;
	headerRow.appendChild(msgIndexElem);

	headerRow.appendChild(OrigMsgHeaderSeparator(depth));

	// Characetr Name
	const nameSpan = document.createElement("span");
	nameSpan.className = "name_text";
	nameSpan.textContent = msgObject.name || "Unknown";
	headerRow.appendChild(nameSpan);

	headerRow.appendChild(OrigMsgHeaderSeparator(depth));

	// Token Counter
	if (power_user.message_token_count_enabled)
	{
		const tokenDisp = document.createElement("div");
		tokenDisp.className = "tokenCounterDisplay";
		tokenDisp.textContent = (msgObject.extra.token_count ?? "--") + "t";
		headerRow.appendChild(tokenDisp);

		headerRow.appendChild(OrigMsgHeaderSeparator(depth));
	}

	// Timestamp
	if (power_user.timestamps_enabled)
	{
		const timestamp = document.createElement("div");
		timestamp.className = "timestamp";
		const momentDate = timestampToMoment(msgObject.send_date);
		timestamp.textContent = momentDate.isValid() ? momentDate.format('LL LT') : '';
		headerRow.appendChild(timestamp);

		headerRow.appendChild(OrigMsgHeaderSeparator(depth));
	}

	// Messae Contents
	const contentDiv = document.createElement("div");
	contentDiv.className = "ils_mes_text";
	messageRoot.appendChild(contentDiv);

	// Check if there are images
	if (Array.isArray(msgObject.extra?.media) && msgObject.extra.media.length > 0)
	{
		const mediaArray = msgObject.extra.media;
		const requestedIndex = Number.isInteger(msgObject.extra.media_index) ? msgObject.extra.media_index : 0;
		const safeIndex = (requestedIndex >= 0 && requestedIndex < mediaArray.length) ? requestedIndex : 0;

		const mediaItem = mediaArray[safeIndex];
		if (mediaItem?.url)
		{
			const imgElem = document.createElement("img");
			imgElem.className = "ils_mes_img";
			imgElem.src = mediaItem.url;
			contentDiv.appendChild(imgElem);
		}
	}
	else
	{
		contentDiv.innerHTML = stContext.messageFormatting(msgObject.mes || "(empty message)", msgObject.name || "Unknown", msgObject.is_system, msgObject.is_user, 0);
	}

	// Add any child messages
	if (HasOriginalMessages(msgObject))
	{
		messageRoot.appendChild(CreateOriginalMessagesContainer(msgIndex, msgObject, depth + 1, path));
	}

	return messageRoot;
}

function HandleMessagesHeaderClick(containerHeaderDiv)
{
	const stContext = SillyTavern.getContext();

	const msgDepth = Number(containerHeaderDiv.getAttribute("ils-msg-depth"));
	const msgIndex = Number(containerHeaderDiv.getAttribute("ils-msg-index"));
	const pathStr = containerHeaderDiv.getAttribute("ils-msg-path");

	if (isNaN(msgDepth) || isNaN(msgIndex))
		return;

	const containerContents = containerHeaderDiv.parentElement.querySelector(".ils_msg_container_contents");
	if (!containerContents)
		return;

	const expandIcon = containerHeaderDiv.querySelector('.ils_expand_icon');

	if (containerContents.childNodes.length === 0)
	{
		let path;
		try
		{
			path = JSON.parse(pathStr);
		}
		catch (e)
		{
			console.error("[ILS] Failed to parse message path:", e);
			return;
		}

		const msgObject = GetMessageFromPath(path, stContext);
		if (!msgObject)
			return;

		const messages = (msgObject[kExtraDataKey] && Array.isArray(msgObject[kExtraDataKey][kOriginalMessagesKey]))
			? msgObject[kExtraDataKey][kOriginalMessagesKey]
			: [];

		messages.forEach((orgiMsg, origIndex) =>
		{
			const origMsgBody = CreateOriginalMessageBody(origIndex, orgiMsg, stContext, msgDepth + 1, path);
			if (origMsgBody)
				containerContents.appendChild(origMsgBody);
		});

		if (expandIcon)
			expandIcon.className = "ils_expand_icon mes_button fa-solid fa-caret-down";
	}
	else
	{
		containerContents.innerHTML = "";
		if (expandIcon)
			expandIcon.className = "ils_expand_icon mes_button fa-solid fa-caret-right";
	}
}

// =========================
// Scene Field Display Handling
// =========================

const kSceneFieldLabels = {
	header: "Header",
	body: "Summary",
	abstract: "Abstract",
	keywords: "Keywords",
};

function GetSceneFieldValue(msgObject, field)
{
	const { header, body } = SplitSceneMes(msgObject.mes);

	switch (field)
	{
		case "header":
			return header;
		case "abstract":
			return (typeof msgObject[kExtraDataKey]?.[kAbstractKey] === "string") ? msgObject[kExtraDataKey][kAbstractKey] : "";
		case "keywords":
			return (typeof msgObject[kExtraDataKey]?.[kKeywordsKey] === "string") ? msgObject[kExtraDataKey][kKeywordsKey] : "";
		default:
			return body;
	}
}

function SetSceneFieldValue(msgObject, field, newValue)
{
	if (field === "abstract")
	{
		msgObject[kExtraDataKey] ??= {};
		msgObject[kExtraDataKey][kAbstractKey] = newValue;
	}
	else if (field === "keywords")
	{
		msgObject[kExtraDataKey] ??= {};
		msgObject[kExtraDataKey][kKeywordsKey] = newValue;
	}
	else if (field === "header")
	{
		const { body } = SplitSceneMes(msgObject.mes);
		msgObject.mes = JoinSceneMes(newValue, body);
	}
	else
	{
		const { header } = SplitSceneMes(msgObject.mes);
		msgObject.mes = JoinSceneMes(header, newValue);
	}
}

function CreateSceneBox(stContext, msgIndex, msgObject, field, text, expanded)
{
	const box = document.createElement("div");
	box.className = "ils_scene_box";
	box.setAttribute("data-ils-scene-field", field);
	box.setAttribute("data-ils-scene-msgid", msgIndex);

	// Header Row (label + edit pencil + collapse caret)
	const headerRow = document.createElement("div");
	headerRow.className = "ils_scene_box_header";

	const labelEl = document.createElement("div");
	labelEl.className = "ils_scene_box_label";
	labelEl.textContent = kSceneFieldLabels[field] ?? field;

	const editBtn = document.createElement("div");
	editBtn.className = "ils_scene_box_edit interactable";
	editBtn.classList.add("fa-solid", "fa-pen");
	editBtn.title = "Edit " + (kSceneFieldLabels[field] ?? field);
	editBtn.setAttribute("data-ils-scene-field", field);
	editBtn.setAttribute("data-ils-scene-msgid", msgIndex);
	editBtn.tabIndex = 0;

	headerRow.appendChild(labelEl);
	headerRow.appendChild(editBtn);

	// Per-field regeneration robot, only for aux fields (the body is
	// regenerated by the main Re-Summarise button from the original messages)
	if (field !== "body")
	{
		const regenBtn = document.createElement("div");
		regenBtn.className = "ils_scene_box_regen interactable";
		regenBtn.classList.add("fa-solid", "fa-robot");
		regenBtn.title = "Regenerate " + (kSceneFieldLabels[field] ?? field) + " (AI)";
		regenBtn.setAttribute("data-ils-scene-field", field);
		regenBtn.setAttribute("data-ils-scene-msgid", msgIndex);
		regenBtn.tabIndex = 0;

		headerRow.appendChild(regenBtn);
	}

	const caret = document.createElement("div");
	caret.className = "ils_scene_box_caret fa-solid " + (expanded ? "fa-caret-down" : "fa-caret-right");

	headerRow.appendChild(caret);

	// Content
	const content = document.createElement("div");
	content.className = "ils_scene_box_content ils_mes_text";
	content.innerHTML = stContext.messageFormatting(text !== "" ? text : "_empty_", msgObject.name || "Summary", false, false, msgIndex);
	content.style.display = expanded ? "" : "none";

	box.appendChild(headerRow);
	box.appendChild(content);

	return box;
}

function CreateSceneFieldsBlock(msgIndex, msgObject)
{
	const stContext = SillyTavern.getContext();
	const ilsInstance = GetILSInstance();
	ilsInstance.sceneBoxState ??= {};

	const isStructured = IsStructuredScene(msgObject);
	const { header, body } = SplitSceneMes(msgObject.mes);
	const abstract = (typeof msgObject[kExtraDataKey]?.[kAbstractKey] === "string") ? msgObject[kExtraDataKey][kAbstractKey] : "";
	const keywords = (typeof msgObject[kExtraDataKey]?.[kKeywordsKey] === "string") ? msgObject[kExtraDataKey][kKeywordsKey] : "";

	const block = document.createElement("div");
	block.className = "ils_scene_fields_block";
	block.setAttribute("mesid", msgIndex);

	const makeBox = (field, text, defaultExpanded) =>
	{
		const key = msgIndex + ":" + field;
		const expanded = ilsInstance.sceneBoxState[key] ?? defaultExpanded;
		return CreateSceneBox(stContext, msgIndex, msgObject, field, text, expanded);
	};

	if (isStructured)
	{
		block.appendChild(makeBox("header", header, true));
		block.appendChild(makeBox("body", body, true));
		block.appendChild(makeBox("abstract", abstract, false));
		block.appendChild(makeBox("keywords", keywords, false));
	}
	else
	{
		// Legacy scene: render as a single Summary box with the full message
		block.appendChild(makeBox("body", msgObject.mes, true));
	}

	return block;
}

function RebuildSceneFieldsBlock(msgIndex)
{
	const stContext = SillyTavern.getContext();
	const msgObject = GetMessageByIndex(msgIndex, stContext);
	const messageDiv = document.querySelector(`.mes[mesid="${msgIndex}"]`);
	if (!messageDiv || !msgObject)
		return;

	messageDiv.querySelector(".ils_scene_fields_block")?.remove();

	const sceneBlock = CreateSceneFieldsBlock(msgIndex, msgObject);
	const mesBlock = messageDiv.querySelector(".mes_block");
	const origRoot = messageDiv.querySelector(".ils_original_messages_root");
	if (origRoot)
		mesBlock.insertBefore(sceneBlock, origRoot);
	else
		mesBlock?.appendChild(sceneBlock);
}

function ToggleSceneBox(headerRow)
{
	const ilsInstance = GetILSInstance();
	ilsInstance.sceneBoxState ??= {};

	const box = headerRow.closest(".ils_scene_box");
	if (!box)
		return;

	const msgId = box.getAttribute("data-ils-scene-msgid");
	const field = box.getAttribute("data-ils-scene-field");
	if (msgId == null || field == null)
		return;

	const key = msgId + ":" + field;
	const content = box.querySelector(".ils_scene_box_content");
	const caret = box.querySelector(".ils_scene_box_caret");
	if (!content)
		return;

	const nowExpanded = content.style.display === "none";
	content.style.display = nowExpanded ? "" : "none";
	ilsInstance.sceneBoxState[key] = nowExpanded;

	if (caret)
		caret.className = "ils_scene_box_caret fa-solid " + (nowExpanded ? "fa-caret-down" : "fa-caret-right");
}

function StartSceneFieldEdit(msgIndex, field)
{
	const stContext = SillyTavern.getContext();
	const msgObject = GetMessageByIndex(msgIndex, stContext);
	if (!msgObject)
		return;

	const box = document.querySelector(`.mes[mesid="${msgIndex}"] .ils_scene_box[data-ils-scene-field="${field}"]`);
	if (!box || box.querySelector(".edit_textarea"))
		return;

	const content = box.querySelector(".ils_scene_box_content");
	if (!content)
		return;

	const textarea = document.createElement("textarea");
	textarea.className = "edit_textarea mdHotkeys ils_scene_edit_textarea";
	textarea.value = GetSceneFieldValue(msgObject, field);

	const buttonRow = document.createElement("div");
	buttonRow.className = "ils_scene_edit_buttons";

	const confirmBtn = document.createElement("div");
	confirmBtn.className = "ils_scene_edit_confirm menu_button interactable fa-solid fa-check";
	confirmBtn.title = "Confirm";
	confirmBtn.setAttribute("data-ils-scene-field", field);
	confirmBtn.setAttribute("data-ils-scene-msgid", msgIndex);
	confirmBtn.tabIndex = 0;

	const cancelBtn = document.createElement("div");
	cancelBtn.className = "ils_scene_edit_cancel menu_button interactable fa-solid fa-xmark";
	cancelBtn.title = "Cancel";
	cancelBtn.setAttribute("data-ils-scene-field", field);
	cancelBtn.setAttribute("data-ils-scene-msgid", msgIndex);
	cancelBtn.tabIndex = 0;

	buttonRow.appendChild(confirmBtn);
	buttonRow.appendChild(cancelBtn);

	content.style.display = "none";
	box.appendChild(textarea);
	box.appendChild(buttonRow);
}

function CancelSceneFieldEdit(box)
{
	box.querySelector(".ils_scene_edit_textarea")?.remove();
	box.querySelector(".ils_scene_edit_buttons")?.remove();

	const content = box.querySelector(".ils_scene_box_content");
	if (content)
	{
		const msgId = box.getAttribute("data-ils-scene-msgid");
		const field = box.getAttribute("data-ils-scene-field");
		const ilsInstance = GetILSInstance();
		ilsInstance.sceneBoxState ??= {};
		const expanded = ilsInstance.sceneBoxState[msgId + ":" + field] ?? true;
		content.style.display = expanded ? "" : "none";
	}
}

async function ConfirmSceneFieldEdit(msgIndex, field, box)
{
	const stContext = SillyTavern.getContext();
	const msgObject = GetMessageByIndex(msgIndex, stContext);
	const textarea = box.querySelector(".ils_scene_edit_textarea");
	if (!msgObject || !textarea)
		return;

	try
	{
		// Rewrite only the edited field
		SetSceneFieldValue(msgObject, field, textarea.value);

		// Re-render immediately so the UI always reflects the edit,
		// even if the token recount or chat save fails below.
		RebuildSceneFieldsBlock(msgIndex);
	}
	catch (e)
	{
		ShowError("Failed to apply scene field edit.", e);
		return;
	}

	// Recount tokens; cosmetic, so failures here are non-fatal
	try
	{
		msgObject.extra.token_count = await stContext.getTokenCountAsync(msgObject.mes);
	}
	catch (e)
	{
		ShowWarning("Failed to recount tokens after scene edit.", e);
	}

	// Save the chat
	try
	{
		await stContext.saveChat();
	}
	catch (e)
	{
		ShowError("Failed to save chat after scene edit. The edit is only applied in memory.", e);
		return;
	}

	RebuildScenePanel();
}

// =========================
// Event Handlers
// =========================
function MainClickHandler(e)
{
	// Header Buttons
	for (const def of kHeaderButtons)
	{
		const btn = e.target.closest("." + def.className);
		if (btn)
		{
			const msgIndex = Number(btn.getAttribute("mesid"));
			if (!isNaN(msgIndex))
			{
				def.OnClick(msgIndex);
				return;
			}
		}
	}

	// Header Click
	const containerHeaderDiv = e.target.closest(".ils_msg_container_header");
	if (containerHeaderDiv)
	{
		HandleMessagesHeaderClick(containerHeaderDiv);
		return;
	}

	// Scene Box Edit Buttons
	const sceneEditBtn = e.target.closest(".ils_scene_box_edit");
	if (sceneEditBtn)
	{
		const msgIndex = Number(sceneEditBtn.getAttribute("data-ils-scene-msgid"));
		const field = sceneEditBtn.getAttribute("data-ils-scene-field");
		if (!isNaN(msgIndex) && field)
			StartSceneFieldEdit(msgIndex, field);
		return;
	}

	// Scene Box Regenerate Buttons
	const sceneRegenBtn = e.target.closest(".ils_scene_box_regen");
	if (sceneRegenBtn)
	{
		const msgIndex = Number(sceneRegenBtn.getAttribute("data-ils-scene-msgid"));
		const field = sceneRegenBtn.getAttribute("data-ils-scene-field");
		if (!isNaN(msgIndex) && field)
			RegenerateSceneField(msgIndex, field);
		return;
	}

	// Scene Box Edit Confirm/Cancel
	const confirmBtn = e.target.closest(".ils_scene_edit_confirm");
	if (confirmBtn)
	{
		const msgIndex = Number(confirmBtn.getAttribute("data-ils-scene-msgid"));
		const field = confirmBtn.getAttribute("data-ils-scene-field");
		const box = confirmBtn.closest(".ils_scene_box");
		if (!isNaN(msgIndex) && field && box)
			ConfirmSceneFieldEdit(msgIndex, field, box);
		return;
	}

	const cancelBtn = e.target.closest(".ils_scene_edit_cancel");
	if (cancelBtn)
	{
		const box = cancelBtn.closest(".ils_scene_box");
		if (box)
			CancelSceneFieldEdit(box);
		return;
	}

	// Scene Box Collapse Toggle
	const sceneHeaderDiv = e.target.closest(".ils_scene_box_header");
	if (sceneHeaderDiv)
	{
		ToggleSceneBox(sceneHeaderDiv);
		return;
	}

	// Message Action Buttons
	const btn = e.target.closest(".mes_button");
	if (!btn)
		return;

	const messageDiv = e.target.closest(".mes");
	if (!messageDiv)
		return;

	const messageId = Number(messageDiv.getAttribute("mesid"));
	if (isNaN(messageId))
		return;

	for (const def of kMsgActionButtons)
	{
		if (btn.classList.contains(def.className))
		{
			def.OnClick(messageId);
			break;
		}
	}
}

async function OnChatChanged(data)
{
	const stContext = SillyTavern.getContext();
	const ilsSettings = GetCurrentSettings();
	const ilsInstance = GetILSInstance();

	ClearSelection(stContext);

	// Reset auto search baselines for the (possibly new) chat
	ilsInstance.autoSearchLastMsgCount = stContext.chat.length;
	ilsInstance.autoSearchSends = 0;

	// Legacy Recovery
	if (ilsSettings.doLegacyRecovery)
	{
		let didRecover = false;
		for (const msg of stContext.chat)
		{
			if (RecoverOldData(msg))
				didRecover = true;
		}

		if (didRecover)
		{
			ShowWarning("Legacy chat summaries have been recovered.");
			await SaveAndReloadChat(stContext, "Failed to Save and Reload chat while recovering legacy summaries... Well, that's less than ideal.");
		}
	}

	RebuildScenePanel();
	RebuildCodexPanel();
}

function OnMoreMsgLoaded(data)
{
	RefreshAllMessageButtons();
	RebuildScenePanel();
}

function OnMainApiChanged(data)
{
	UpdateSettingsUI();
}

// Passive tracker: background (quiet) generations must never receive the
// Codex injection, it is pointless pollution for them. Real generations get
// the Codex primed into an extension prompt as the guaranteed injection.
function OnGenerationStartedQuietTracker(type, options, dryRun)
{
	const ilsInstance = GetILSInstance();
	ilsInstance.quietGeneration = (type === "quiet") || !!(options?.quiet_prompt);

	if (!ilsInstance.quietGeneration && !dryRun)
		PrimeCodexInjection();
}

// Codex sentinel injection into the final assembled prompts
async function OnChatCompletionPromptReady(eventData)
{
	// Token inspections and background generations never get the Codex
	if (eventData.dryRun || GetILSInstance().quietGeneration)
		return;

	ApplyCodexInjection(eventData.chat);
}

async function OnGenerateAfterCombinePrompts(eventData)
{
	if (typeof eventData.prompt !== "string" || eventData.dryRun || GetILSInstance().quietGeneration)
		return;

	ApplyCodexInjection(eventData.prompt);
}

async function OnMessageEdited(data)
{
	const msgIdx = Number(data);

	const stContext = SillyTavern.getContext();
	const msg = GetMessageByIndex(msgIdx, stContext);

	if (HasOriginalMessages(msg))
		msg.extra.token_count = await stContext.getTokenCountAsync(msg.mes);
}

// =========================
// Slash Command Handling
// =========================
async function SummariseCommand(namedArgs, unnamedArgs)
{
	const stContext = SillyTavern.getContext();
	const selection = GetSelection(stContext);

	const idParams = String(unnamedArgs).split(' ');

	selection.start = idParams[0] ? Math.max(0, parseInt(idParams[0], 10)) : null;
	selection.end = idParams[1] ? Math.min(parseInt(idParams[1], 10), stContext.chat.length - 1) : null;

	if (!IsValidRangeSelection(selection))
	{
		toastr.error("[ILS] Invalid message range: " + String(selection.start) + " - " + String(selection.end));
		ClearSelection(stContext);
		return "";
	}

	const manualMode = String(namedArgs.manual).trim().toLowerCase() == "true";
	if (manualMode)
		await GenerateSummaryManual();
	else
		await GenerateSummaryAI();
	return "";
}

async function RestoreCommand(namedArgs, unnamedArgs)
{
	const idParams = String(unnamedArgs).split(' ');
	let numToRestore = idParams[0] ? Math.max(0, parseInt(idParams[0], 10)) : 0;

	const ilsInstance = GetILSInstance();
	if (ilsInstance.operationLock)
		return "";

	const stContext = SillyTavern.getContext();

	ilsInstance.operationLock = true;
	stContext.deactivateSendButtons();

	let didRestore = false;
	while (numToRestore > 0)
	{
		let lastSummary = -1;
		for (let i = stContext.chat.length - 1; i >= 0; --i)
		{
			if (HasOriginalMessages(stContext.chat[i]))
			{
				lastSummary = i;
				break;
			}
		}
		if (lastSummary > -1)
		{
			// TODO: move this into a separate function
			let originals = stContext.chat[lastSummary][kExtraDataKey][kOriginalMessagesKey];

			stContext.chat.splice(lastSummary + 1, 0, ...originals);
			stContext.chat.splice(lastSummary, 1);
			didRestore = true;
		}
		else
		{
			break;
		}

		--numToRestore;
	}

	ClearSelection(stContext, !didRestore);
	if (didRestore)
	{
		await SaveAndReloadChat(stContext, "Failed to Save and Reload chat. Failed to Restore messages. Refreshing the page is recommended.");
	}

	stContext.activateSendButtons();
	ilsInstance.operationLock = false;

	RebuildScenePanel();

	return "";
}

async function Experiment1(namedArgs, unnamedArgs)
{
	const idParams = String(unnamedArgs).split(' ');
	const chunkSize = idParams[0] ? Math.max(2, parseInt(idParams[0], 10)) : 2;

	const manualMode = String(namedArgs.manual).trim().toLowerCase() == "true";

	while (true)
	{
		const stContext = SillyTavern.getContext();
		const selection = GetSelection(stContext);

		let lastSummary = -1;
		for (let i = stContext.chat.length - 1; i >= 0; --i)
		{
			if (HasOriginalMessages(stContext.chat[i]))
			{
				lastSummary = i;
				break;
			}
		}

		// Count summarisable messages, skipping over hidden messages
		let summaryFrom = lastSummary + 1;
		let summaryTo = summaryFrom;
		let messageCount = 0;
		for (let i = summaryFrom; (i < stContext.chat.length) && (messageCount < chunkSize); ++i)
		{
			if (!stContext.chat[i].is_system)
				++messageCount;

			summaryTo = i;
		}

		// Not Enough Messages
		if (messageCount < chunkSize)
			break;

		// Count reamining messages, skipping over hidden messages
		let remainingMessages = 0;
		for (let i = summaryTo + 1; i < stContext.chat.length; ++i)
		{
			if (!stContext.chat[i].is_system)
				++remainingMessages;
		}

		// Not Enough Messages
		if (remainingMessages < chunkSize)
			break;

		selection.start = summaryFrom;
		selection.end = summaryTo;

		let isOk = true;
		if (manualMode)
			isOk = await GenerateSummaryManual();
		else
			isOk = await GenerateSummaryAI();

		if (!isOk)
			break;
	}

	return "";
}

async function Experiment2(namedArgs, unnamedArgs)
{
	const idParams = String(unnamedArgs).split(' ');
	const chunkSize = idParams[0] ? Math.max(2, parseInt(idParams[0], 10)) : 2;

	const manualMode = String(namedArgs.manual).trim().toLowerCase() == "true";

	while (true)
	{
		const stContext = SillyTavern.getContext();
		const selection = GetSelection(stContext);

		// Count summarisable messages, skipping over hidden messages
		let summaryFrom = 0;
		let summaryTo = summaryFrom;
		let messageCount = 0;
		for (let i = summaryFrom; (i < stContext.chat.length) && (messageCount < chunkSize); ++i)
		{
			if (!stContext.chat[i].is_system)
				++messageCount;

			summaryTo = i;
		}

		// Not Enough Messages
		if (messageCount < chunkSize)
			break;

		// Count reamining messages, skipping over hidden messages
		let remainingMessages = 0;
		for (let i = summaryTo + 1; i < stContext.chat.length; ++i)
		{
			if (!stContext.chat[i].is_system)
				++remainingMessages;
		}

		// Not Enough Messages
		if (remainingMessages < chunkSize)
			break;

		selection.start = summaryFrom;
		selection.end = summaryTo;

		let isOk = true;
		if (manualMode)
			isOk = await GenerateSummaryManual();
		else
			isOk = await GenerateSummaryAI();

		if (!isOk)
			break;
	}

	return "";
}

// =========================
// Initialise
// =========================
jQuery(async () =>
{
	const stContext = SillyTavern.getContext();
	const ilsInstance = GetILSInstance();

	await LoadSettings(stContext);
	await LoadSettings(stContext, 1);
	await LoadSettings(stContext, 2);

	// Setup Settings Menu
	const settingsHtml = await $.get(kSettingsFile);

	const $extensions = $("#extensions_settings");
	const $existing = $extensions.find(".inline-summary-settings");
	if ($existing.length > 0)
		$existing.replaceWith(settingsHtml);
	else
		$extensions.append(settingsHtml);

	// Fill In setting values
	await UpdateSettingsUI();

	SetupOnSettingChangeEvents();

	// Message Action Buttons
	const templateContainer = document.querySelector("#message_template .mes_buttons .extraMesButtons");
	if (templateContainer)
	{
		// Prepend buttons, this will result in reverse ordering, but it will be to the left of the button list.
		kMsgActionButtons.forEach(def =>
		{
			if (templateContainer.querySelector("." + def.className))
				return;

			const btn = document.createElement("div");
			btn.className = `mes_button fa-solid ${def.icon} interactable ${def.className}`;
			btn.title = def.title;
			btn.tabIndex = 0;
			btn.style.color = kMsgBtnColours.default;

			templateContainer.prepend(btn);
		});
	}
	else
	{
		console.error("[ILS] Could not find message template to inject buttons");
	}

	// Chat Observer
	const chatContainer = document.getElementById("chat");
	if (chatContainer)
	{
		if (ilsInstance.chatObs)
			ilsInstance.chatObs.disconnect();

		ilsInstance.chatObs = new MutationObserver(mutations =>
		{
			for (const m of mutations)
			{
				// ST re-sets attributes (incl. `is_system`) on message elements after insertion.
				// Use that as a re-render signal so elements whose mesid was set late self-heal.
				// Native eye toggles also change the `is_system` attribute; ST emits no event for hiding.
				if (m.type === "attributes")
				{
					if (m.target.classList?.contains("mes"))
					{
						const msgId = GetValidMesid(m.target);
						if (!isNaN(msgId))
							RefreshMessageElements(m.target, msgId);
					}

					ilsInstance.debouncedPanelRebuild();
					continue;
				}

				for (const node of m.addedNodes)
				{
					if (node.classList?.contains("mes"))
					{
						const msgId = GetValidMesid(node);
						if (!isNaN(msgId))
							RefreshMessageElements(node, msgId);
					}
				}
			}
		});

		ilsInstance.chatObs.observe(chatContainer, { childList: true, subtree: true, attributes: true, attributeFilter: ["is_system"] });
	}
	else
	{
		console.error("[ILS] Failed to setup Observer.")
	}

	// Scene Index Panel + Codex Panel
	InjectScenePanel();
	InjectCodexPanel();
	ilsInstance.debouncedPanelRebuild = Debounce(RebuildScenePanel, 250);

	// Other Events
	const kEventsToRegister = [
		{ type: stContext.eventTypes.CHAT_CHANGED, handler: OnChatChanged },
		{ type: stContext.eventTypes.MORE_MESSAGES_LOADED, handler: OnMoreMsgLoaded },
		{ type: stContext.eventTypes.MAIN_API_CHANGED, handler: OnMainApiChanged },
		{ type: stContext.eventTypes.MESSAGE_EDITED, handler: OnMessageEdited },
		{ type: stContext.eventTypes.GENERATION_STARTED, handler: OnGenerationStartedQuietTracker },
		{ type: stContext.eventTypes.CHAT_COMPLETION_PROMPT_READY, handler: OnChatCompletionPromptReady },
		{ type: stContext.eventTypes.GENERATE_AFTER_COMBINE_PROMPTS, handler: OnGenerateAfterCombinePrompts },
	];

	// Pre-send auto scene search interception (never nests into Generate)
	SetupAutoSearchInterception();

	for (const { type, handler } of kEventsToRegister)
	{
		const flagName = `evt_${type}_registered`;
		if (!ilsInstance[flagName])
		{
			stContext.eventSource.on(type, handler);
			ilsInstance[flagName] = true;
		}
	}

	document.removeEventListener("click", MainClickHandler);
	document.addEventListener("click", MainClickHandler);
	document.removeEventListener("ils-settings-changed", RefreshAllMessageButtons);
	document.addEventListener("ils-settings-changed", RefreshAllMessageButtons);

	stContext.SlashCommandParser.addCommandObject(stContext.SlashCommand.fromProps({
		name: "ils-summarise",
		callback: SummariseCommand,
		namedArgumentList: [
			stContext.SlashCommandNamedArgument.fromProps({
				name: 'manual',
				description: 'Insert manual summary message instead of using AI.',
				typeList: stContext.ARGUMENT_TYPE.BOOLEAN,
				defaultValue: 'false',
			}),
		],
		unnamedArgumentList: [
			stContext.SlashCommandArgument.fromProps({
				description: 'First message index',
				typeList: stContext.ARGUMENT_TYPE.NUMBER,
				isRequired: true,
			}),
			stContext.SlashCommandArgument.fromProps({
				description: 'Last message index',
				typeList: stContext.ARGUMENT_TYPE.NUMBER,
				isRequired: true,
			}),
		],
		helpString: `
		<div>
			Summarise the specified range of messages using AI. Inclusive range, must contain at least 1 message.
		</div>
		<div>
			<strong>Examples:</strong>
			<pre><code class="language-stscript">/ils-summarise 8 16</code></pre>
			<pre><code class="language-stscript">/ils-summarise manual=true 10 20</code></pre>
		</div>
		`
	}));

	stContext.SlashCommandParser.addCommandObject(stContext.SlashCommand.fromProps({
		name: "ils-restore",
		callback: RestoreCommand,
		unnamedArgumentList: [
			stContext.SlashCommandArgument.fromProps({
				description: 'Summaries to restore',
				typeList: stContext.ARGUMENT_TYPE.NUMBER,
				isRequired: true,
			}),
		],
		helpString: `
		<div>
			Restore original messages from specified number of latest summaries.
		</div>
		<div>
			<strong>Examples:</strong>
			<pre><code class="language-stscript">/ils-restore 3</code></pre>
		</div>
		`
	}));

	stContext.SlashCommandParser.addCommandObject(stContext.SlashCommand.fromProps({
		name: "ils-experimental-summarise-linear",
		callback: Experiment1,
		namedArgumentList: [
			stContext.SlashCommandNamedArgument.fromProps({
				name: 'manual',
				description: 'Insert manual summary message instead of using AI.',
				typeList: stContext.ARGUMENT_TYPE.BOOLEAN,
				defaultValue: 'false',
			}),
		],
		unnamedArgumentList: [
			stContext.SlashCommandArgument.fromProps({
				description: 'Param',
				typeList: stContext.ARGUMENT_TYPE.NUMBER,
				isRequired: true,
			}),
		],
		helpString: `
		<div>
			Experimental 1 - Summarise All Linear - Use at your own risk!
		</div>
		<div>
			<strong>Examples:</strong>
			<pre><code class="language-stscript">/ils-experimental-summarise-linear 10</code></pre>
			<pre><code class="language-stscript">/ils-experimental-summarise-linear manual=true 10</code></pre>
		</div>
		`
	}));

	stContext.SlashCommandParser.addCommandObject(stContext.SlashCommand.fromProps({
		name: "ils-experimental-summarise-stacked",
		callback: Experiment2,
		namedArgumentList: [
			stContext.SlashCommandNamedArgument.fromProps({
				name: 'manual',
				description: 'Insert manual summary message instead of using AI.',
				typeList: stContext.ARGUMENT_TYPE.BOOLEAN,
				defaultValue: 'false',
			}),
		],
		unnamedArgumentList: [
			stContext.SlashCommandArgument.fromProps({
				description: 'Param',
				typeList: stContext.ARGUMENT_TYPE.NUMBER,
				isRequired: true,
			}),
		],
		helpString: `
		<div>
			Experimental 2 - Summarise All Stacked - Use at your own risk!
		</div>
		<div>
			<strong>Examples:</strong>
			<pre><code class="language-stscript">/ils-experimental-summarise-stacked 10</code></pre>
			<pre><code class="language-stscript">/ils-experimental-summarise-stacked manual=true 10</code></pre>
		</div>
		`
	}));

	console.log("[ILS] Inline Summary - Ready");
});
