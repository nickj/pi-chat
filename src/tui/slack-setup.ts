import type { ExtensionContext } from "@mariozechner/pi-coding-agent";

import { saveChatConfig } from "../config.js";
import type { ChatConfig, SlackAccountConfig } from "../core/config-types.js";
import { makeAccountKey } from "../core/keys.js";
import { refreshAccountSnapshot, updateAccountIdentityFromSnapshot, validateAccountDraft } from "../services/index.js";
import { runWithLoader, showNotice } from "./dialogs.js";

interface SlackDraft {
	name: string;
	botToken: string;
	appToken: string;
}

const SLACK_SETUP_HELP = `Slack setup requirements:

1. Create or open a Slack app.
2. Enable Socket Mode.
3. Create an app-level token (xapp-...) with connections:write.
4. Install a bot token (xoxb-...) with scopes:
   chat:write, reactions:write, files:read, files:write, users:read, team:read,
   channels:read, groups:read, im:read, mpim:read,
   channels:history, groups:history, im:history, mpim:history.
5. Subscribe the bot to events:
   message.channels, message.groups, message.im, message.mpim.
6. Invite the bot to any private/public channel you want pi-chat to read.`;

function ensureUniqueKey(existing: Record<string, unknown>, base: string): string {
	if (!existing[base]) return base;
	let index = 2;
	while (existing[`${base}-${index}`]) index += 1;
	return `${base}-${index}`;
}

async function promptSlackDraft(ctx: ExtensionContext): Promise<SlackDraft | undefined> {
	await showNotice(ctx, "Slack setup", SLACK_SETUP_HELP, "info");
	const label = await ctx.ui.input("Slack account label", "slack-bot");
	if (label === undefined) return undefined;
	const botToken = await ctx.ui.input("Slack bot token (xoxb-...)", "");
	if (!botToken?.trim()) return undefined;
	const appToken = await ctx.ui.input("Slack app-level token for Socket Mode (xapp-...)", "");
	if (!appToken?.trim()) return undefined;
	return { name: label.trim() || "slack-bot", botToken: botToken.trim(), appToken: appToken.trim() };
}

export async function createSlackAccountWithGuidedSetup(
	ctx: ExtensionContext,
	config: ChatConfig,
): Promise<string | undefined> {
	const draft = await promptSlackDraft(ctx);
	if (!draft) return undefined;
	const validation = await runWithLoader(ctx, "Validating Slack tokens...", () =>
		validateAccountDraft({
			service: "slack",
			botToken: draft.botToken,
			appToken: draft.appToken,
			name: draft.name,
		}),
	);
	if (validation.error) {
		await showNotice(ctx, "Slack setup error", validation.error, "error");
		return undefined;
	}
	if (!validation.value) return undefined;
	const key = ensureUniqueKey(
		config.accounts,
		makeAccountKey("slack", draft.name || validation.value.identity.workspaceName || validation.value.identity.name),
	);
	let account: SlackAccountConfig = {
		service: "slack",
		name: draft.name,
		botToken: draft.botToken,
		appToken: draft.appToken,
		teamId: validation.value.identity.workspaceId,
		teamName: validation.value.identity.workspaceName,
		botUserId: validation.value.identity.id,
		botUsername: validation.value.identity.userName,
		channels: {},
		access: { ignoreBots: true },
	};
	const snapshot = await runWithLoader(ctx, "Discovering Slack conversations...", () =>
		refreshAccountSnapshot(key, account),
	);
	if (snapshot.error) {
		await showNotice(ctx, "Slack setup error", snapshot.error, "error");
		return undefined;
	}
	if (!snapshot.value) return undefined;
	account = updateAccountIdentityFromSnapshot(account, snapshot.value) as SlackAccountConfig;
	config.accounts[key] = account;
	await saveChatConfig(config);
	if ((snapshot.value.warnings?.length ?? 0) > 0) {
		await showNotice(ctx, "Slack account created with notes", (snapshot.value.warnings ?? []).join("\n"), "warning");
	} else {
		await showNotice(ctx, "Slack account created", `Created ${key}`, "info");
	}
	return key;
}
