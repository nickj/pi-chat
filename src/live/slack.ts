import { stat } from "node:fs/promises";

import WebSocket from "ws";

import type { ResolvedConversation, SlackAccountConfig } from "../core/config-types.js";
import type { InboundMessageInput } from "../core/runtime-types.js";
import { chunkText } from "../render/chunking.js";
import { formatMarkdownForService, maxMessageLength } from "../render/format.js";
import { StreamingPreview } from "../render/streaming.js";
import { fetchBinary, readLocalAttachment, storeDownloadedAttachment, textMentionsBot } from "./common.js";
import type { LiveConnection, LiveConnectionHandlers, ResumeState } from "./types.js";

interface SlackResponseBase {
	ok: boolean;
	error?: string;
	response_metadata?: { next_cursor?: string; messages?: string[]; warnings?: string[] };
}

interface SlackSocketOpenResponse extends SlackResponseBase {
	url: string;
}

interface SlackMessageResponse extends SlackResponseBase {
	channel?: string;
	ts?: string;
}

interface SlackHistoryResponse extends SlackResponseBase {
	messages?: SlackMessageEvent[];
	has_more?: boolean;
}

interface SlackUsersInfoResponse extends SlackResponseBase {
	user?: SlackUser;
}

interface SlackUploadUrlResponse extends SlackResponseBase {
	upload_url: string;
	file_id: string;
}

interface SlackCompleteUploadResponse extends SlackResponseBase {
	files?: Array<{ id: string; title?: string }>;
}

interface SlackUser {
	id: string;
	name?: string;
	real_name?: string;
	profile?: { display_name?: string; real_name?: string };
}

interface SlackFile {
	id: string;
	name?: string;
	title?: string;
	mimetype?: string;
	filetype?: string;
	url_private?: string;
	url_private_download?: string;
	size?: number;
}

interface SlackMessageEvent {
	type: string;
	channel?: string;
	user?: string;
	bot_id?: string;
	username?: string;
	subtype?: string;
	text?: string;
	ts?: string;
	thread_ts?: string;
	files?: SlackFile[];
	hidden?: boolean;
	deleted_ts?: string;
}

interface SlackEventsPayload {
	type?: string;
	event_id?: string;
	event?: SlackMessageEvent;
}

interface SlackSocketEnvelope {
	envelope_id?: string;
	type?: string;
	payload?: SlackEventsPayload;
}

function encodeSlackBody(body: Record<string, unknown>): URLSearchParams {
	const params = new URLSearchParams();
	for (const [key, value] of Object.entries(body)) {
		if (value === undefined || value === null) continue;
		if (typeof value === "object") params.set(key, JSON.stringify(value));
		else params.set(key, String(value));
	}
	return params;
}

async function callSlack<T extends SlackResponseBase>(
	token: string,
	method: string,
	body: Record<string, unknown> = {},
	signal?: AbortSignal,
): Promise<T> {
	const response = await fetch(`https://slack.com/api/${method}`, {
		method: "POST",
		headers: { authorization: `Bearer ${token}`, "content-type": "application/x-www-form-urlencoded" },
		body: encodeSlackBody(body),
		signal,
	});
	const data = (await response.json()) as T;
	if (!response.ok || !data.ok) {
		const details = [data.error || `Slack API ${method} failed`, ...(data.response_metadata?.messages ?? [])].join(
			": ",
		);
		throw new Error(`${method}: ${details}`);
	}
	return data;
}

function slackTimestampCompare(a: string | undefined, b: string | undefined): number {
	return Number(a ?? 0) - Number(b ?? 0);
}

function userDisplayName(user: SlackUser | undefined): string | undefined {
	if (!user) return undefined;
	return user.profile?.display_name || user.profile?.real_name || user.real_name || user.name || user.id;
}

function isSupportedMessageEvent(event: SlackMessageEvent): boolean {
	if (event.hidden || event.deleted_ts) return false;
	if (event.subtype === undefined) return true;
	return event.subtype === "file_share" || event.subtype === "thread_broadcast";
}

