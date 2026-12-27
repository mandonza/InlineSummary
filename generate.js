// SillyTavern - Inline Summary Extension - Summary Generation

// =========================
// Constants
// =========================

// =========================
// Includes/API/Globals
// =========================

import { getRegexedString, regex_placement } from "../../../extensions/regex/engine.js";
import { extractReasoningFromData } from '../../../../scripts/reasoning.js';
import { sendOpenAIRequest } from '../../../../scripts/openai.js';
import { amount_gen, createRawPrompt } from "../../../../script.js";
import { generateTextGenWithStreaming, getTextGenGenerationData } from '../../../../scripts/textgen-settings.js';

/*
import
{
	generateKoboldWithStreaming,
	kai_settings,
	loadKoboldSettings,
	getKoboldGenerationData,
	kai_flags,
	koboldai_settings,
	koboldai_setting_names,
	initKoboldSettings,
} from '../../../../scripts/kai-settings.js';

import
{
	generateNovelWithStreaming,
	getNovelGenerationData,
	getKayraMaxContextTokens,
	loadNovelSettings,
	nai_settings,
	adjustNovelInstructionPrompt,
	parseNovelAILogprobs,
	novelai_settings,
	novelai_setting_names,
	initNovelAISettings,
} from './scripts/nai-settings.js';
 */

import
{
	GetILSInstance,
	GetContextSize,
	GetMessageByIndex,
	SafeJsonStringify,
} from './common.js';

// =========================
// Scene Structure Instruction & Parsing
// =========================

// App-locked structure instruction. The user's headerPrompt/abstractPrompt settings
// only describe the *content* of the fields, the response format itself is fixed here.
export function BuildStructureInstruction(ilsSettings)
{
	return [
		"Respond with a single JSON object and nothing else. No markdown, no code fences, no commentary.",
		'Format: {"Header": "...", "Abstract": "...", "Summary": "...", "Keywords": "..."}',
		"",
		'"Header": ' + GetFieldDescription("header", ilsSettings),
		'"Abstract": ' + GetFieldDescription("abstract", ilsSettings),
		'"Summary": The detailed summary body, following the summary instructions above.',
		'"Keywords": ' + GetFieldDescription("keywords", ilsSettings),
		"",
		'Every value must be a single JSON string on one line: any newline inside a value is written as the two-character sequence \\n (e.g. "Line one.\\nLine two."), never as a real line break.',
		'Quotes inside a value are written as \\".',
		'Do not include the header or abstract inside the summary body.',
	].join("\n");
}

