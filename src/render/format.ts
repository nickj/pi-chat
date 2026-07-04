// Formatting adapted from Vercel Chat SDK service converters (MIT).
// Source inspiration:
// - packages/adapter-telegram/src/markdown.ts
// - packages/adapter-discord/src/markdown.ts

import type { ChatService } from "../core/config-types.js";

export interface RenderedChunkPayload {
	text: string;
	parseMode?: "Markdown";
}

function normalizeTelegram(markdown: string): string {
	return markdown
		.replace(/\|(.+)\|/g, (match) => (match.includes("\n") ? match : match))
		.replace(/\r\n/g, "\n")
		.trim();
}

function normalizeDiscord(markdown: string): string {
	return markdown.replace(/(?<!<)@(\w+)/g, "<@$1>").trim();
}

function isSlackControlSequence(value: string): boolean {
	return /^<(?:[@#][A-Z0-9][^>]*|![a-zA-Z][^>]*|https?:\/\/[^>|]+(?:\|[^>]*)?|mailto:[^>|]+(?:\|[^>]*)?)>$/.test(value);
}

function escapeSlackTextPreservingControls(text: string): string {
	let output = "";
	for (let index = 0; index < text.length; index++) {
		const char = text[index];
		if (char === "<") {
			const end = text.indexOf(">", index + 1);
			if (end !== -1) {
				const candidate = text.slice(index, end + 1);
				if (isSlackControlSequence(candidate)) {
					output += candidate;
					index = end;
					continue;
				}
			}
			output += "&lt;";
			continue;
		}
		if (char === ">") {
			output += "&gt;";
			continue;
		}
		if (char === "&") {
			output += "&amp;";
			continue;
		}
		output += char;
	}
	return output;
}

function escapeSlackLinkLabel(label: string): string {
	return label.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

function normalizeSlack(markdown: string): string {
	return escapeSlackTextPreservingControls(
		markdown
			.replace(/\[([^\]\n]+)\]\((https?:\/\/[^\s)]+|mailto:[^\s)]+)\)/g, (_match, label: string, url: string) => {
				return `<${url.replace(/</g, "%3C").replace(/>/g, "%3E")}|${escapeSlackLinkLabel(label)}>`;
			})
			.replace(/\*\*([^*\n](?:[^*]|\*(?!\*))*?)\*\*/g, "*$1*")
			.replace(/~~([^~\n](?:[^~]|~(?!~))*?)~~/g, "~$1~")
			.replace(/\r\n/g, "\n")
			.trim(),
	);
}

export function formatMarkdownForService(service: ChatService, markdown: string): RenderedChunkPayload {
	if (service === "telegram") return { text: normalizeTelegram(markdown), parseMode: "Markdown" };
	if (service === "slack") return { text: normalizeSlack(markdown) };
	return { text: normalizeDiscord(markdown) };
}

export function maxMessageLength(service: ChatService): number {
	if (service === "telegram") return 4096;
	if (service === "slack") return 12000;
	return 2000;
}