async function downloadSlackFiles(
	conversation: ResolvedConversation,
	account: SlackAccountConfig,
	messageId: string,
	files: SlackFile[] | undefined,
): Promise<NonNullable<InboundMessageInput["attachments"]>> {
	const attachments: NonNullable<InboundMessageInput["attachments"]> = [];
	let index = 0;
	for (const file of files ?? []) {
		const url = file.url_private_download || file.url_private;
		if (!url) continue;
		try {
			const data = await fetchBinary(url, { authorization: `Bearer ${account.botToken}` });
			attachments.push(
				await storeDownloadedAttachment(
					conversation,
					messageId,
					++index,
					file.name || file.title || file.id || `slack-file-${index}`,
					data,
					file.mimetype,
					url,
				),
			);
		} catch {
			// A file may be inaccessible because of Slack retention, permissions, or remote file providers.
			// Keep processing the rest of the message instead of dropping the text event.
		}
	}
	return attachments;
}

async function messageToInput(
	conversation: ResolvedConversation,
	account: SlackAccountConfig,
	event: SlackMessageEvent,
	userCache: Map<string, string | undefined>,
): Promise<InboundMessageInput | undefined> {
	if (event.channel !== conversation.channel.id) return undefined;
	if (!event.ts) return undefined;
	if (!isSupportedMessageEvent(event)) return undefined;
	if (event.user && event.user === account.botUserId) return undefined;
	const userId = event.user || event.bot_id || event.username || "unknown";
	let userName = userCache.get(userId);
	if (userName === undefined && event.user) {
		try {
			const info = await callSlack<SlackUsersInfoResponse>(account.botToken, "users.info", { user: event.user });
			userName = userDisplayName(info.user);
		} catch {
			userName = event.username || userId;
		}
		userCache.set(userId, userName);
	}
	const text = event.text || "";
	const attachments = await downloadSlackFiles(conversation, account, event.ts, event.files);
	return {
		messageId: event.ts,
		threadId: event.thread_ts || event.ts,
		userId,
		userName: userName || event.username || userId,
		text,
		mentionedBot: textMentionsBot(text, account.botUsername, account.botUserId),
		isBot: Boolean(event.bot_id) || event.subtype === "bot_message",
		attachments,
	};
}

async function openSlackSocket(appToken: string): Promise<WebSocket> {
	const connection = await callSlack<SlackSocketOpenResponse>(appToken, "apps.connections.open");
	const socket = new WebSocket(connection.url);
	await new Promise<void>((resolve, reject) => {
		const timer = setTimeout(() => reject(new Error("Slack Socket Mode connection timed out")), 15000);
		const cleanup = () => {
			clearTimeout(timer);
			socket.off("open", onOpen);
			socket.off("error", onError);
		};
		const onOpen = () => {
			cleanup();
			resolve();
		};
		const onError = (error: Error) => {
			cleanup();
			reject(error);
		};
		socket.on("open", onOpen);
		socket.on("error", onError);
	});
	return socket;
}

async function catchUp(
	conversation: ResolvedConversation,
	account: SlackAccountConfig,
	handlers: LiveConnectionHandlers,
	resumeState?: ResumeState,
	userCache = new Map<string, string | undefined>(),
): Promise<void> {
	const oldest = resumeState?.cursor || resumeState?.messageId;
	const byTs = new Map<string, SlackMessageEvent>();
	let cursor: string | undefined;
	do {
		const page = await callSlack<SlackHistoryResponse>(account.botToken, "conversations.history", {
			channel: conversation.channel.id,
			...(oldest ? { oldest } : {}),
			inclusive: false,
			limit: 200,
			...(cursor ? { cursor } : {}),
		});
		for (const message of page.messages ?? []) {
			if (message.ts) byTs.set(message.ts, { ...message, channel: message.channel || conversation.channel.id });
			if (
				message.ts &&
				(!message.thread_ts || message.thread_ts === message.ts) &&
				(message as { reply_count?: number }).reply_count
			) {
				let repliesCursor: string | undefined;
				do {
					const repliesPage: SlackHistoryResponse = await callSlack<SlackHistoryResponse>(
						account.botToken,
						"conversations.replies",
						{
							channel: conversation.channel.id,
							ts: message.ts,
							...(oldest ? { oldest } : {}),
							inclusive: false,
							limit: 200,
							...(repliesCursor ? { cursor: repliesCursor } : {}),
						},
					);
					const replyMessages: SlackMessageEvent[] = repliesPage.messages ?? [];
					for (const replyMessage of replyMessages) {
						if (!replyMessage.ts || replyMessage.ts === message.ts) continue;
						byTs.set(replyMessage.ts, {
							...replyMessage,
							channel: replyMessage.channel || conversation.channel.id,
							thread_ts: message.ts,
						});
					}
					repliesCursor = repliesPage.response_metadata?.next_cursor || undefined;
				} while (repliesCursor);
			}
		}
		cursor = page.response_metadata?.next_cursor || undefined;
	} while (cursor);
	const messages = [...byTs.values()].sort((a, b) => slackTimestampCompare(a.ts, b.ts));
	for (const message of messages) {
		const input = await messageToInput(conversation, account, message, userCache);
		if (!input) continue;
		await handlers.onMessage(input, { cursor: input.messageId, messageId: input.messageId });
	}
}

