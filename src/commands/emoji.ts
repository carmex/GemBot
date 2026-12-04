/*
 * GemBot: An intelligent Slack assistant with AI capabilities.
 * Copyright (C) 2025 David Lott
 *
 * This program is free software: you can redistribute it and/or modify
 * it under the terms of the GNU General Public License as published by
 * the Free Software Foundation, either version 3 of the License, or
 * (at your option) any later version.
 *
 * This program is distributed in the hope that it will be useful,
 * but WITHOUT ANY WARRANTY; without even the implied warranty of
 * MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE. See the
 * GNU General Public License for more details.
 *
 * You should have received a copy of the GNU General Public License
 * along with this program. If not, see <https://www.gnu.org/licenses/>.
 */

import { App } from '@slack/bolt';
import { config } from '../config';
import {
    EMOJI_NOT_CONFIGURED_ERROR,
    EmojiCredentials,
    fetchImageBuffer,
    hasEmojiCredentials,
    parseEmojiCommandArgs,
    uploadCustomEmojiToSlack,
    validateAndPrepareEmojiImage,
} from '../features/emoji-manager';
import { sleep } from '../features/utils';

export interface EmojiCommandMessage {
    channel: string;
    ts: string;
    thread_ts?: string;
    user?: string;
    bot_id?: string;
}

export interface HandleEmojiCommandParams {
    message: EmojiCommandMessage;
    rawArgs: string;
    client: any;
    say: (args: { text: string; thread_ts?: string }) => Promise<any>;
}

export interface HandleEmojiCommandDeps {
    credentials?: EmojiCredentials;
    allowPrivateUrls?: boolean;
    fetchImpl?: typeof fetch;
    reactionRetryDelaysMs?: number[];
    sleepFn?: (ms: number) => Promise<void>;
}

function getSlackApiErrorCode(error: any): string | undefined {
    if (error?.data?.error && typeof error.data.error === 'string') {
        return error.data.error;
    }
    if (error?.message && typeof error.message === 'string') {
        const match = error.message.match(/An API error occurred:\s*([a-z0-9_]+)/i);
        if (match) return match[1];
    }
    return undefined;
}

export async function handleEmojiCommand(
    { message, rawArgs, client, say }: HandleEmojiCommandParams,
    deps?: HandleEmojiCommandDeps
): Promise<void> {
    const threadTs = message.thread_ts || message.ts;

    try {
        // 1. Parse and validate command arguments
        const parsed = parseEmojiCommandArgs(rawArgs, {
            allowPrivateUrls: deps?.allowPrivateUrls,
        });
        if (!parsed.ok) {
            await say({ text: `❌ ${parsed.error}`, thread_ts: threadTs });
            return;
        }

        // 2. Fail fast if custom emoji credentials are not configured
        const credentials: EmojiCredentials = deps?.credentials ?? {
            emojiUserToken: config.slack.emojiUserToken,
            emojiCookie: config.slack.emojiCookie,
            workspaceUrl: config.slack.workspaceUrl,
            adminToken: config.slack.adminToken,
        };

        if (!hasEmojiCredentials(credentials)) {
            await say({ text: `❌ ${EMOJI_NOT_CONFIGURED_ERROR}`, thread_ts: threadTs });
            return;
        }

        // 3. Fetch remote image
        const fetched = await fetchImageBuffer(parsed.url, {
            allowPrivateUrls: deps?.allowPrivateUrls,
            fetchImpl: deps?.fetchImpl,
        });
        if (!fetched.ok) {
            await say({ text: `❌ ${fetched.error}`, thread_ts: threadTs });
            return;
        }

        // 4. Validate image constraints and optimize for Slack
        const prepared = await validateAndPrepareEmojiImage(fetched.buffer);
        if (!prepared.ok) {
            await say({ text: `❌ ${prepared.error}`, thread_ts: threadTs });
            return;
        }

        // 5. Upload custom emoji to Slack workspace
        const uploaded = await uploadCustomEmojiToSlack({
            name: parsed.name,
            imageBuffer: prepared.buffer,
            mimeType: prepared.mimeType,
            ext: prepared.ext,
            sourceUrl: parsed.url,
            sourceBufferLength: fetched.buffer.length,
            sourceFormat: prepared.sourceFormat,
            client,
            emojiUserToken: credentials.emojiUserToken,
            emojiCookie: credentials.emojiCookie,
            workspaceUrl: credentials.workspaceUrl,
            adminToken: credentials.adminToken,
            fetchImpl: deps?.fetchImpl,
        });
        if (!uploaded.ok) {
            await say({ text: `❌ ${uploaded.error}`, thread_ts: threadTs });
            return;
        }

        // 6. React to original request message with the newly added emoji
        const retryDelays = deps?.reactionRetryDelaysMs ?? [500, 1000];
        const waitFn = deps?.sleepFn ?? sleep;
        let lastReactionError: any = null;

        for (let attempt = 0; attempt <= retryDelays.length; attempt++) {
            try {
                await client.reactions.add({
                    channel: message.channel,
                    timestamp: message.ts,
                    name: parsed.name,
                });
                return;
            } catch (error: any) {
                const errCode = getSlackApiErrorCode(error);
                if (errCode === 'already_reacted') {
                    return;
                }
                lastReactionError = error;
                if (errCode === 'invalid_name' && attempt < retryDelays.length) {
                    await waitFn(retryDelays[attempt]);
                    continue;
                }
                break;
            }
        }

        const errMsg =
            getSlackApiErrorCode(lastReactionError) ||
            (lastReactionError instanceof Error
                ? lastReactionError.message
                : String(lastReactionError));
        console.error(
            `[Emoji] Created :${parsed.name}: but failed to add reaction on ${message.channel}/${message.ts}:`,
            lastReactionError
        );
        await say({
            text: `✅ Created custom emoji \`:${parsed.name}:\`, but couldn't add the reaction automatically (${errMsg}).`,
            thread_ts: threadTs,
        });
    } catch (error) {
        console.error('[Emoji] Unexpected error handling !emoji command:', error);
        const messageText = error instanceof Error ? error.message : String(error);
        await say({
            text: `❌ Unexpected error while processing \`!emoji\`: ${messageText}`,
            thread_ts: threadTs,
        });
    }
}

/**
 * Registers the !emoji custom emoji creation command with the Slack app.
 * @param app The Slack Bolt App instance.
 */
export function registerEmojiCommands(app: App): void {
    app.message(/^!emoji(?:\s+(.*))?$/i, async ({ message, context, client, say }) => {
        if (
            !('user' in message) ||
            !message.user ||
            ('bot_id' in message && (message as any).bot_id)
        ) {
            return;
        }

        const rawArgs = context.matches?.[1] ?? '';
        await handleEmojiCommand({
            message: {
                channel: message.channel,
                ts: message.ts,
                thread_ts: 'thread_ts' in message ? (message as any).thread_ts : undefined,
                user: message.user,
            },
            rawArgs,
            client,
            say,
        });
    });
}