// Tolerant parser for the structured scene response. Never loses data:
// on total failure the whole response becomes the body.
export function ParseStructuredSceneResponse(rawText)
{
	const fullText = String(rawText ?? "");
	const result = { header: "", body: "", abstract: "", keywords: "" };

	let candidate = fullText.trim();

	// Strip a wrapping code fence if present
	const fenceMatch = candidate.match(/^```[a-zA-Z0-9_-]*\s*\n([\s\S]*?)\n?\s*```$/);
	if (fenceMatch)
		candidate = fenceMatch[1].trim();

	const extractFromJson = (source) =>
	{
		let obj = null;
		try
		{
			obj = JSON.parse(source);
		}
		catch
		{
			const start = source.indexOf("{");
			const end = source.lastIndexOf("}");
			if (start !== -1 && end > start)
			{
				try
				{
					obj = JSON.parse(source.slice(start, end + 1));
				}
				catch
				{
					obj = null;
				}
			}
		}

		if (obj && typeof obj === "object" && !Array.isArray(obj))
		{
			result.header = (typeof obj.Header === "string") ? obj.Header : "";
			result.abstract = (typeof obj.Abstract === "string") ? obj.Abstract : "";
			result.body = (typeof obj.Summary === "string") ? obj.Summary : ((typeof obj.Body === "string") ? obj.Body : "");
			result.keywords = (typeof obj.Keywords === "string") ? obj.Keywords : "";
			return true;
		}

		return false;
	};

	if (!extractFromJson(candidate))
	{
		// Lenient per-key regex fallback for malformed JSON
		const keyRegex = (key) => new RegExp(`"${key}"\\s*:\\s*"((?:\\\\.|[^"\\\\])*)"`, "i");
		const getValue = (key) =>
		{
			const m = candidate.match(keyRegex(key));
			if (!m)
				return "";
			return m[1].replace(/\\n/g, "\n").replace(/\\"/g, '"').replace(/\\\\/g, "\\");
		};

		result.header = getValue("Header");
		result.abstract = getValue("Abstract");
		result.body = getValue("Summary") || getValue("Body");
		result.keywords = getValue("Keywords");
	}

	// Total failure -> body only, nothing lost
	if (!result.header && !result.abstract && !result.body)
		return { header: "", body: fullText, abstract: "", keywords: "" };

	return result;
}

// =========================
// AI Scene Search
// =========================

// =========================
// Scene Field Generation
// =========================

const kFieldDescriptionDefaults = {
	header: "A short scene header: a concise scene title plus the in-story date/time, the locations, and the characters present.",
	abstract: "One succinct sentence describing the scene, maximum 25 words. Do not repeat the summary body.",
	keywords: "A comma-separated list of distinctive keywords this scene can be found by later: proper names, unique objects, locations, titles, epithets. Use rare or name-like words only, never common words. Maximum 10 keywords.",
};

const kFieldLabels = {
	header: "Header",
	abstract: "Abstract",
	keywords: "Keywords",
};

function GetFieldDescription(field, ilsSettings)
{
	const settingKey = { header: "headerPrompt", abstract: "abstractPrompt", keywords: "keywordsPrompt" }[field];
	const value = settingKey ? ilsSettings?.[settingKey] : "";
	return (typeof value === "string" && value.trim() !== "") ? value.trim() : (kFieldDescriptionDefaults[field] ?? "");
}

// Prompt for regenerating a single scene field from the scene content.
export function BuildSceneFieldPrompt(field, sceneText, ilsSettings)
{
	const label = kFieldLabels[field] ?? field;
	return [
		`You will be given the content of a scene summary. Generate only its ${label} field.`,
		`${label} description: ` + GetFieldDescription(field, ilsSettings),
		"Respond with only the content of the field as plain text. No markdown, no code fences, no commentary, no labels.",
		"",
		"<Scene_Content>\n" + sceneText + "\n</Scene_Content>",
	].join("\n");
}

// Prompt for migrating a legacy scene: generates the missing Header,
// Abstract and Keywords from the existing summary body (body is kept as is).
export function BuildMigrateScenePrompt(sceneText, ilsSettings)
{
	return [
		"You will be given the body of a scene summary. Generate its Header, Abstract and Keywords.",
		'Format: {"Header": "...", "Abstract": "...", "Keywords": "..."}',
		"",
		'"Header": ' + GetFieldDescription("header", ilsSettings),
		'"Abstract": ' + GetFieldDescription("abstract", ilsSettings),
		'"Keywords": ' + GetFieldDescription("keywords", ilsSettings),
		"",
		'Do not include a "Summary" field; the summary body is kept as is.',
		'All values must be plain text strings, escape quotes and newlines inside strings as \\" and \\n.',
		"",
		"<Scene_Content>\n" + sceneText + "\n</Scene_Content>",
	].join("\n");
}

// Tolerant parser for the migrate response. Total failure returns nulls,
// the caller keeps the scene untouched in that case.
export function ParseMigrateSceneResponse(rawText)
{
	let candidate = String(rawText ?? "").trim();

	// Strip a wrapping code fence if present
	const fenceMatch = candidate.match(/^```[a-zA-Z0-9_-]*\s*\n([\s\S]*?)\n?\s*```$/);
	if (fenceMatch)
		candidate = fenceMatch[1].trim();

	const readFields = (obj) =>
	{
		const getField = (key) =>
		{
			for (const k of Object.keys(obj))
			{
				if (k.toLowerCase() === key)
					return (typeof obj[k] === "string") ? obj[k].trim() : "";
			}
			return "";
		};
		return { header: getField("header"), abstract: getField("abstract"), keywords: getField("keywords") };
	};

	// Direct JSON parse
	try
	{
		const obj = JSON.parse(candidate);
		if (obj && typeof obj === "object" && !Array.isArray(obj))
			return readFields(obj);
	}
	catch { /* fall through */ }

	// Slice first '{' ... last '}'
	const start = candidate.indexOf("{");
	const end = candidate.lastIndexOf("}");
	if (start !== -1 && end > start)
	{
		try
		{
			const obj = JSON.parse(candidate.slice(start, end + 1));
			if (obj && typeof obj === "object" && !Array.isArray(obj))
				return readFields(obj);
		}
		catch { /* fall through */ }
	}

	// Lenient per-key regex fallback
	const getValue = (key) =>
	{
		const m = candidate.match(new RegExp(`"${key}"\\s*:\\s*"((?:\\\\.|[^"\\\\])*)"`, "i"));
		if (!m)
			return "";
		return m[1].replace(/\\n/g, "\n").replace(/\\"/g, '"').replace(/\\\\/g, "\\");
	};

	const result = { header: getValue("Header"), abstract: getValue("Abstract"), keywords: getValue("Keywords") };
	if (!result.header && !result.abstract && !result.keywords)
		return null;

	return result;
}

// Extracts a single plain-text field from an LLM response: strips code
// fences and wrapping quotes.
export function ExtractFieldText(rawText)
{
	let text = String(rawText ?? "").trim();
	const fenceMatch = text.match(/^```[a-zA-Z0-9_-]*\s*\n([\s\S]*?)\n?\s*```$/);
	if (fenceMatch)
		text = fenceMatch[1].trim();

	if ((text.startsWith('"') && text.endsWith('"') && text.length > 1) ||
		(text.startsWith("'") && text.endsWith("'") && text.length > 1))
		text = text.slice(1, -1);

	return text.trim();
}

// App-locked response structure instruction for the scene search.
export function BuildSearchStructureInstruction()
{
	return [
		"Respond with a single JSON array and nothing else. No markdown, no code fences, no commentary.",
		'Format: [{"index": <message index number>, "reason": "<very short reason>"}]',
		"",
		"Each selected scene must use the exact message index from the candidate list. Do not invent indexes.",
		'The "(~Nt)" suffix on each candidate is the approximate token cost of including that scene. Take this cost into account when selecting scenes.',
		'Each "reason" must be a single short sentence, maximum 75 characters.',
		"If no scenes are relevant to the current moment of the story, respond with an empty array: []",
	].join("\n");
}

// Composes the AI scene search prompt. `scenes` is [{ msgIndex, abstract }],
// `contextMessages` is [{ content, role }] of the most recent chat messages.
export function MakeSearchPrompt(scenes, contextMessages, ilsSettings)
{
	const parts = [];

	parts.push("You will be given a list of past scenes of a roleplay or story, each identified by its message index and a short abstract, followed by the most recent messages of the chat.");
	parts.push("Your task is to decide which of the past scenes are relevant to the current moment of the story.");

	const criteria = (typeof ilsSettings?.searchPrompt === "string") ? ilsSettings.searchPrompt.trim() : "";
	if (criteria !== "")
		parts.push("Additional selection criteria:\n" + criteria);

	// Candidate list
	let sceneList = "";
	for (const scene of scenes)
	{
		const tokenLabel = Number.isFinite(scene.tokens) ? ` (~${scene.tokens}t)` : "";
		sceneList += `Message #${scene.msgIndex}${tokenLabel}: ${scene.abstract}\n`;
	}

	parts.push("<Candidate_Scenes>\n" + sceneList.trim() + "\n</Candidate_Scenes>");

	// Recent chat context
	let contextText = "";
	for (const msg of contextMessages)
		contextText += msg.content + "\n";

	parts.push("<Recent_Messages>\n" + contextText.trim() + "\n</Recent_Messages>");

	// App-locked structure instruction
	parts.push(BuildSearchStructureInstruction());

	return AppendPostHistoryInstructions([{
		content: parts.join("\n\n"),
		role: "user",
	}], ilsSettings);
}

// =========================
// Codex AI Assistant
// =========================

// Field guidance descriptions for the codex assistant, with defaults.
function GetCodexAssistantFieldDescription(field, ilsSettings)
{
	const settingKey = {
		title: "codexAssistantTitlePrompt",
		short: "codexAssistantShortPrompt",
		detailed: "codexAssistantDetailedPrompt",
		keywords: "codexAssistantKeywordsPrompt",
		abstract: "codexAssistantAbstractPrompt",
	}[field];

	const value = settingKey ? ilsSettings?.[settingKey] : "";
	return (typeof value === "string" && value.trim() !== "") ? value.trim() : "";
}

// App-locked response structure instruction for the codex assistant.
export function BuildCodexAssistantStructureInstruction(ilsSettings)
{
	return [
		"Respond with a single JSON object and nothing else. No markdown, no code fences, no commentary.",
		'Format: {"Title": "...", "Short": "...", "Detailed": "...", "Keywords": "...", "Abstract": "..."}',
		"",
		'"Title": ' + GetCodexAssistantFieldDescription("title", ilsSettings),
		'"Short": ' + GetCodexAssistantFieldDescription("short", ilsSettings),
		'"Detailed": ' + GetCodexAssistantFieldDescription("detailed", ilsSettings),
		'"Keywords": ' + GetCodexAssistantFieldDescription("keywords", ilsSettings),
		'"Abstract": ' + GetCodexAssistantFieldDescription("abstract", ilsSettings),
		"",
		'Base every field strictly on the information found in the chat context and the instruction. If the context contains no information about the requested entry, still produce your best possible entry following the instruction.',
		'Every value must be a single JSON string on one line: any newline inside a value is written as the two-character sequence \\n (e.g. "Line one.\\nLine two."), never as a real line break.',
		'Quotes inside a value are written as \\".',
	].join("\n");
}

// Composes the codex assistant prompt. `contextMessages` is all visible chat
// content, `currentCodexText` is the composed block of currently injected
// entries (may be empty), `instruction` is the user's request.
export function MakeCodexAssistantPrompt(contextMessages, currentCodexText, instruction, ilsSettings)
{
	const parts = [];

	parts.push("You will be given the recent chat of a roleplay or story, the Codex entries that are currently active in it, and an instruction asking you to compose a new Codex entry.");
	parts.push("Your task is to gather all information relevant to the instruction from the chat context and compose the new entry, without duplicating what the current Codex entries already cover.");

	const fieldLines = ["title", "short", "detailed", "keywords", "abstract"]
		.map(field => `"${field.charAt(0).toUpperCase() + field.slice(1)}": ` + GetCodexAssistantFieldDescription(field, ilsSettings))
		.join("\n");
	parts.push("Field composition guidance:\n" + fieldLines);

	// Recent chat context
	let contextText = "";
	for (const msg of contextMessages)
		contextText += msg.content + "\n";

	parts.push("<Chat_Context>\n" + contextText.trim() + "\n</Chat_Context>");

	// Currently injected entries for deduplication/consistency
	parts.push("<Current_Codex>\n" + (currentCodexText.trim() !== "" ? currentCodexText.trim() : "(no entries currently injected)") + "\n</Current_Codex>");

	// User instruction
	parts.push("<Instruction>\n" + instruction.trim() + "\n</Instruction>");

	// App-locked structure instruction
	parts.push(BuildCodexAssistantStructureInstruction(ilsSettings));

	return AppendPostHistoryInstructions([{
		content: parts.join("\n\n"),
		role: "user",
	}], ilsSettings);
}

// Tolerant parser for the codex assistant response. Returns the entry data
// object, or null on total failure.
export function ParseCodexAssistantResponse(rawText)
{
	let candidate = String(rawText ?? "").trim();

	// Strip a wrapping code fence if present
	const fenceMatch = candidate.match(/^```[a-zA-Z0-9_-]*\s*\n([\s\S]*?)\n?\s*```$/);
	if (fenceMatch)
		candidate = fenceMatch[1].trim();

	const readFields = (obj) =>
	{
		const getField = (key) =>
		{
			for (const k of Object.keys(obj))
			{
				if (k.toLowerCase() === key)
					return (typeof obj[k] === "string") ? obj[k].trim() : "";
			}
			return "";
		};

		const result = {
			title: getField("title"),
			short: getField("short"),
			detailed: getField("detailed"),
			keywords: getField("keywords"),
			abstract: getField("abstract"),
		};

		if (!result.title && !result.short && !result.detailed && !result.keywords && !result.abstract)
			return null;

		return result;
	};

	// Direct JSON parse
	try
	{
		const obj = JSON.parse(candidate);
		if (obj && typeof obj === "object" && !Array.isArray(obj))
			return readFields(obj);
	}
	catch { /* fall through */ }

	// Slice first '{' ... last '}'
	const start = candidate.indexOf("{");
	const end = candidate.lastIndexOf("}");
	if (start !== -1 && end > start)
	{
		try
		{
			const obj = JSON.parse(candidate.slice(start, end + 1));
			if (obj && typeof obj === "object" && !Array.isArray(obj))
				return readFields(obj);
		}
		catch { /* fall through */ }
	}

	return null;
}

// Composes the codex assistant prompt for EDITING an existing entry.
// `entry` is the full entry object (all fields); the caller is responsible
// for excluding it from `currentCodexText` to avoid duplication.
export function MakeCodexAssistantEditPrompt(entry, contextMessages, currentCodexText, instruction, ilsSettings)
{
	const parts = [];

	parts.push("You will be given an existing Codex entry of a roleplay or story to EDIT, the recent chat of that story, the Codex entries that are currently active in it, and an instruction describing the changes to apply.");
	parts.push("Your task is to apply the instruction to the entry, updating its fields. Return ALL five fields: carry over any unchanged content verbatim, and base all changes on the instruction and the chat context.");

	const fieldLines = ["title", "short", "detailed", "keywords", "abstract"]
		.map(field => `"${field.charAt(0).toUpperCase() + field.slice(1)}": ` + GetCodexAssistantFieldDescription(field, ilsSettings))
		.join("\n");
	parts.push("Field composition guidance:\n" + fieldLines);

	// The entry being edited, every field
	parts.push([
		"<Entry_To_Edit>",
		"Title: " + (entry.title ?? ""),
		"Short: " + (entry.short ?? ""),
		"Detailed: " + (entry.detailed ?? ""),
		"Keywords: " + (entry.keywords ?? ""),
		"Abstract: " + (entry.abstract ?? ""),
		"</Entry_To_Edit>",
	].join("\n"));

	// Recent chat context
	let contextText = "";
	for (const msg of contextMessages)
		contextText += msg.content + "\n";

	parts.push("<Chat_Context>\n" + contextText.trim() + "\n</Chat_Context>");

	// Currently injected entries for consistency
	parts.push("<Current_Codex>\n" + (currentCodexText.trim() !== "" ? currentCodexText.trim() : "(no entries currently injected)") + "\n</Current_Codex>");

	// User instruction
	parts.push("<Instruction>\n" + instruction.trim() + "\n</Instruction>");

	// App-locked structure instruction
	parts.push(BuildCodexAssistantStructureInstruction(ilsSettings));

	return AppendPostHistoryInstructions([{
		content: parts.join("\n\n"),
		role: "user",
	}], ilsSettings);
}

// =========================
// Codex AI Search
// =========================

// App-locked response structure instruction for the codex search.
export function BuildCodexSearchStructureInstruction()
{
	return [
		"Respond with a single JSON array and nothing else. No markdown, no code fences, no commentary.",
		'Format: [{"uid": <entry number>, "mode": "short"|"detailed", "reason": "<very short reason>"}]',
		"",
		"Each selected entry must use the exact uid from the candidate list. Do not invent uids.",
		'"mode" must be either "short" or "detailed", following the mode guidance above.',
		'Each "reason" must be a single short sentence, maximum 75 characters.',
		"If no entries are relevant to the current moment of the story, respond with an empty array: []",
	].join("\n");
}

// Composes the codex search prompt. `entries` is [{ uid, abstract }],
// `contextMessages` is [{ content, role }] of the most recent chat messages.
export function MakeCodexSearchPrompt(entries, contextMessages, ilsSettings)
{
	const parts = [];

	parts.push("You will be given a list of Codex entries of a roleplay or story, each identified by its entry number and a short abstract, followed by the most recent messages of the chat.");
	parts.push("Your task is to decide which entries are relevant to the current moment of the story, and for each relevant entry whether its short or detailed description fits best.");

	const criteria = (typeof ilsSettings?.codexSearchPrompt === "string") ? ilsSettings.codexSearchPrompt.trim() : "";
	if (criteria !== "")
		parts.push("Additional selection criteria:\n" + criteria);

	const modeGuidance = (typeof ilsSettings?.codexModePrompt === "string") ? ilsSettings.codexModePrompt.trim() : "";
	if (modeGuidance !== "")
		parts.push("Entry mode guidance:\n" + modeGuidance);

	// Candidate list
	let entryList = "";
	for (const entry of entries)
		entryList += `Entry #${entry.uid}: ${entry.abstract}\n`;

	parts.push("<Candidate_Entries>\n" + entryList.trim() + "\n</Candidate_Entries>");

	// Recent chat context
	let contextText = "";
	for (const msg of contextMessages)
		contextText += msg.content + "\n";

	parts.push("<Recent_Messages>\n" + contextText.trim() + "\n</Recent_Messages>");

	// App-locked structure instruction
	parts.push(BuildCodexSearchStructureInstruction());

	return AppendPostHistoryInstructions([{
		content: parts.join("\n\n"),
		role: "user",
	}], ilsSettings);
}

// Tolerant parser for the codex search response. Returns [{ uid, mode, reason }];
// unknown uids are dropped by the caller. Total failure returns [].
export function ParseCodexSearchResponse(rawText)
{
	let candidate = String(rawText ?? "").trim();

	// Strip a wrapping code fence if present
	const fenceMatch = candidate.match(/^```[a-zA-Z0-9_-]*\s*\n([\s\S]*?)\n?\s*```$/);
	if (fenceMatch)
		candidate = fenceMatch[1].trim();

	const parseEntries = (data) =>
	{
		if (!Array.isArray(data))
			return null;

		// Case-insensitive key lookup, LLMs often return "Uid"/"Mode"/"Reason"
		const getField = (obj, key) =>
		{
			for (const k of Object.keys(obj))
			{
				if (k.toLowerCase() === key)
					return obj[k];
			}
			return undefined;
		};

		const entries = [];
		for (const item of data)
		{
			if (!item || typeof item !== "object")
				continue;

			const uid = Number(getField(item, "uid"));
			if (!Number.isInteger(uid))
				continue;

			const rawMode = String(getField(item, "mode") ?? "").trim().toLowerCase();
			const mode = (rawMode === "detailed") ? "detailed" : "short";

			const rawReason = getField(item, "reason");
			const reason = (typeof rawReason === "string") ? rawReason.trim() : "";
			entries.push({ uid, mode, reason });
		}
		return entries;
	};

	// Direct JSON parse
	try
	{
		const entries = parseEntries(JSON.parse(candidate));
		if (entries)
			return entries;
	}
	catch { /* fall through */ }

	// Slice first '[' ... last ']'
	const start = candidate.indexOf("[");
	const end = candidate.lastIndexOf("]");
	if (start !== -1 && end > start)
	{
		try
		{
			const entries = parseEntries(JSON.parse(candidate.slice(start, end + 1)));
			if (entries)
				return entries;
		}
		catch { /* fall through */ }
	}

	// Lenient per-entry regex fallback (case-insensitive keys)
	const entries = [];
	const entryRegex = /\{\s*"[Uu]id"\s*:\s*(-?\d+)\s*,\s*"[Mm]ode"\s*:\s*"((?:\\.|[^"\\])*)"\s*,\s*"[Rr]eason"\s*:\s*"((?:\\.|[^"\\])*)"\s*\}/gi;
	let match;
	while ((match = entryRegex.exec(candidate)) !== null)
	{
		entries.push({
			uid: parseInt(match[1], 10),
			mode: match[2].toLowerCase() === "detailed" ? "detailed" : "short",
			reason: match[3].replace(/\\n/g, "\n").replace(/\\"/g, '"').replace(/\\\\/g, "\\"),
		});
	}
	return entries;
}

// Tolerant parser for the scene search response. Returns [{ index, reason }];
// invalid or unknown indexes are dropped by the caller. Total failure returns [].
export function ParseSearchResponse(rawText)
{
	let candidate = String(rawText ?? "").trim();

	// Strip a wrapping code fence if present
	const fenceMatch = candidate.match(/^```[a-zA-Z0-9_-]*\s*\n([\s\S]*?)\n?\s*```$/);
	if (fenceMatch)
		candidate = fenceMatch[1].trim();

	const parseEntries = (data) =>
	{
		if (!Array.isArray(data))
			return null;

		// Case-insensitive key lookup, LLMs often return "Index"/"Reason"
		const getField = (obj, key) =>
		{
			for (const k of Object.keys(obj))
			{
				if (k.toLowerCase() === key)
					return obj[k];
			}
			return undefined;
		};

		const entries = [];
		for (const item of data)
		{
			if (!item || typeof item !== "object")
				continue;

			const index = Number(getField(item, "index"));
			if (!Number.isInteger(index))
				continue;

			const rawReason = getField(item, "reason");
			const reason = (typeof rawReason === "string") ? rawReason.trim() : "";
			entries.push({ index, reason });
		}
		return entries;
	};

	// Direct JSON parse
	try
	{
		const entries = parseEntries(JSON.parse(candidate));
		if (entries)
			return entries;
	}
	catch { /* fall through */ }

	// Slice first '[' ... last ']'
	const start = candidate.indexOf("[");
	const end = candidate.lastIndexOf("]");
	if (start !== -1 && end > start)
	{
		try
		{
			const entries = parseEntries(JSON.parse(candidate.slice(start, end + 1)));
			if (entries)
				return entries;
		}
		catch { /* fall through */ }
	}

	// Lenient per-entry regex fallback (case-insensitive keys)
	const entries = [];
	const entryRegex = /\{\s*"[Ii]ndex"\s*:\s*(-?\d+)\s*,\s*"[Rr]eason"\s*:\s*"((?:\\.|[^"\\])*)"\s*\}/gi;
	let match;
	while ((match = entryRegex.exec(candidate)) !== null)
	{
		entries.push({
			index: parseInt(match[1], 10),
			reason: match[2].replace(/\\n/g, "\n").replace(/\\"/g, '"').replace(/\\\\/g, "\\"),
		});
	}
	return entries;
}

// Appends the user's Post-History Instructions (if configured) as the very
// last message of a prompt, with the selected role. Empty = ignored.
export function AppendPostHistoryInstructions(promptMsg, ilsSettings)
{
	const phi = (typeof ilsSettings?.postHistoryInstructions === "string") ? ilsSettings.postHistoryInstructions.trim() : "";
	if (phi === "")
		return promptMsg;

	const role = (["user", "system", "assistant"].includes(ilsSettings?.postHistoryRole)) ? ilsSettings.postHistoryRole : "user";
	return [...promptMsg, { content: phi, role }];
}

// =========================
// Summary Generation Main
// =========================

export async function MakeSummaryPrompt(msgIndex, numMsgAfterSummary, originalMessages, stContext, ilsSettings)
{
	const ilsInstance = GetILSInstance();

	let [ctxOk, ctxSize, resSize] = GetContextSize(stContext);

	if (!ctxOk)
		return { promptOk: false, promptText: "", promptError: "Could not get context size." };

	if (ilsSettings.tokenLimit > 0)
		resSize = ilsSettings.tokenLimit;

	const maxPromptSize = ctxSize - resSize;
	let remainingSize = maxPromptSize;

	// Generate Summary Prompt

	// Add Main Prompt
	const mainPromptMsg = {
		content: ilsSettings.startPrompt + "\n" + ilsSettings.historicalContextStartMarker,
		role: "user" };
	const startPromptTokenCount = await stContext.getTokenCountAsync(mainPromptMsg.content);
	remainingSize -= startPromptTokenCount;

	// Setup Mid-Prompt
	const midPromptMsg = {
		content: ilsSettings.historicalContextEndMarker + "\n" + ((ilsSettings.midPrompt !== "") ? "\n" + ilsSettings.midPrompt : "") + "\n" + ilsSettings.summariseStartMarker,
		role: "user" };
	const midPromptToekenCount = await stContext.getTokenCountAsync(midPromptMsg.content);
	remainingSize -= midPromptToekenCount;

	// Setup End-Prompt
	// The app-locked scene structure instruction is folded in here so existing token budgeting covers it.
	const structureInstruction = BuildStructureInstruction(ilsSettings);
	const endPromptMsg = {
		content: ilsSettings.summariseEndMarker + ((ilsSettings.endPrompt !== "") ? "\n" + ilsSettings.endPrompt : "") + "\n" + structureInstruction,
		role: "user" };
	const endPromptTokenCount = await stContext.getTokenCountAsync(endPromptMsg.content);
	remainingSize -= endPromptTokenCount

	const instructionTokenTotal = startPromptTokenCount + midPromptToekenCount + endPromptTokenCount;

	// Check if Prompt fits
	if (remainingSize < 0)
		return {
			promptOk: false,
			promptText: "",
			promptError: "Prompt instructions too big for context:\nReserved for reply: " + resSize
				+ ";\nStart Prompt: " + startPromptTokenCount
				+ ";\nMid Prompt: " + midPromptToekenCount
				+ ";\nEnd Prompt: " + endPromptTokenCount
				+ ";\nTotal: " + (resSize + instructionTokenTotal) + " of " + ctxSize + " context."
		};

	// - Content to Summarise
	let summariseMsg = [];
	let messagesToSummariseTokenCount = 0;

	for (const [index, msg] of originalMessages.entries())
	{
		const localDepth = originalMessages.length - index - 1 + numMsgAfterSummary;
		if (!msg.is_system)
		{
			let msgText = msg.mes.trim();
			if (ilsInstance.regexEnabled && ilsSettings.regexPreGenerate)
			{
				msgText = getRegexedString(msgText,
					msg.is_user ? regex_placement.USER_INPUT : regex_placement.AI_OUTPUT,
					{ isPrompt: true, isEdit: false, depth: localDepth });
			}

			if (msgText.length > 0)
			{
				messagesToSummariseTokenCount += await stContext.getTokenCountAsync(msgText);
				summariseMsg.push({ content: msgText, role: msg.is_user ? "user" : "assistant" });
			}
		}
	}
	if (summariseMsg.length == 0)
		return { promptOk: false, promptText: "", promptError: "No messages to summarise. Are all messages in the selected range hidden or blank?" };

	remainingSize -= messagesToSummariseTokenCount;

	if (remainingSize < 0)
		return {
			promptOk: false,
			promptText: "",
			promptError: "Messages to summarise too big for context:\nReserved for reply: " + resSize
				+ ";\nStart Prompt: " + startPromptTokenCount
				+ ";\nMid Prompt: " + midPromptToekenCount
				+ ";\nEnd Prompt: " + endPromptTokenCount
				+ ";\nMessages to Summarise: " + messagesToSummariseTokenCount
				+ ";\nTotal: " + (resSize + instructionTokenTotal + messagesToSummariseTokenCount) + " of " + ctxSize + " context."
		};

	// Historic Context
	let historicalMsg = [];

	let historicContex = "";
	let histContextStart = 0;
	if (ilsSettings.historicalContexDepth >= 0)
	{
		histContextStart = msgIndex - ilsSettings.historicalContexDepth;
		if (histContextStart < 0)
			histContextStart = 0;
	}

	let histContextTokenCount = 0;
	for (let i = msgIndex - 1; i >= histContextStart; --i)
	{
		const msg = GetMessageByIndex(i, stContext);

		if (!msg.is_system)
		{
			let msgText = msg.mes.trim();
			const localDepth = originalMessages.length + numMsgAfterSummary + (msgIndex - 1 - i);
			if (ilsInstance.regexEnabled && ilsSettings.regexPreGenerate)
			{
				msgText = getRegexedString(msgText,
					msg.is_user ? regex_placement.USER_INPUT : regex_placement.AI_OUTPUT,
					{ isPrompt: true, isEdit: false, depth: localDepth });
			}

			if (msgText.length > 0)
			{
				const tokenCost = await stContext.getTokenCountAsync(msgText);
				if ((remainingSize - tokenCost) > 0)
				{
					histContextTokenCount += tokenCost;
					remainingSize -= tokenCost;
					historicContex = msgText + historicContex;
					historicalMsg.unshift({ content: msgText, role: msg.is_user ? "user" : "assistant" });
				}
				// Context too full
				else
				{
					break;
				}
			}
		}
	}

	// Combine all parts
	let summaryPromptMessages = [mainPromptMsg, ...historicalMsg, midPromptMsg, ...summariseMsg, endPromptMsg];

	// Finalize
	if (!ilsSettings.useMultiMessage)
	{
		const singleStr = summaryPromptMessages.map(msg => msg.content).join("\n");
		summaryPromptMessages = [{
			content: singleStr,
			role: "user" }]
	}

	return { promptOk: true, promptMsg: AppendPostHistoryInstructions(summaryPromptMessages, ilsSettings), promptError: "" };
}

export async function StartGenerate(stContext, promptMsg, responseTokenLimit = 0)
{
	const ilsInstance = GetILSInstance();
	let queryFuture = null;
	let isOk = true;
	let errText = "";
	let oldMaxTokens = 0;
	let abortCtrl = new AbortController();

	try
	{
		if (stContext.mainApi == "openai" && stContext.chatCompletionSettings.stream_openai)
		{
			// Save and overwrite token limit
			if (responseTokenLimit > 0)
			{
				oldMaxTokens = stContext.chatCompletionSettings.openai_max_tokens;
				stContext.chatCompletionSettings.openai_max_tokens = responseTokenLimit;
			}

			// Type 'normal' because... no idea, I couldn't find documentation and 'quiet' disables streaming.
			queryFuture = sendOpenAIRequest("normal", promptMsg, null, {});
		}
		else if (stContext.mainApi == "textgenerationwebui" && stContext.textCompletionSettings.streaming)
		{
			const rawPrompt = createRawPrompt(promptMsg, stContext.mainApi, false, false, null, null);

			let promptParams = await getTextGenGenerationData(rawPrompt, (responseTokenLimit > 0) ? responseTokenLimit : amount_gen, false, false, null, "normal");
			queryFuture = generateTextGenWithStreaming(promptParams, abortCtrl.signal);
		}
		// For other APIs, code taken from various ST scripts, incomplete and untested.
		// Not sure how generateData maps to what generateKoboldWithStreaming/generateNovelWithStreaming expect
		/*else if ((stContext.mainApi == "kobold" || stContext.mainApi == "koboldhorde") && kai_settings.streaming_kobold)
		{
			/*
			if (kai_settings.preset_settings === 'gui')
			{
				generateData = { prompt: prompt, gui_settings: true, max_length: amount_gen, max_context_length: max_context, api_server: kai_settings.api_server };
			}
			else
			{
				const isHorde = api === 'koboldhorde';
				const koboldSettings = koboldai_settings[koboldai_setting_names[kai_settings.preset_settings]];
				generateData = getKoboldGenerationData(prompt.toString(), koboldSettings, amount_gen, max_context, isHorde, 'quiet');
			}
			* /

			let promptParams = null;
			queryFuture = generateKoboldWithStreaming(promptParams, abortCtrl.signal);
		}
		else if (stContext.mainApi == "novel" && novelai_settings.streaming_novel)
		{
			/*
			const novelSettings = novelai_settings[novelai_setting_names[nai_settings.preset_settings_novel]];
			generateData = getNovelGenerationData(prompt, novelSettings, amount_gen, false, false, null, 'quiet');
			* /

			let promptParams = null;
			queryFuture = generateNovelWithStreaming(promptParams, streamingProcessor.abortController.signal);
		}*/
		else
		{
			let promptParams = { prompt: promptMsg.map(msg => msg.content).join("\n") };
			if (responseTokenLimit > 0)
				promptParams.responseLength = responseTokenLimit;

			const useNewGenerate = (typeof stContext.generateRawData === "function");
			queryFuture = useNewGenerate ? stContext.generateRawData(promptParams) : stContext.generateRaw(promptParams);
		}
	}
	catch (e)
	{
		console.error("[ILS] Failed to get response from LLM.\n" + e);
		isOk = false;
	}

	return { generateQuery: queryFuture, isOk: isOk, errorText: errText, maxResponseTokens: oldMaxTokens, ac: abortCtrl };
}

export async function FinishGenerate(stContext, genStart)
{
	const useNewGenerate = (typeof stContext.generateRawData === "function");

	let responseText = "";
	let reasoningText = null;
	let response = null;
	let isOk = genStart.isOk;

	try
	{
		response = await genStart.generateQuery;
		if (typeof response === 'function') // Streaming Request
		{
			let latestData = {};
			// Copied from another ST script, no idea how this actually is suppoed to work, but just updating till the loop exits seems to work.
			for await (const chunk of response())
			{
				latestData = chunk;
			}
			responseText = latestData?.text ?? "";
			reasoningText = latestData?.state?.reasoning ?? null;
		}
		else
		{
			responseText = useNewGenerate ? stContext.extractMessageFromData(response) : response;
			reasoningText = useNewGenerate ? extractReasoningFromData(response) : null;
		}
	}
	catch (e)
	{
		console.error("[ILS] Failed to get response from LLM");
		responseText = "[Failed to get a response]\nThis can happen if Token limit is too low and reasoning uses up all of it.\nCheck console output for full error message.\nException:\n" + e;
		if (useNewGenerate)
			responseText += "\nRaw Response:\n" + SafeJsonStringify(response);
		isOk = false;
	}

	// Restore token limit
	if (stContext.mainApi == "openai" && genStart.maxResponseTokens > 0)
	{
		stContext.chatCompletionSettings.openai_max_tokens = genStart.maxResponseTokens;
	}

	return { mainMsg: responseText, reasoning: reasoningText, isOk: isOk };
}
