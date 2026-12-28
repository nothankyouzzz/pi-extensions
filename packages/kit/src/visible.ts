/** Project exactly the text the user could see. Shared by recall, session
 * previews and selective handoffs. Never fall back to serializing a block. */
export function visibleText(message: unknown) {
	if (!message || typeof message !== "object" || !("role" in message) || !("content" in message)) return;
	const { role, content } = message;
	if (role !== "user" && role !== "assistant") return;
	if (role === "user" && typeof content === "string") return { role, text: content } as const;
	if (!Array.isArray(content)) return;
	const parts: string[] = [];
	for (const part of content) {
		if (part?.type === "text" && typeof part.text === "string") parts.push(part.text);
	}
	return { role, text: parts.join("\n") } as const;
}
