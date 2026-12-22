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
import { AIHandler } from '../features/ai-handler';
import { config } from '../config';
import { providerHealth } from '../features/llm/provider-factory';
import { getThreadHistory, saveThreadHistory } from '../features/thread-db';
import { Content, Part } from '@google/generative-ai';
import { buildUserPrompt, isCommentedMessage, extractUrls, isImageUrl } from '../features/utils';
import { FeatureRequestHandler } from '../features/feature-request';
import { userManager } from '../features/user-manager';
import { extractYouTubeVideos, extractYouTubeVideoId, isYouTubeUrl, YouTubeVideoRef } from '../features/tools/youtube';

const processedEvents = new Set<string>();

/**
 * Returns true if the message contains at least one YouTube link and no
 * substantive accompanying text or non-YouTube URLs.
 */
export function isPureYouTubeMessage(text: string, botUserId?: string): boolean {
    if (!text) return false;
    if (extractYouTubeVideos(text).length === 0) return false;

    let remaining = text;
    if (botUserId) {
        const botMentionRegex = new RegExp(`<@${botUserId.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}>`, 'g');
        remaining = remaining.replace(botMentionRegex, ' ');
    }
    remaining = remaining.replace(/^\s*<@[^>]+>\s*/, ' ');

    // Strip Slack-formatted links only if they are valid YouTube video URLs
    remaining = remaining.replace(/<(https?:\/\/[^>|]+)(?:\|[^>]+)?>/g, (match, url: string) => {
        return isYouTubeUrl(url) ? ' ' : match;
    });

    // Strip plain URLs only if they are valid YouTube video URLs
    remaining = remaining.replace(/https?:\/\/[^\s<>]+/g, (match) => {
        const cleaned = match.replace(/[.,;)!]+$/, '');
        return isYouTubeUrl(cleaned) ? ' ' : match;
    });

    return remaining.replace(/[\s\-:.!]+/g, '') === '';
}

/**
 * Enriches a user prompt with pre-computed YouTube video summary context
 * and instructs the model never to suppress the response.
 */
export function buildYouTubeEnrichedPrompt(userPrompt: string, summaryText: string): string {
    return `${userPrompt}\n\n[YouTube Video Summary Context]\n${summaryText}\n\n[Instruction: A YouTube link was posted. Your response MUST include a concise summary of the linked video(s) and address any question or comment from the user. Do NOT respond with <DO_NOT_RESPOND>.]`;
}

async function runWithWorkingReaction<T>(
    client: any,
    channel: string,
    ts: string,
    fn: () => Promise<T>
): Promise<T> {
    let added = false;
    try {
        await client.reactions.add({
            name: 'hourglass_flowing_sand',
            channel,
            timestamp: ts,
        });
        added = true;
    } catch {
        // Best-effort reaction
    }
    try {
        return await fn();
    } finally {
        if (added) {
            try {
                await client.reactions.remove({
                    name: 'hourglass_flowing_sand',
                    channel,
                    timestamp: ts,
                });
            } catch {
                // Best-effort cleanup
            }
        }
    }
}

async function postYouTubeAutoSummary(
    videos: YouTubeVideoRef[],
    channel: string,
    messageTs: string,
    replyThreadTs: string,
    client: any,
    say: any,
    aiHandler: AIHandler
): Promise<string> {
    const result = await runWithWorkingReaction(
        client,
        channel,
        messageTs,
        () => aiHandler.summarizeYouTubeVideos(videos)
    );
    await say({
        text: result.formattedText,
        thread_ts: replyThreadTs,
    });
    return result.formattedText;
}