async function addSlackReaction(
	account: SlackAccountConfig,
	channel: string,
	timestamp: string,
	name: string,
): Promise<void> {
	try {
		await callSlack(account.botToken, "reactions.add", { channel, timestamp, name });
	} catch (error) {
		if (error instanceof Error && error.message.includes("already_reacted")) return;
		throw error;
	}
}

async function removeSlackReaction(
	account: SlackAccountConfig,
	channel: string,
	timestamp: string,
	name: string,
): Promise<void> {
	try {
		await callSlack(account.botToken, "reactions.remove", { channel, timestamp, name });
	} catch (error) {
		if (error instanceof Error && error.message.includes("no_reaction")) return;
		throw error;
	}
}

async function postSlackMessage(
	account: SlackAccountConfig,
	channel: string,
	text: string,
	signal?: AbortSignal,
	threadTs?: string,
): Promise<string> {
	const response = await callSlack<SlackMessageResponse>(
		account.botToken,
		"chat.postMessage",
		{
			channel,
			text,
			mrkdwn: true,
			thread_ts: threadTs,
		},
		signal,
	);
	if (!response.ts) throw new Error("Slack chat.postMessage did not return a message timestamp");
	return response.ts;
}

async function uploadSlackFile(
	account: SlackAccountConfig,
	channel: string,
	path: string,
	signal?: AbortSignal,
	threadTs?: string,
	initialComment?: string,
): Promise<string> {
	const file = await readLocalAttachment(path);
	const fileStats = await stat(path);
	const upload = await callSlack<SlackUploadUrlResponse>(
		account.botToken,
		"files.getUploadURLExternal",
		{ filename: file.name, length: fileStats.size },
		signal,
	);
	const uploadResponse = await fetch(upload.upload_url, {
		method: "POST",
		headers: file.mimeType ? { "content-type": file.mimeType } : undefined,
		body: Buffer.from(file.data),
		signal,
	});
	if (!uploadResponse.ok) throw new Error(`Slack file upload failed: ${uploadResponse.status}`);
	const completed = await callSlack<SlackCompleteUploadResponse>(
		account.botToken,
		"files.completeUploadExternal",
		{
			files: [{ id: upload.file_id, title: file.name }],
			channel_id: channel,
			thread_ts: threadTs,
			initial_comment: initialComment,
		},
		signal,
	);
	return completed.files?.[0]?.id || upload.file_id;
}

async function sendSlackMessage(
	account: SlackAccountConfig,
	channel: string,
	content: string,
	attachmentPaths: string[] = [],
	signal?: AbortSignal,
	replyToMessageId?: string,
	replyThreadId?: string,
): Promise<string> {
	const rendered = formatMarkdownForService("slack", content);
	const threadTs = replyThreadId || replyToMessageId;
	const chunks = chunkText(rendered.text, maxMessageLength("slack")).filter((chunk) => chunk.trim().length > 0);
	let firstId: string | undefined;
	for (const chunk of chunks) {
		const id = await postSlackMessage(account, channel, chunk, signal, threadTs);
		firstId ??= id;
	}
	for (const path of attachmentPaths) {
		const id = await uploadSlackFile(account, channel, path, signal, threadTs);
		firstId ??= id;
	}
	return firstId || "";
}

