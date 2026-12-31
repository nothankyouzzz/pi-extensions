import type { JsonValue } from "@earendil-works/pi-ai";

/** Only pass the public projection, never a renderer's private details. */
export function toolResult<T>(text: string, structuredContent: JsonValue, details: T) {
	return { content: [{ type: "text" as const, text }], structuredContent, details };
}

/** For bounded, public JSON responses already rendered verbatim. */
export function jsonResult(data: JsonValue, isError = false) {
	return { ...toolResult(JSON.stringify(data), data, undefined), ...(isError && { isError }) };
}