async function collectImageParts(text: string | undefined, files: any[] | undefined, aiHandler: AIHandler): Promise<Part[]> {
    const imageParts: Part[] = [];

    if (files && files.length > 0) {
        for (const file of files) {
            if (file.mimetype && file.mimetype.startsWith('image/') && file.url_private) {
                try {
                    const imagePart = await aiHandler.processImage(file.url_private, file.mimetype);
                    imageParts.push(imagePart);
                } catch (error) {
                    console.error('Error processing Slack image attachment:', error);
                }
            }
        }
    }

    if (text) {
        const urls = extractUrls(text);
        for (const url of urls) {
            if (extractYouTubeVideoId(url) !== null) {
                continue;
            }
            try {
                if (await isImageUrl(url)) {
                    const imagePart = await aiHandler.processImageFromUrl(url);
                    imageParts.push(imagePart);
                }
            } catch (error) {
                console.error(`Error processing image URL ${url}:`, error);
            }
        }
    }

    return imageParts;
}

export const registerEventListeners = (app: App, aiHandler: AIHandler) => {
    const featureRequest = new FeatureRequestHandler(app);

    app.event('app_mention', async ({ event, context, client, say }) => {
        if (processedEvents.has(event.ts)) {
            return;
        }
        processedEvents.add(event.ts);

        const health = providerHealth();
        if (!health.ok) {
            await say({ text: `AI features are not available: ${health.reason}` });
            return;
        }
        const prompt = event.text.replace(/<@[^>]+>\s*/, '').trim();
        if (!context.botUserId || !event.user) {
            return;
        }

        if (isCommentedMessage(event.text)) {
            return;
        }

        // Check for feature request trigger
        if (prompt.toLowerCase().startsWith('feature request')) {
            await featureRequest.handleRequest(event, client, say);
            return;
        }

        // Resolve user name
        const userName = await userManager.getUserName(event.user, client);
        const youtubeVideos = config.youtube.autoSummarize ? extractYouTubeVideos(prompt) : [];

        // Mentioned in a thread
        if (event.thread_ts) {
            if (featureRequest.isFeatureRequestThread(event.thread_ts)) {
                await featureRequest.handleMessage({ ...event, text: prompt }, client, say);
                return;
            }

            try {
                const history = await aiHandler.historyBuilder!.buildHistoryFromThread(event.channel, event.thread_ts, event.ts, client, context.botUserId);
                const userPrompt = buildUserPrompt({ channel: event.channel, user: event.user, userName, text: prompt });

                if (youtubeVideos.length > 0 && isPureYouTubeMessage(prompt, context.botUserId)) {
                    const summaryText = await postYouTubeAutoSummary(
                        youtubeVideos,
                        event.channel,
                        event.ts,
                        event.thread_ts,
                        client,
                        say,
                        aiHandler
                    );
                    const finalHistory: Content[] = [
                        ...history,
                        { role: 'user', parts: [{ text: userPrompt }] },
                        { role: 'assistant', parts: [{ text: summaryText }] },
                    ];
                    saveThreadHistory(event.thread_ts, event.channel, finalHistory);
                    return;
                }

                if (youtubeVideos.length > 0) {
                    const ytResult = await runWithWorkingReaction(
                        client,
                        event.channel,
                        event.ts,
                        () => aiHandler.summarizeYouTubeVideos(youtubeVideos)
                    );
                    const enrichedPrompt = buildYouTubeEnrichedPrompt(userPrompt, ytResult.formattedText);
                    const imageParts = await collectImageParts(prompt, (event as any).files, aiHandler);
                    const question: string | Part[] = imageParts.length > 0 ? [{ text: enrichedPrompt }, ...imageParts] : enrichedPrompt;

                    const response = await aiHandler.processAIQuestion(question, history, event.channel, event.thread_ts, event.user);
                    const trimmed = response.text.trim();
                    const finalText = (!trimmed || trimmed.includes('<DO_NOT_RESPOND>'))
                        ? ytResult.formattedText
                        : response.text;
                    await say({ text: finalText, thread_ts: event.thread_ts });

                    const finalHistory: Content[] = [
                        ...history,
                        { role: 'user', parts: [{ text: userPrompt }] },
                        { role: 'assistant', parts: [{ text: finalText }] },
                    ];
                    saveThreadHistory(event.thread_ts, event.channel, finalHistory);
                    return;
                }

                const imageParts = await collectImageParts(prompt, (event as any).files, aiHandler);
                const question: string | Part[] = imageParts.length > 0 ? [{ text: userPrompt }, ...imageParts] : userPrompt;

                const response = await aiHandler.processAIQuestion(question, history, event.channel, event.thread_ts, event.user);
                if (response.text.trim().includes('<DO_NOT_RESPOND>')) {
                    await client.reactions.add({
                        name: 'dnr',
                        channel: event.channel,
                        timestamp: event.ts
                    });
                } else if (response.text.trim()) {
                    const responseText = response.text;
                    await say({ text: responseText, thread_ts: event.thread_ts });
                }

                // Save the updated history
                const finalHistory: Content[] = [
                    ...history,
                    typeof question === 'string' ? { role: 'user', parts: [{ text: question }] } : { role: 'user', parts: question },
                    { role: 'assistant', parts: [{ text: response.text }] },
                ];
                saveThreadHistory(event.thread_ts, event.channel, finalHistory);
            } catch (error) {
                console.error("Error in mention handler (thread):", error);
                await say({ text: `Sorry <@${event.user}>, I encountered an error.`, thread_ts: event.thread_ts });
            }
            return;
        }

        // Mentioned in a channel (not a thread)
        const rpgMode = aiHandler.rpgEnabledChannels.get(event.channel);
        if (rpgMode === 'player') {
            try {
                if (youtubeVideos.length > 0 && isPureYouTubeMessage(prompt, context.botUserId)) {
                    await postYouTubeAutoSummary(
                        youtubeVideos,
                        event.channel,
                        event.ts,
                        event.ts,
                        client,
                        say,
                        aiHandler
                    );
                    return;
                }

                const history = await aiHandler.historyBuilder!.buildHistorySinceLastBotMessage(event.channel, client, context.botUserId);
                const userName = await userManager.getUserName(event.user, client);
                const userPrompt = buildUserPrompt({ channel: event.channel, user: event.user, userName, text: prompt });

                if (youtubeVideos.length > 0) {
                    const ytResult = await runWithWorkingReaction(
                        client,
                        event.channel,
                        event.ts,
                        () => aiHandler.summarizeYouTubeVideos(youtubeVideos)
                    );
                    const enrichedPrompt = buildYouTubeEnrichedPrompt(userPrompt, ytResult.formattedText);
                    const imageParts = await collectImageParts(prompt, (event as any).files, aiHandler);
                    const question: string | Part[] = imageParts.length > 0 ? [{ text: enrichedPrompt }, ...imageParts] : enrichedPrompt;

                    const response = await aiHandler.processAIQuestion(question, history, event.channel, event.thread_ts, event.user);
                    const trimmed = response.text.trim();
                    const finalText = (!trimmed || trimmed.includes('<DO_NOT_RESPOND>'))
                        ? ytResult.formattedText
                        : response.text;
                    await say({ text: finalText });
                    return;
                }

                const imageParts = await collectImageParts(prompt, (event as any).files, aiHandler);
                const question: string | Part[] = imageParts.length > 0 ? [{ text: userPrompt }, ...imageParts] : userPrompt;

                const response = await aiHandler.processAIQuestion(question, history, event.channel, event.thread_ts, event.user);
                if (response.text.trim() && response.text.trim() !== '<DO_NOT_RESPOND>') {
                    const responseText = response.text;
                    await say({ text: responseText });
                }
            } catch (error) {
                console.error("Error in RPG player mode mention handler:", error);
                await say({ text: `Sorry <@${event.user}>, I couldn't process your request in player mode.` });
            }
        } else {
            // Standard mention to start a new thread
            try {
                const userName = await userManager.getUserName(event.user, client);
                const userPrompt = buildUserPrompt({ channel: event.channel, user: event.user, userName, text: prompt });

                if (youtubeVideos.length > 0 && isPureYouTubeMessage(prompt, context.botUserId)) {
                    const summaryText = await postYouTubeAutoSummary(
                        youtubeVideos,
                        event.channel,
                        event.ts,
                        event.ts,
                        client,
                        say,
                        aiHandler
                    );
                    const finalHistory: Content[] = [
                        { role: 'user', parts: [{ text: userPrompt }] },
                        { role: 'assistant', parts: [{ text: summaryText }] },
                    ];
                    saveThreadHistory(event.ts, event.channel, finalHistory);
                    return;
                }

                if (youtubeVideos.length > 0) {
                    const ytResult = await runWithWorkingReaction(
                        client,
                        event.channel,
                        event.ts,
                        () => aiHandler.summarizeYouTubeVideos(youtubeVideos)
                    );
                    const enrichedPrompt = buildYouTubeEnrichedPrompt(userPrompt, ytResult.formattedText);
                    const imageParts = await collectImageParts(prompt, (event as any).files, aiHandler);
                    const question: string | Part[] = imageParts.length > 0 ? [{ text: enrichedPrompt }, ...imageParts] : enrichedPrompt;

                    const response = await aiHandler.processAIQuestion(question, [], event.channel, event.ts, event.user);
                    const trimmed = response.text.trim();
                    const finalText = (!trimmed || trimmed.includes('<DO_NOT_RESPOND>'))
                        ? ytResult.formattedText
                        : response.text;
                    await say({
                        text: `${finalText}`,
                        thread_ts: event.ts,
                    });

                    const finalHistory: Content[] = [
                        { role: 'user', parts: [{ text: userPrompt }] },
                        { role: 'assistant', parts: [{ text: finalText }] },
                    ];
                    saveThreadHistory(event.ts, event.channel, finalHistory);
                    return;
                }

                const imageParts = await collectImageParts(prompt, (event as any).files, aiHandler);
                const question: string | Part[] = imageParts.length > 0 ? [{ text: userPrompt }, ...imageParts] : userPrompt;

                const response = await aiHandler.processAIQuestion(question, [], event.channel, event.ts, event.user);

                const condition = response.text && response.text.trim() && !response.text.trim().includes('<DO_NOT_RESPOND>');
                if (response.text.trim().includes('<DO_NOT_RESPOND>')) {
                    await client.reactions.add({
                        name: 'dnr',
                        channel: event.channel,
                        timestamp: event.ts
                    });
                }

                if (condition) {
                    const responseText = response.text;
                    await say({
                        text: `${responseText}`,
                        thread_ts: event.ts,
                    });

                    // Save the initial history for the new thread
                    const finalHistory: Content[] = [
                        typeof question === 'string' ? { role: 'user', parts: [{ text: question }] } : { role: 'user', parts: question },
                        { role: 'assistant', parts: [{ text: response.text }] },
                    ];
                    saveThreadHistory(event.ts, event.channel, finalHistory);
                }
            } catch (error) {
                console.error('Error in mention handler (channel):', error);
                await say({ text: `Sorry <@${event.user}>, I couldn't process your request.`, thread_ts: event.ts });
            }
        }
    });

    app.message(
        async ({ message, next }) => {
            // This middleware ensures we only process regular messages from users that are not commands.
            if (message.subtype === undefined && 'text' in message && message.text && !message.text.startsWith('!')) {
                await next();
            }
        },
        async ({ message, context, say, client }) => {
            if (processedEvents.has(message.ts)) {
                return;
            }

            // Guard: If it's a mention in a thread we don't know about yet,
            // let the app_mention handler deal with it.
            if (context.botUserId && 'thread_ts' in message && (message as any).thread_ts &&
                'text' in message && message.text?.includes(`<@${context.botUserId}>`) &&
                !getThreadHistory((message as any).thread_ts)) {
                return;
            }

            processedEvents.add(message.ts);

            if ('text' in message && message.text) {
                if (isCommentedMessage(message.text)) {
                    return;
                }
            }

            if (!('user' in message) || !message.user || !context.botUserId) {
                return;
            }

            if (typeof message.user !== 'string' || typeof message.text !== 'string') {
                return;
            }

            if (message.user === context.botUserId) {
                return;
            }

            if ('bot_id' in message && Boolean((message as any).bot_id)) {
                return;
            }

            const youtubeVideos = config.youtube.autoSummarize ? extractYouTubeVideos(message.text) : [];

            const health = providerHealth();
            if (health && !health.ok) {
                const shouldHaveTriggered =
                    ('thread_ts' in message && (message as any).thread_ts && (message.text?.length ?? 0) > 5) ||
                    aiHandler.enabledChannels.has(message.channel) ||
                    aiHandler.rpgEnabledChannels.has(message.channel) ||
                    youtubeVideos.length > 0;

                if (shouldHaveTriggered) {
                    const now = new Date().getTime();
                    const lastWarning = aiHandler.lastWarningTimestamp.get(message.channel);
                    if (!lastWarning || now - lastWarning > 5 * 60 * 1000) {
                        await say({ text: `AI features are not available: ${health.reason}` });
                        aiHandler.lastWarningTimestamp.set(message.channel, now);
                    }
                }
                return;
            }


            if (message.text.includes(`<@${context.botUserId}>`)) {
                // Strip the mention to get the prompt
                const prompt = message.text.replace(/<@[^>]+>\s*/, '').trim();

                // If it's already in a thread, the thread logic below will handle it.
                // If it's NOT in a thread, we handle it as a new mention here.
                if (!('thread_ts' in message) || !(message as any).thread_ts) {
                    if (prompt.toLowerCase().startsWith('feature request')) {
                        await featureRequest.handleRequest(message, client, say);
                        return;
                    }
                    try {
                        const userName = await userManager.getUserName(message.user, client);
                        const userPrompt = buildUserPrompt({ channel: message.channel, user: message.user, userName, text: prompt });

                        if (youtubeVideos.length > 0 && isPureYouTubeMessage(prompt, context.botUserId)) {
                            const summaryText = await postYouTubeAutoSummary(
                                youtubeVideos,
                                message.channel,
                                message.ts,
                                message.ts,
                                client,
                                say,
                                aiHandler
                            );
                            const finalHistory: Content[] = [
                                { role: 'user', parts: [{ text: userPrompt }] },
                                { role: 'assistant', parts: [{ text: summaryText }] },
                            ];
                            saveThreadHistory(message.ts, message.channel, finalHistory);
                            return;
                        }

                        if (youtubeVideos.length > 0) {
                            const ytResult = await runWithWorkingReaction(
                                client,
                                message.channel,
                                message.ts,
                                () => aiHandler.summarizeYouTubeVideos(youtubeVideos)
                            );
                            const enrichedPrompt = buildYouTubeEnrichedPrompt(userPrompt, ytResult.formattedText);
                            const imageParts = await collectImageParts(prompt, (message as any).files, aiHandler);
                            const question: string | Part[] = imageParts.length > 0 ? [{ text: enrichedPrompt }, ...imageParts] : enrichedPrompt;
                            const response = await aiHandler.processAIQuestion(question, [], message.channel, message.ts, message.user);
                            const trimmed = response.text.trim();
                            const finalText = (!trimmed || trimmed.includes('<DO_NOT_RESPOND>'))
                                ? ytResult.formattedText
                                : response.text;
                            await say({
                                text: finalText,
                                thread_ts: message.ts,
                            });

                            const finalHistory: Content[] = [
                                { role: 'user', parts: [{ text: userPrompt }] },
                                { role: 'assistant', parts: [{ text: finalText }] },
                            ];
                            saveThreadHistory(message.ts, message.channel, finalHistory);
                            return;
                        }

                        const imageParts = await collectImageParts(prompt, (message as any).files, aiHandler);
                        const question: string | Part[] = imageParts.length > 0 ? [{ text: userPrompt }, ...imageParts] : userPrompt;
                        const response = await aiHandler.processAIQuestion(question, [], message.channel, message.ts, message.user);

                        if (response.text.trim() && !response.text.trim().includes('<DO_NOT_RESPOND>')) {
                            await say({
                                text: response.text,
                                thread_ts: message.ts,
                            });

                            const finalHistory: Content[] = [
                                typeof question === 'string' ? { role: 'user', parts: [{ text: question }] } : { role: 'user', parts: question },
                                { role: 'assistant', parts: [{ text: response.text }] },
                            ];
                            saveThreadHistory(message.ts, message.channel, finalHistory);
                        }
                    } catch (error) {
                        console.error('Error in fallback mention handler:', error);
                    }
                    return;
                }
            }


            // Check if this is a feature request workflow
            if ('thread_ts' in message && (message as any).thread_ts) {
                const threadTs = (message as any).thread_ts;
                if (featureRequest.isFeatureRequestThread(threadTs)) {
                    await featureRequest.handleMessage(message, client, say);
                    return;
                }
            }

            const isRpgChannel = aiHandler.rpgEnabledChannels.has(message.channel);
            const rpgMode = isRpgChannel ? aiHandler.rpgEnabledChannels.get(message.channel) : null;
            if ('thread_ts' in message && (message as any).thread_ts) {
                const threadTs = (message as any).thread_ts;
                const threadKey = `${message.channel}-${threadTs}`;
                if (aiHandler.disabledThreads.has(threadKey)) {
                    return;
                }

                if (rpgMode === 'gm') {
                    if (youtubeVideos.length > 0) {
                        try {
                            await postYouTubeAutoSummary(
                                youtubeVideos,
                                message.channel,
                                message.ts,
                                threadTs,
                                client,
                                say,
                                aiHandler
                            );
                        } catch (error) {
                            console.error('Error summarizing YouTube link in RPG GM thread:', error);
                        }
                    }
                    return;
                }

                if (!getThreadHistory(threadTs)) {
                    if (youtubeVideos.length > 0) {
                        try {
                            await postYouTubeAutoSummary(
                                youtubeVideos,
                                message.channel,
                                message.ts,
                                threadTs,
                                client,
                                say,
                                aiHandler
                            );
                        } catch (error) {
                            console.error('Error summarizing YouTube link in untracked thread:', error);
                        }
                    }
                    return;
                }

                try {
                    const history = await aiHandler.historyBuilder!.buildHistoryFromThread(
                        message.channel,
                        threadTs,
                        message.ts,
                        client,
                        context.botUserId!
                    );

                    const userName = await userManager.getUserName(message.user, client);
                    const userPrompt = buildUserPrompt({
                        channel: message.channel,
                        user: message.user,
                        userName,
                        text: message.text,
                    });

                    if (youtubeVideos.length > 0 && isPureYouTubeMessage(message.text, context.botUserId)) {
                        const summaryText = await postYouTubeAutoSummary(
                            youtubeVideos,
                            message.channel,
                            message.ts,
                            threadTs,
                            client,
                            say,
                            aiHandler
                        );
                        const finalHistory: Content[] = [
                            ...history,
                            { role: 'user', parts: [{ text: userPrompt }] },
                            { role: 'assistant', parts: [{ text: summaryText }] },
                        ];
                        saveThreadHistory(threadTs, message.channel, finalHistory);
                        return;
                    }

                    // Check if we need to summarize based on hysteresis
                    const historyText = history.map(h => h.parts?.[0]?.text || '').join('\n');
                    const historyChars = historyText.length;
                    const estimatedHistoryTokens = Math.ceil(historyChars / 4);
                    const maxContextTokens = config.openai.maxContextSize;

                    const triggerThreshold = Math.ceil(maxContextTokens * config.summarization.triggerPercent / 100);
                    if (estimatedHistoryTokens > triggerThreshold) {
                        const existingSummary = aiHandler.loadThreadSummary(threadTs);

                        // Check if we need to summarize (first time or if existing summary is no longer sufficient)
                        const needsSummary = !existingSummary ||
                            (existingSummary && estimatedHistoryTokens > triggerThreshold * 1.2); // 20% buffer

                        if (needsSummary) {
                            console.log(`[Summary] History tokens ${estimatedHistoryTokens} exceeds trigger ${triggerThreshold}, ${existingSummary ? 'updating' : 'creating'} summary for thread ${threadTs}`);

                            // Notify user that summarization is starting
                            const notificationText = existingSummary
                                ? "🔄 This conversation has grown significantly, so I'm updating the summary to keep things running smoothly. This may take a moment..."
                                : "🔄 This conversation is getting long, so I'm creating a summary to keep things running smoothly. This may take a moment...";

                            await say({
                                text: notificationText,
                                thread_ts: threadTs
                            });

                            // Create summary of current history
                            const summary = await aiHandler.summarizeConversation(history, threadTs);
                            aiHandler.saveThreadSummary(threadTs, summary, {
                                originalMessageCount: history.length,
                                tokenCount: estimatedHistoryTokens,
                                isUpdate: !!existingSummary
                            });

                            // Notify user that summarization is complete
                            await say({
                                text: "✅ Conversation summary updated! I'm now using the refreshed context to keep our chat efficient.",
                                thread_ts: threadTs
                            });

                            console.log(`[Summary] ${existingSummary ? 'Updated' : 'Created'} summary for thread ${threadTs}`);
                        }
                    }

                    if (youtubeVideos.length > 0) {
                        const ytResult = await runWithWorkingReaction(
                            client,
                            message.channel,
                            message.ts,
                            () => aiHandler.summarizeYouTubeVideos(youtubeVideos)
                        );
                        const enrichedPrompt = buildYouTubeEnrichedPrompt(userPrompt, ytResult.formattedText);
                        const imageParts = await collectImageParts(message.text, (message as any).files, aiHandler);
                        const question: string | Part[] = imageParts.length > 0 ? [{ text: enrichedPrompt }, ...imageParts] : enrichedPrompt;

                        const response = await aiHandler.processAIQuestion(question, history, message.channel, threadTs, message.user);
                        const trimmed = response.text.trim();
                        const finalText = (!trimmed || trimmed.includes('<DO_NOT_RESPOND>'))
                            ? ytResult.formattedText
                            : response.text;
                        await say({ text: finalText, thread_ts: threadTs });

                        const finalHistory: Content[] = [
                            ...history,
                            { role: 'user', parts: [{ text: userPrompt }] },
                            { role: 'assistant', parts: [{ text: finalText }] },
                        ];
                        saveThreadHistory(threadTs, message.channel, finalHistory);
                        return;
                    }

                    const imageParts = await collectImageParts(message.text, (message as any).files, aiHandler);
                    const question: string | Part[] = imageParts.length > 0 ? [{ text: userPrompt }, ...imageParts] : userPrompt;

                    const response = await aiHandler.processAIQuestion(question, history, message.channel, threadTs, message.user);
                    if (response.text.trim().includes('<DO_NOT_RESPOND>')) {
                        console.log(`[DEBUG] <DO_NOT_RESPOND> received: ${response.text}`);
                        await client.reactions.add({
                            name: 'dnr',
                            channel: message.channel,
                            timestamp: message.ts
                        });
                    } else if (response.text.trim()) {
                        const responseText = response.text;
                        await say({ text: responseText, thread_ts: threadTs });
                    }

                    // Save the updated history
                    const finalHistory: Content[] = [
                        ...history,
                        typeof question === 'string' ? { role: 'user', parts: [{ text: question }] } : { role: 'user', parts: question },
                        { role: 'assistant', parts: [{ text: response.text }] },
                    ];
                    if (threadTs) {
                        saveThreadHistory(threadTs, message.channel, finalHistory);
                    }
                } catch (error) {
                    console.error('Error in thread follow-up handler:', error);
                }
                return;
            }

            if (aiHandler.enabledChannels.has(message.channel)) {
                try {
                    if (youtubeVideos.length > 0 && isPureYouTubeMessage(message.text, context.botUserId)) {
                        await postYouTubeAutoSummary(
                            youtubeVideos,
                            message.channel,
                            message.ts,
                            message.ts,
                            client,
                            say,
                            aiHandler
                        );
                        return;
                    }

                    const history = await aiHandler.historyBuilder!.buildHistoryFromChannel(
                        message.channel,
                        message.ts,
                        client,
                        context.botUserId!
                    );
                    const userName = await userManager.getUserName(message.user, client);
                    const userPrompt = buildUserPrompt({
                        channel: message.channel,
                        user: message.user,
                        userName,
                        text: message.text,
                    });

                    if (youtubeVideos.length > 0) {
                        const ytResult = await runWithWorkingReaction(
                            client,
                            message.channel,
                            message.ts,
                            () => aiHandler.summarizeYouTubeVideos(youtubeVideos)
                        );
                        const enrichedPrompt = buildYouTubeEnrichedPrompt(userPrompt, ytResult.formattedText);
                        const imageParts = await collectImageParts(message.text, (message as any).files, aiHandler);
                        const question: string | Part[] = imageParts.length > 0 ? [{ text: enrichedPrompt }, ...imageParts] : enrichedPrompt;

                        const response = await aiHandler.processAIQuestion(question, history, message.channel, message.ts, message.user);
                        const trimmed = response.text.trim();
                        const finalText = (!trimmed || trimmed.includes('<DO_NOT_RESPOND>'))
                            ? ytResult.formattedText
                            : response.text;
                        await say({ text: finalText, thread_ts: message.ts });
                        return;
                    }

                    const imageParts = await collectImageParts(message.text, (message as any).files, aiHandler);
                    const question: string | Part[] = imageParts.length > 0 ? [{ text: userPrompt }, ...imageParts] : userPrompt;

                    const response = await aiHandler.processAIQuestion(question, history, message.channel, message.ts, message.user);
                    if (response.text.trim().includes('<DO_NOT_RESPOND>')) {
                        console.log(`[DEBUG] <DO_NOT_RESPOND> received: ${response.text}`);
                        await client.reactions.add({
                            name: 'dnr',
                            channel: message.channel,
                            timestamp: message.ts
                        });
                    }

                    if (response.text.trim() && response.text.trim() !== '<DO_NOT_RESPOND>') {
                        const responseText = response.text;
                        await say({ text: responseText });
                    }
                } catch (error) {
                    console.error('Error in enabled channel handler:', error);
                }
                return;
            }

            if (rpgMode === 'gm') {
                if (youtubeVideos.length > 0) {
                    try {
                        await postYouTubeAutoSummary(
                            youtubeVideos,
                            message.channel,
                            message.ts,
                            message.ts,
                            client,
                            say,
                            aiHandler
                        );
                    } catch (error) {
                        console.error('Error summarizing YouTube link in RPG GM channel:', error);
                    }
                    return;
                }
                try {
                    const rpgContext = aiHandler.loadRpgContext(message.channel);
                    const history = await aiHandler.historyBuilder!.buildHistoryFromChannel(
                        message.channel,
                        message.ts,
                        client,
                        context.botUserId!
                    );
                    const rpgPrompt = `RPG GM MODE CONTEXT (channel_id: ${message.channel}):\n${JSON.stringify(
                        rpgContext,
                        null,
                        2
                    )}\n\n`;
                    const userName = await userManager.getUserName(message.user, client);
                    const userPrompt = `${rpgPrompt}${buildUserPrompt({
                        channel: message.channel,
                        user: message.user,
                        userName,
                        text: message.text,
                    })}`;

                    const imageParts = await collectImageParts(message.text, (message as any).files, aiHandler);
                    const question: string | Part[] = imageParts.length > 0 ? [{ text: userPrompt }, ...imageParts] : userPrompt;

                    const response = await aiHandler.processAIQuestion(question, history, message.channel, message.ts, message.user);
                    if (response.text.trim().includes('<DO_NOT_RESPOND>')) {
                        // No action needed
                    } else if (response.text.trim()) {
                        const responseText = response.text;
                        await say({ text: responseText });
                    }
                } catch (error) {
                    console.error('Error in RPG GM handler:', error);
                }
                return;
            }

            // Default fallthrough: standard channel message with YouTube link(s)
            if (youtubeVideos.length > 0) {
                try {
                    await postYouTubeAutoSummary(
                        youtubeVideos,
                        message.channel,
                        message.ts,
                        message.ts,
                        client,
                        say,
                        aiHandler
                    );
                } catch (error) {
                    console.error('Error auto-summarizing YouTube link in channel:', error);
                }
            }
        }
    );
}