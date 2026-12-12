// SillyTavern - Inline Summary Extension - Common

// =========================
// Constants
// =========================

export const kExtensionName = "InlineSummary";
export const kExtensionFolderPath = `scripts/extensions/third-party/${kExtensionName}`;
export const kSettingsFile = `${kExtensionFolderPath}/settings.html`;
export const kDefaultsFile = `${kExtensionFolderPath}/defaults.json`;
export const kExtraDataKey = "ILS_Data";
export const kOriginalMessagesKey = "OriginalMessages";
export const kMessageEstimatedTokenCountKey = "EstimatedTokens";
export const kAbstractKey = "Abstract";                  // ILS_Data.Abstract
export const kKeywordsKey = "Keywords";                  // ILS_Data.Keywords
export const kHeaderDelimiter = "\n<<<ILS_HEADER>>>\n";  // header | body separator inside mes

const kILSGlobalKey = Symbol.for("InlineSummary.ILS");

// =========================
// Includes/API/Globals
// =========================

import { amount_gen } from "../../../../script.js";

// =========================
// Globals
// =========================

export function GetILSInstance()
{
	const g = globalThis;

	if (!g[kILSGlobalKey])
		g[kILSGlobalKey] = {};

	return g[kILSGlobalKey];
}

export function IsOperationLockEngaged()
{
	const ilsInstance = GetILSInstance()
	if (ilsInstance.operationLock)
		return true;

	return false;
}

// =========================
// Util
// =========================

export function ShowError(text, exception)
{
	let errText = "[ILS] " + text;
	if (exception)
		errText += "\nError Info:\n" + exception;
	console.error(errText);
	toastr.error(errText);
}

export function ShowWarning(text, exception)
{
	let errText = "[ILS] " + text;
	if (exception)
		errText += "\nWarning Info:\n" + exception;
	console.warn(errText);
	toastr.warning(errText);
}

export function SafeJsonStringify(obj)
{
	try
	{
		return JSON.stringify(obj);
	}
	catch
	{
		return String(obj);
	}
}

export function Sleep(ms)
{
	return new Promise(resolve => setTimeout(resolve, ms));
}

export function Debounce(fn, delay)
{
	let timeout;
	return function (...args)
	{
		clearTimeout(timeout);
		timeout = setTimeout(() => fn.apply(this, args), delay);
	};
}

// =========================
// Scene Structure Helpers
// =========================

// Scene `mes` layout: `<header><kHeaderDelimiter><body>`
// Legacy scenes have no delimiter and are treated as body-only.

export function SplitSceneMes(mes)
{
	const str = (typeof mes === "string") ? mes : "";
	const idx = str.indexOf(kHeaderDelimiter);
	if (idx === -1)
		return { header: "", body: str };

	return { header: str.slice(0, idx), body: str.slice(idx + kHeaderDelimiter.length) };
}

export function JoinSceneMes(header, body)
{
	return ((header ?? "") + kHeaderDelimiter + (body ?? ""));
}

export function IsStructuredScene(msgObject)
{
	if (!msgObject)
		return false;

	if (typeof msgObject[kExtraDataKey]?.[kAbstractKey] === "string")
		return true;

	return (typeof msgObject.mes === "string") && msgObject.mes.includes(kHeaderDelimiter);
}

export function GetFoldedOriginalTokens(msgObject)
{
	const originals = msgObject?.[kExtraDataKey]?.[kOriginalMessagesKey];
	if (!Array.isArray(originals))
		return 0;

	const estimatedTokens = msgObject?.[kExtraDataKey]?.[kMessageEstimatedTokenCountKey]
		?? msgObject?.extra?.[kExtraDataKey]?.[kMessageEstimatedTokenCountKey]
		?? null;

	let origTokens = 0;
	for (let i = 0; i < originals.length; ++i)
	{
		const msg = originals[i];

		if (msg?.is_system)
			continue;

		const cachedTokenCount = estimatedTokens?.[i];
		// token_count does include reasoning, which we do not summarise, so only use it on chats where we do our own maths.
		origTokens += Number((cachedTokenCount == null) ? (msg?.extra?.token_count ?? 0) : cachedTokenCount) || 0;
	}

	return origTokens;
}

// =========================
// ST Helpers
// =========================

export function GetMessageByIndex(msgIndex, stContext)
{
	return stContext.chat[msgIndex];
}

export function GetContextSize(stContext)
{
	const apiMode = stContext.mainApi?.toLowerCase();

	let ctxOk = false; // Success
	let ctxSize = 0; // Total context size
	let reservedSize = 0; // Reserved for reply

	switch (apiMode)
	{
		case "textgenerationwebui":
		case "novel":
		case "koboldhorde":
		case "kobold":
			ctxOk = true;
			ctxSize = stContext.maxContext;
			reservedSize = amount_gen;
			break;

		case "openai":
			ctxOk = true;
			ctxSize = stContext.chatCompletionSettings.openai_max_context;
			reservedSize = stContext.chatCompletionSettings.openai_max_tokens;
			break;

		default:
			ShowError("Unsupported Mode: '" + stContext.mainApi + "'.");
			break;
	}

	return [ctxOk, ctxSize, reservedSize];
}