export async function connectSlackLive(
	conversation: ResolvedConversation,
	handlers: LiveConnectionHandlers,
	resumeState?: ResumeState,
): Promise<LiveConnection> {
	const account = conversation.account as SlackAccountConfig;
	const userCache = new Map<string, string | undefined>();
	const seenEvents = new Set<string>();
	const pendingEvents: SlackMessageEvent[] = [];
	let caughtUp = false;
	let closed = false;
	let disconnectFired = false;
	const socket = await openSlackSocket(account.appToken);
	const preview = new StreamingPreview(conversation.service, {
		create: async (text, _parseMode, replyToMessageId, replyThreadId) => {
			return sendSlackMessage(account, conversation.channel.id, text, [], undefined, replyToMessageId, replyThreadId);
		},
		edit: async (id, text) => {
			await callSlack(account.botToken, "chat.update", {
				channel: conversation.channel.id,
				ts: id,
				text,
				mrkdwn: true,
			});
		},
		delete: async (id) => {
			await callSlack(account.botToken, "chat.delete", { channel: conversation.channel.id, ts: id });
		},
	});
	const fireDisconnect = () => {
		if (closed || disconnectFired) return;
		disconnectFired = true;
		void handlers.onDisconnect?.();
	};
	const addWorkingReaction = async (messageId: string): Promise<boolean> => {
		try {
			await addSlackReaction(account, conversation.channel.id, messageId, "eyes");
			return true;
		} catch {
			// Missing reactions:write or message-specific Slack errors should not block chat handling.
			return false;
		}
	};
	const removeWorkingReaction = async (messageId: string): Promise<void> => {
		try {
			await removeSlackReaction(account, conversation.channel.id, messageId, "eyes");
		} catch {
			// Best-effort only.
		}
	};
	const processEvent = async (event: SlackMessageEvent): Promise<void> => {
		const eventKey = `${event.channel || conversation.channel.id}:${event.ts || "unknown"}:${event.subtype || "message"}`;
		if (seenEvents.has(eventKey)) return;
		seenEvents.add(eventKey);
		if (seenEvents.size > 5000) seenEvents.clear();
		const reactionMessageId =
			event.channel === conversation.channel.id &&
			event.ts &&
			isSupportedMessageEvent(event) &&
			event.user !== account.botUserId
				? event.ts
				: undefined;
		const reactionAdded = reactionMessageId ? await addWorkingReaction(reactionMessageId) : false;
		let keepReaction = false;
		try {
			const input = await messageToInput(conversation, account, event, userCache);
			if (!input) return;
			const result = await handlers.onMessage(input, { cursor: input.messageId, messageId: input.messageId });
			keepReaction = result?.jobQueued ?? false;
		} finally {
			if (reactionAdded && reactionMessageId && !keepReaction) await removeWorkingReaction(reactionMessageId);
		}
	};
	const onMessage = (data: WebSocket.RawData) => {
		void (async () => {
			try {
				const envelope = JSON.parse(data.toString()) as SlackSocketEnvelope;
				if (envelope.envelope_id) socket.send(JSON.stringify({ envelope_id: envelope.envelope_id }));
				const event = envelope.payload?.event;
				if (!event || (event.type !== "message" && event.type !== "app_mention")) return;
				if (!caughtUp) {
					pendingEvents.push(event);
					return;
				}
				await processEvent(event);
			} catch (error) {
				await handlers.onError(error instanceof Error ? error : new Error(String(error)));
			}
		})();
	};
	socket.on("message", onMessage);
	socket.on("error", (error) => void handlers.onError(error instanceof Error ? error : new Error(String(error))));
	socket.on("close", () => fireDisconnect());

	try {
		await catchUp(conversation, account, handlers, resumeState, userCache);
		await handlers.onCaughtUp();
		caughtUp = true;
		for (const event of pendingEvents.splice(0)) await processEvent(event);
	} catch (error) {
		closed = true;
		socket.off("message", onMessage);
		socket.close();
		throw error;
	}

	return {
		conversation,
		disconnect: async () => {
			closed = true;
			socket.off("message", onMessage);
			socket.close();
		},
		sendImmediate: async (text, replyToMessageId, replyThreadId) => {
			return sendSlackMessage(account, conversation.channel.id, text, [], undefined, replyToMessageId, replyThreadId);
		},
		send: async (text, attachmentPaths = [], signal, replyToMessageId, replyThreadId) =>
			sendSlackMessage(
				account,
				conversation.channel.id,
				text,
				attachmentPaths,
				signal,
				replyToMessageId,
				replyThreadId,
			),
		startTyping: async () => {},
		stopTyping: async () => {},
		syncPreview: async (markdown, done = false) => preview.update(markdown, done),
		clearPreview: async () => preview.clear(),
		setReplyTo: (messageId, threadId) => preview.setReplyTo(messageId, threadId),
		addReaction: async (messageId, emoji) => {
			await addSlackReaction(account, conversation.channel.id, messageId, emoji);
		},
		removeReaction: async (messageId, emoji) => {
			await removeSlackReaction(account, conversation.channel.id, messageId, emoji);
		},
	};
}
