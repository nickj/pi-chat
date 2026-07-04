import type { SlackAccountConfig } from "../core/config-types.js";
import type {
	AccountValidationResult,
	DiscoveredChannel,
	DiscoveredUser,
	DiscoverySnapshot,
} from "../core/discovery-types.js";
import type { AccountDraft, DiscoveryProvider } from "./types.js";

interface SlackResponseBase {
	ok: boolean;
	error?: string;
	response_metadata?: { next_cursor?: string; warnings?: string[]; messages?: string[] };
}

interface SlackAuthTest extends SlackResponseBase {
	url?: string;
	team?: string;
	user?: string;
	team_id?: string;
	user_id?: string;
	bot_id?: string;
}

interface SlackTeamInfo extends SlackResponseBase {
	team?: { id: string; name: string };
}

interface SlackUserInfo extends SlackResponseBase {
	user?: SlackUser;
}

interface SlackUsersList extends SlackResponseBase {
	members?: SlackUser[];
}

interface SlackConversationsList extends SlackResponseBase {
	channels?: SlackConversation[];
}

interface SlackUser {
	id: string;
	name?: string;
	real_name?: string;
	deleted?: boolean;
	is_bot?: boolean;
	profile?: {
		display_name?: string;
		real_name?: string;
	};
}

interface SlackConversation {
	id: string;
	name?: string;
	is_channel?: boolean;
	is_group?: boolean;
	is_im?: boolean;
	is_mpim?: boolean;
	is_private?: boolean;
	is_archived?: boolean;
	user?: string;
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
): Promise<T> {
	const response = await fetch(`https://slack.com/api/${method}`, {
		method: "POST",
		headers: { authorization: `Bearer ${token}`, "content-type": "application/x-www-form-urlencoded" },
		body: encodeSlackBody(body),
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

async function validateSlackIdentity(botToken: string): Promise<AccountValidationResult> {
	const auth = await callSlack<SlackAuthTest>(botToken, "auth.test");
	const [team, userInfo] = await Promise.all([
		auth.team_id
			? callSlack<SlackTeamInfo>(botToken, "team.info", { team: auth.team_id }).catch(() => undefined)
			: undefined,
		auth.user_id
			? callSlack<SlackUserInfo>(botToken, "users.info", { user: auth.user_id }).catch(() => undefined)
			: undefined,
	]);
	const user = userInfo?.user;
	const displayName =
		user?.profile?.display_name || user?.profile?.real_name || user?.real_name || user?.name || auth.user;
	return {
		identity: {
			id: auth.user_id || auth.bot_id || auth.user || "unknown",
			name: displayName || auth.user || auth.user_id || "Slack bot",
			userName: user?.name || auth.user,
			workspaceId: auth.team_id,
			workspaceName: team?.team?.name || auth.team,
		},
		warnings: [
			"Slack roles are not supported by pi-chat; use allowed users for access restrictions.",
			"Socket Mode requires an xapp app-level token with connections:write in addition to the xoxb bot token.",
		],
	};
}

async function listSlackUsers(botToken: string): Promise<SlackUser[]> {
	const users: SlackUser[] = [];
	let cursor: string | undefined;
	do {
		const page = await callSlack<SlackUsersList>(botToken, "users.list", {
			limit: 200,
			...(cursor ? { cursor } : {}),
		});
		users.push(...(page.members ?? []));
		cursor = page.response_metadata?.next_cursor || undefined;
	} while (cursor);
	return users;
}

async function listSlackConversations(botToken: string): Promise<SlackConversation[]> {
	const channels: SlackConversation[] = [];
	let cursor: string | undefined;
	do {
		const page = await callSlack<SlackConversationsList>(botToken, "conversations.list", {
			exclude_archived: true,
			limit: 200,
			types: "public_channel,private_channel,im,mpim",
			...(cursor ? { cursor } : {}),
		});
		channels.push(...(page.channels ?? []));
		cursor = page.response_metadata?.next_cursor || undefined;
	} while (cursor);
	return channels;
}

function userDisplayName(user: SlackUser | undefined): string | undefined {
	if (!user) return undefined;
	return user.profile?.display_name || user.profile?.real_name || user.real_name || user.name || user.id;
}

export const slackDiscoveryProvider: DiscoveryProvider = {
	service: "slack",
	async validate(draft: AccountDraft): Promise<AccountValidationResult> {
		const result = await validateSlackIdentity(draft.botToken);
		if (!draft.appToken?.trim()) {
			return {
				...result,
				warnings: [...(result.warnings ?? []), "No Slack app token was provided yet; live connections need xapp-..."],
			};
		}
		await callSlack(draft.appToken, "apps.connections.open").catch((error) => {
			throw new Error(`Slack app token validation failed: ${error instanceof Error ? error.message : String(error)}`);
		});
		return result;
	},
	async fetchSnapshot(accountId: string, account: SlackAccountConfig): Promise<DiscoverySnapshot> {
		const validation = await validateSlackIdentity(account.botToken);
		const warnings = [...(validation.warnings ?? [])];
		const users = await listSlackUsers(account.botToken).catch((error) => {
			warnings.push(`Could not list Slack users: ${error instanceof Error ? error.message : String(error)}`);
			return [];
		});
		const userById = new Map(users.map((user) => [user.id, user]));
		const conversations = await listSlackConversations(account.botToken).catch((error) => {
			warnings.push(`Could not list Slack conversations: ${error instanceof Error ? error.message : String(error)}`);
			return [];
		});
		const channels: DiscoveredChannel[] = conversations
			.filter((channel) => !channel.is_archived)
			.map((channel) => {
				const dmUser = channel.user ? userById.get(channel.user) : undefined;
				const name = channel.is_im
					? `dm-${userDisplayName(dmUser) || channel.user || channel.id}`
					: channel.name || channel.id;
				return { id: channel.id, name, dm: channel.is_im ?? false };
			});
		const discoveredUsers: DiscoveredUser[] = users
			.filter((user) => !user.deleted)
			.map((user) => ({
				id: user.id,
				name: user.name || user.id,
				displayName: userDisplayName(user),
				isBot: user.is_bot,
			}));
		return {
			accountId,
			service: "slack",
			fetchedAt: new Date().toISOString(),
			identity: validation.identity,
			channels: channels.sort((a, b) => a.name.localeCompare(b.name)),
			users: discoveredUsers.sort((a, b) => (a.displayName || a.name).localeCompare(b.displayName || b.name)),
			roles: [],
			warnings,
			capabilities: {
				canListChannels: channels.length > 0,
				canListUsers: discoveredUsers.length > 0,
				canListRoles: false,
			},
		};
	},
};
