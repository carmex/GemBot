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

import {App} from '@slack/bolt';
import fetch from 'node-fetch';
import {getThreadHistory} from '../features/thread-db';
import {AIHandler} from '../features/ai-handler';
import {config} from '../config';
import {
    getAllUserUsage,
    getUserUsage,
    trackImageInvocation
} from "../features/usage-db";
import {fetchCryptoNews, fetchEarningsCalendar, fetchStockNews} from "../features/finnhub-api";
import Roll from 'roll';
import {formatQuote, getColoredTileEmoji, buildUserPrompt, sleep, markdownToSlack} from "../features/utils";
import {sendMorningGreeting} from '../features/utils';
import { getStockCandles, getCryptoCandles, generateChart } from '../features/stock-charts';
import { fetchUrbanDefinitions, formatUrbanDefinitions, generateUrbanImagePrompt } from '../features/urban-dictionary';
import { fetchDictionaryEntry, generateDictionaryImagePrompt, formatDictionaryEntry } from '../features/dictionary';
import { fetchWikipediaSummary, formatWikipediaMessage } from '../features/wikipedia';
import { userManager } from '../features/user-manager';
import { upsertSubscription, removeSubscription, updateLastSentDate } from '../features/tidbit-db';
import { generateTidbitsWithBlocks } from '../features/tidbit-generator';
import { getUserLocalDateTime } from '../features/tidbit-worker';
import { getGisMode, setGisMode, handleGisModeCommand } from '../commands/gis';
import { formatImageSourceFooter } from '../features/image-generator';


/**
 * Resolves the target thread timestamp for an !image response.
 * When fallback was triggered, threads under the sender's message unless already in a thread.
 */
export function resolveImageResponseThreadTs(
    message: { ts: string; thread_ts?: string },
    wentToFallback: boolean
): string | undefined {
    return wentToFallback ? (message.thread_ts || message.ts) : message.thread_ts;
}

export const registerCommandListeners = (app: App, aiHandler: AIHandler) => {
    app.message(/^!fetch_url\s+(.+)/i, async ({message, context, say}) => {
        if (!('user' in message) || !message.user) {
            return;
        }

        let url = context.matches[1].trim();

        // Handle Slack's auto-linking format <URL|display_text>
        const linkMatch = url.match(/^<([^>|]+)/);
        if (linkMatch && linkMatch[1]) {
            url = linkMatch[1];
        }

        if (!url.startsWith('http://') && !url.startsWith('https://')) {
            await say({text: 'Please provide a valid URL starting with `http://` or `https://`.'});
            return;
        }

        try {
            await say({text: `Fetching content from \`${url}\`... The result will be logged to the console.`});
            const toolResult = await aiHandler.executeTool('fetch_url_content', {url}, message.channel, undefined, message.user);
            console.log('--- !fetch_url TOOL RESULT ---');
            console.log(JSON.stringify(toolResult, null, 2));
            console.log('------------------------------');

            await say({text: `✅ Content from \`${url}\` fetched successfully and logged to the console.`});
        } catch (error) {
            console.error(`Error in !fetch_url handler for ${url}:`, error);
            await say({text: `Sorry, I couldn't fetch the URL. Error: ${(error as Error).message}`});
        }
    });

    app.message(/^!roll (.+)/i, async ({message, context, client}) => {
        if (!('user' in message) || !message.user) {
            return;
        }
        const diceString = context.matches[1].trim();
        try {
            const {default: Roll} = await import('roll');
            const roll = new Roll();
            const result = roll.roll(diceString);
            const rollResultText = `User <@${message.user}> rolled *${diceString}* and got: *${result.result}*  _(${result.rolled.join(', ')})_`;

            const postResult = await client.chat.postMessage({
                channel: message.channel,
                text: rollResultText,
            });

            const rpgMode = aiHandler.rpgEnabledChannels.get(message.channel);
            if (rpgMode === 'gm' && postResult.ts && context.botUserId) {
                try {
                    const history = await aiHandler.historyBuilder!.buildHistoryFromChannel(
                        message.channel,
                        postResult.ts,
                        client,
                        context.botUserId
                    );
                    const rpgContext = aiHandler.loadRpgContext(message.channel);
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
                        text: rollResultText,
                    })}`;

                    const response = await aiHandler.processAIQuestion(userPrompt, history, message.channel, undefined, message.user);

                    if (response.text.trim() && response.text.trim() !== '<DO_NOT_RESPOND>') {
                        const responseText = response.text;
                        await client.chat.postMessage({channel: message.channel, text: responseText});
                    }
                } catch (error) {
                    console.error('Error in RPG roll-follow-up handler:', error);
                }
            }
        } catch (error) {
            await client.chat.postMessage({
                channel: message.channel,
                text: `Sorry, I couldn't roll "${diceString}". Please use standard dice notation (e.g., \`1d20\`, \`2d6+3\`).`,
            });
        }
    });

    app.message(/^!chart\s*$/i, async ({say}) => {
        await say('Usage: `!chart TICKER [RANGE] [-c COMPARE_TICKER]`\nExample: `!chart AAPL 1y -c MSFT`\nAvailable ranges: 1w, 1m, 3m, 6m, 1y, 5y, my (default is 1y)');
    });
    
    app.message(/^!chart ([A-Z.]+)(?:\s+(1w|1m|3m|6m|1y|5y|my))?(?:\s+-c\s+([A-Z.\s]+))?/i, async ({message, context, say, client}) => {
        if (!('user' in message) || !message.user || !context.matches?.[1]) return;
        if (!config.alphaVantageApiKey) {
            await say({text: 'The charting feature is not configured. An API key for Alpha Vantage is required.'});
            return;
        }
        const ticker = context.matches[1].toUpperCase();
        const range = context.matches[2] || '1y';
        const compareTickersStr = context.matches[3];
        const compareTickers = compareTickersStr ? compareTickersStr.trim().toUpperCase().split(/\s+/) : [];

        try {
            const comparisonText = compareTickers.length > 0 ? ` and *${compareTickers.join(', ')}*` : '';
            const workingMessage = await say({text: `📈 Generating chart for *${ticker}*${comparisonText} over the last *${range}*...`});
            
            const candles = await getStockCandles(ticker, range);
            if (candles.length === 0) {
                await say({text: `No data found for *${ticker}* in the selected range.`});
                if (workingMessage.ts) await client.chat.delete({channel: message.channel, ts: workingMessage.ts});
                return;
            }

            const comparisons: any[] = [];
            for (const compTicker of compareTickers) {
                await sleep(1000); // Proactive delay to avoid Alpha Vantage rate limit
                const compCandles = await getStockCandles(compTicker, range);
                if (compCandles.length > 0) {
                    comparisons.push({ ticker: compTicker, data: compCandles });
                } else {
                    await say({text: `⚠️ No data found for comparison ticker *${compTicker}*. Skipping it.`});
                }
            }

            const chartImage = await generateChart(ticker, candles, comparisons);
            
            const uploadTitle = comparisons.length > 0
                ? `${ticker} vs ${comparisons.map(c => c.ticker).join(', ')} Chart (${range})`
                : `${ticker} Chart (${range})`;
            
            const initialComment = comparisons.length > 0
                ? `Here's the comparison chart for <@${message.user}> for *${ticker}* vs *${comparisons.map(c => c.ticker).join(', ')}* (${range}):`
                : `Here's the chart for <@${message.user}> for *${ticker}* (${range}):`;

            await client.files.uploadV2({
                channel_id: message.channel,
                initial_comment: initialComment,
                file: chartImage,
                filename: `${ticker}_chart.png`,
                title: uploadTitle,
            });
            if (workingMessage.ts) {
                await client.chat.delete({channel: message.channel, ts: workingMessage.ts});
            }
        } catch (error) {
            console.error(`Chart generation error for ${ticker}:`, error);
            await say({text: `Sorry, I couldn't generate the chart. Error: ${(error as Error).message}`});
        }
    });

    app.message(/^!cchart ([A-Z.]+)(?:\s+(1w|1m|3m|6m|1y|5y|my))?/i, async ({message, context, say, client}) => {
        if (!('user' in message) || !message.user || !context.matches?.[1]) return;
        if (!config.alphaVantageApiKey) {
            await say({text: 'The charting feature is not configured. An API key for Alpha Vantage is required.'});
            return;
        }
        const ticker = context.matches[1].toUpperCase();
        const range = context.matches[2] || '1y';
        try {
            const workingMessage = await say({text: `📈 Generating crypto chart for *${ticker}* over the last *${range}*...`});

            const candles = await getCryptoCandles(ticker, range);
            if (candles.length === 0) {
                await say({text: `No data found for *${ticker}* in the selected range.`});
                if (workingMessage.ts) await client.chat.delete({channel: message.channel, ts: workingMessage.ts});
                return;
            }

            const chartImage = await generateChart(ticker, candles);

            const uploadTitle = `${ticker} Crypto Chart (${range})`;
            const initialComment = `Here's the crypto chart for <@${message.user}> for *${ticker}* (${range}):`;

            await client.files.uploadV2({
                channel_id: message.channel,
                initial_comment: initialComment,
                file: chartImage,
                filename: `${ticker}_crypto_chart.png`,
                title: uploadTitle,
            });
            if (workingMessage.ts) {
                await client.chat.delete({channel: message.channel, ts: workingMessage.ts});
            }
        } catch (error) {
            console.error(`Crypto chart generation error for ${ticker}:`, error);
            await say({text: `Sorry, I couldn't generate the crypto chart. Error: ${(error as Error).message}`});
        }
    });

    app.message(/^!usage(?:\s+(\d{4}-\d{2}-\d{2}))?$/, async ({message, context, say}) => {
        if (!('user' in message) || !message.user) {
            return;
        }
        try {
            const date = context.matches?.[1];
            const usage = await getUserUsage(message.user, date);
            if (usage) {
                const cost = (
                    ((usage.totalPromptTokens / 1000000) * 1.25) +
                    ((usage.totalResponseTokens / 1000000) * 10) +
                    (usage.imageInvocations * 0.04)
                ).toFixed(2);
                const responseText = `*Usage Stats for <@${message.user}> (${new Date(usage.lastUpdated).toLocaleString()})*
- LLM Invocations: ${usage.llmInvocations}
- Image Invocations: ${usage.imageInvocations}
- Total Tokens Used: ${usage.totalTokens}
- Prompt Tokens: ${usage.totalPromptTokens}
- Response Tokens: ${usage.totalResponseTokens}
- Estimated Cost: $${cost}
_Costs are estimates only and should not be used for billing purposes._`;
                await say(responseText);
            } else {
                await say(`I don't have any usage data for you for ${date || 'today'}. Try interacting with the bot first!`);
            }
        } catch (error) {
            console.error('Error in !usage handler:', error);
            await say('Sorry, there was an error fetching your usage data.');
        }
    });

    app.message(/^!usage all$/, async ({message, say}) => {
        if (!('user' in message) || !message.user) {
            return;
        }
        try {
            const allUsage = await getAllUserUsage(message.user);
            if (!allUsage.length) {
                await say("I don't have any usage data for you yet. Try interacting with the bot first!");
                return;
            }
            let totalLLM = 0, totalImage = 0, totalPrompt = 0, totalResponse = 0, totalTokens = 0;
            let summary = `*All Usage Stats for <@${message.user}>:*
`;
            for (const usage of allUsage.sort((a, b) => a.date.localeCompare(b.date))) {
                const cost = (
                    ((usage.totalPromptTokens / 1000000) * 1.25) +
                    ((usage.totalResponseTokens / 1000000) * 10) +
                    (usage.imageInvocations * 0.04)
                ).toFixed(2);
                summary += `• *${usage.date}*: LLM: ${usage.llmInvocations}, Image: ${usage.imageInvocations}, Tokens: ${usage.totalTokens}, Prompt: ${usage.totalPromptTokens}, Response: ${usage.totalResponseTokens}, $${cost}\n`;
                totalLLM += usage.llmInvocations;
                totalImage += usage.imageInvocations;
                totalPrompt += usage.totalPromptTokens;
                totalResponse += usage.totalResponseTokens;
                totalTokens += usage.totalTokens;
            }
            const totalCost = (
                ((totalPrompt / 1000000) * 1.25) +
                ((totalResponse / 1000000) * 10) +
                (totalImage * 0.04)
            ).toFixed(2);
            summary += `\n*Total*: LLM: ${totalLLM}, Image: ${totalImage}, Tokens: ${totalTokens}, Prompt: ${totalPrompt}, Response: ${totalResponse}, $${totalCost}`;
            summary += `\n\n_Costs are estimates only and should not be used for billing purposes._`;
            await say(summary);
        } catch (error) {
            console.error('Error in !usage all handler:', error);
            await say('Sorry, there was an error fetching your usage data.');
        }
    });

    app.message(/^!usage total$/, async ({message, say}) => {
        if (!('user' in message) || !message.user) {
            return;
        }
        try {
            const allUsage = await getAllUserUsage(message.user);
            if (!allUsage.length) {
                await say("I don't have any usage data for you yet. Try interacting with the bot first!");
                return;
            }
            let totalLLM = 0, totalImage = 0, totalPrompt = 0, totalResponse = 0, totalTokens = 0;
            for (const usage of allUsage) {
                totalLLM += usage.llmInvocations;
                totalImage += usage.imageInvocations;
                totalPrompt += usage.totalPromptTokens;
                totalResponse += usage.totalResponseTokens;
                totalTokens += usage.totalTokens;
            }
            const totalCost = (
                ((totalPrompt / 1000000) * 1.25) +
                ((totalResponse / 1000000) * 10) +
                (totalImage * 0.04)
            ).toFixed(2);
            const summary = `*Total Usage for <@${message.user}>:*
- LLM Invocations: ${totalLLM}
- Image Invocations: ${totalImage}
- Total Tokens Used: ${totalTokens}
- Prompt Tokens: ${totalPrompt}
- Response Tokens: ${totalResponse}
- Estimated Cost: $${totalCost}
_Costs are estimates only and should not be used for billing purposes._`;
            await say(summary);
        } catch (error) {
            console.error('Error in !usage total handler:', error);
            await say('Sorry, there was an error fetching your usage data.');
        }
    });

    app.message(/^!w\s+(.+)/i, async ({message, context, client}) => {
        if (!('user' in message) || !message.user || !context.matches?.[1]) return;
        const searchTerm = context.matches[1].trim();
        if (!searchTerm) return;
        const threadTs = 'thread_ts' in message ? message.thread_ts : undefined;
        try {
            const result = await fetchWikipediaSummary(searchTerm, {
                userAgent: config.wikipedia.userAgent,
            });
            const text = formatWikipediaMessage(result);
            const hasBlurb = result.status === 'found' && Boolean(result.article.extract);
            await client.chat.postMessage({
                channel: message.channel,
                text,
                thread_ts: threadTs,
                ...(hasBlurb ? { unfurl_links: false, unfurl_media: false } : {}),
            });
        } catch (error) {
            console.error('Error in !w handler:', error);
            await client.chat.postMessage({
                channel: message.channel,
                text: `Sorry, I couldn't generate the Wikipedia link for "${searchTerm}".`,
                thread_ts: threadTs,
            });
            if (threadTs) {
                const threadKey = `${message.channel}-${threadTs}`;
                aiHandler.disabledThreads.add(threadKey);
                aiHandler.saveDisabledThreads();
            }
        }
    });

    app.message(/^!usage\s+<@([A-Z0-9]+)>(?:\s+(\d{4}-\d{2}-\d{2}))?$/, async ({message, context, say}) => {
        if (!('user' in message) || !message.user) {
            return;
        }
        try {
            const targetUserId = context.matches?.[1];
            const date = context.matches?.[2];
            if (!targetUserId) {
                await say('Could not parse the user mention.');
                return;
            }
            const usage = await getUserUsage(targetUserId, date);
            if (usage) {
                const cost = (
                    ((usage.totalPromptTokens / 1000000) * 1.25) +
                    ((usage.totalResponseTokens / 1000000) * 10) +
                    (usage.imageInvocations * 0.04)
                ).toFixed(2);
                const responseText = `*Usage Stats for <@${targetUserId}> (${new Date(usage.lastUpdated).toLocaleString()})*
- LLM Invocations: ${usage.llmInvocations}
- Image Invocations: ${usage.imageInvocations}
- Total Tokens Used: ${usage.totalTokens}
- Prompt Tokens: ${usage.totalPromptTokens}
- Response Tokens: ${usage.totalResponseTokens}
- Estimated Cost: $${cost}
_Costs are estimates only and should not be used for billing purposes._`;
                await say(responseText);
            } else {
                await say(`I don't have any usage data for <@${targetUserId}> for ${date || 'today'}.`);
            }
        } catch (error) {
            console.error('Error in !usage @username handler:', error);
            await say('Sorry, there was an error fetching the usage data.');
        }
    });

    app.message(/^!image\s+(.+)/, async ({message, context, say, client}) => {
        if (!('user' in message) || !message.user || message.subtype) {
            return;
        }

        if (!config.vertex.projectId && !config.gemini.apiKey && !config.localImageGen.enabled) {
            await say({
                text: 'The image generation feature is not configured. A Google Cloud Project ID, Gemini API key, or local fallback backend is required.',
                thread_ts: message.thread_ts,
            });
            return;
        }

        const prompt = context.matches[1];
        let usedFallback = false;
        let workingMessageTs: string | undefined;
        try {
            const workingMessage = await say({
                text: `Got it. Generating an image for "_${prompt}_"...`,
                thread_ts: message.thread_ts,
            });
            workingMessageTs = workingMessage.ts;
            const result = await aiHandler.generateImage(prompt, {
                onFallback: async (reason) => {
                    usedFallback = true;
                    if (workingMessageTs) {
                        try {
                            await client.chat.update({
                                channel: message.channel,
                                ts: workingMessageTs,
                                text: `Standard image backend rejected the request (*${reason}*). Shunting to local fallback model for "_${prompt}_"...`,
                            });
                        } catch {
                            // Ignore status update errors
                        }
                    }
                },
            });
            if (workingMessageTs) {
                const tsToDelete = workingMessageTs;
                workingMessageTs = undefined;
                try {
                    await client.chat.delete({
                        channel: message.channel,
                        ts: tsToDelete,
                    });
                } catch {
                    // Ignore deletion errors
                }
            }
            const wentToFallback =
                usedFallback ||
                result.source === 'local-fallback' ||
                Boolean(result.fallbackError);
            const responseThreadTs = resolveImageResponseThreadTs(message, wentToFallback);
            if (result.imageBase64) {
                await client.files.uploadV2({
                    channel_id: message.channel,
                    initial_comment: `Here's the image for <@${message.user}>, prompted by: "_${prompt}_"\n${formatImageSourceFooter(result)}`,
                    file: Buffer.from(result.imageBase64, 'base64'),
                    filename: 'image.png',
                    thread_ts: responseThreadTs,
                });
                if (result.source !== 'local-fallback') {
                    trackImageInvocation(message.user);
                }
            } else if (result.filteredReason) {
                const text = result.fallbackError
                    ? `Sorry, I can't generate that image. Standard backend blocked it: *${result.filteredReason}*\n_(Local fallback also failed: ${result.fallbackError})_`
                    : `Sorry, I can't generate that image. It was blocked for the following reason: *${result.filteredReason}*`;
                await say({
                    text,
                    thread_ts: responseThreadTs,
                });
            } else {
                await say({
                    text: `Sorry, I couldn't generate an image for an unknown reason.`,
                    thread_ts: responseThreadTs,
                });
            }
        } catch (error) {
            console.error('Error generating image:', error);
            if (workingMessageTs) {
                const tsToDelete = workingMessageTs;
                workingMessageTs = undefined;
                try {
                    await client.chat.delete({
                        channel: message.channel,
                        ts: tsToDelete,
                    });
                } catch {
                    // Ignore deletion errors
                }
            }
            const errorMessage = (error as any)?.apiError?.message || (error as Error).message;
            await say({
                text: `An error occurred while generating the image: ${errorMessage}`,
                thread_ts: resolveImageResponseThreadTs(message, usedFallback),
            });
        }
    });

    app.message(/^!news(?:\s+(general|crypto))?/i, async ({message, context, say}) => {
        if (!('user' in message) || !message.user) {
            return;
        }
        if (!config.finnhubApiKey) {
            await say({text: 'The news feature is not configured. An API key for Finnhub is required.'});
            return;
        }
        const category = context.matches?.[1] || 'general';
        try {
            const articles = category === 'crypto' ? await fetchCryptoNews() : await fetchStockNews();
            if (!articles || articles.length === 0) {
                await say({
                    text: `I couldn't find any recent ${category} news.`, thread_ts: message.ts
                });
                return;
            }
            const formattedArticles = articles
                .slice(0, 5)
                .map(
                    (article: {headline: string; source: string; url: string;}) => `• *${article.headline}* - _${article.source}_\n   <${article.url}|Read More>`
                )
                .join('\n\n');
            await say({
                text: `Here are the latest ${category} headlines:\n\n${formattedArticles}`,
                thread_ts: message.ts,
            });
        } catch (error) {
            console.error('News error:', error);
            await say({
                text: `Sorry, I couldn't fetch the news. Error: ${(error as Error).message}`,
                thread_ts: message.ts,
            });
        }
    });

    app.message(/^!earnings ([A-Z.]+)$/i, async ({message, context, say}) => {
        if (!('user' in message) || !message.user || !context.matches?.[1]) return;
        if (!config.finnhubApiKey) {
            await say({text: 'The earnings feature is not configured. An API key for Finnhub is required.'});
            return;
        }
        const ticker = context.matches[1].toUpperCase();
        try {
            const earnings = await fetchEarningsCalendar(ticker);
            if (!earnings || earnings.length === 0) {
                await say({text: `No upcoming earnings found for *${ticker}*.`});
                return;
            }
            const upcomingEarnings = earnings
                .filter((earning: any) => new Date(earning.date) >= new Date())
                .slice(0, 5);
            if (upcomingEarnings.length === 0) {
                await say({text: `No upcoming earnings found for *${ticker}*.`});
                return;
            }
            let response = `*${ticker}* upcoming earnings:\n`;
            upcomingEarnings.forEach((earning: any) => {
                const date = new Date(earning.date).toLocaleDateString();
                const time = earning.hour || 'TBD';
                const estimate = earning.estimate ? ` (Est: $${earning.estimate})` : '';
                response += `• ${date} at ${time}${estimate}\n`;
            });
            await say({text: response});
        } catch (error) {
            console.error('Finnhub API error (!earnings):', error);
            await say({text: `Sorry, I couldn't fetch earnings for *${ticker}*. Error: ${(error as Error).message}`});
        }
    });

    app.message(/^!test-morning-greeting$/i, async ({message, say}) => {
        if (!('user' in message) || !message.user) {
            return;
        }

        try {
            if (config.slack.morningGreetingChannelId) {
                await sendMorningGreeting(app, config.slack.morningGreetingChannelId);
                await say({text: '✅ Morning greeting test completed!', thread_ts: message.ts});
            } else {
                await say({
                    text: 'Morning greeting channel ID is not set. Please configure `SLACK_MORNING_GREETING_CHANNEL_ID` in your `.env` file.',
                    thread_ts: message.ts
                });
            }
        } catch (error) {
            console.error('Error in test morning greeting:', error);
            await say({
                text: `❌ Error testing morning greeting: ${(error as Error).message}`,
                thread_ts: message.ts
            });
        }
    });

    app.message(/^!gembot on$/i, async ({message, say}) => {
        if (!('user' in message) || !message.user || !('thread_ts' in message) || !message.thread_ts) {
            await say({text: 'This command only works in threads.'});
            return;
        }
        const threadKey = `${message.channel}-${message.thread_ts}`;
        aiHandler.disabledThreads.delete(threadKey);
        aiHandler.saveDisabledThreads();
        await say({text: '🤖 Gembot is now enabled in this thread!', thread_ts: message.thread_ts});
    });

    app.message(/^!gembot off$/i, async ({message, say}) => {
        if (!('user' in message) || !message.user || !('thread_ts' in message) || !message.thread_ts) {
            await say({text: 'This command only works in threads.'});
            return;
        }
        const threadKey = `${message.channel}-${message.thread_ts}`;
        aiHandler.disabledThreads.add(threadKey);
        aiHandler.saveDisabledThreads();
        await say({
            text: '🤐 Gembot is now disabled in this thread. Use `!gembot on` to re-enable, or `@mention` me for responses.',
            thread_ts: message.thread_ts
        });
    });

    app.message(/^!gembot channel on$/i, async ({message, say}) => {
        if (!('user' in message) || !message.user) {
            return;
        }
        aiHandler.enabledChannels.add(message.channel);
        aiHandler.saveEnabledChannels();
        await say({text: '🤖 Gembot will now respond to all messages in this channel. Use `!gembot channel off` to disable.'});
    });

    app.message(/^!gembot channel off$/i, async ({message, say}) => {
        if (!('user' in message) || !message.user) {
            return;
        }
        aiHandler.enabledChannels.delete(message.channel);
        aiHandler.saveEnabledChannels();
        await say({text: '🤖 Gembot will no longer respond to all messages in this channel.'});
    });

    app.message(/^!gembot rpg (gm|player)$/i, async ({message, context, say}) => {
        if (!('user' in message) || !message.user) {
            return;
        }
        const mode = context.matches[1];
        aiHandler.rpgEnabledChannels.set(message.channel, mode);
        aiHandler.saveRpgEnabledChannels();
        await say({text: `🧙 RPG mode is now **${mode.toUpperCase()}** in this channel.`});
    });

    app.message(/^!gembot rpg off$/i, async ({message, say}) => {
        if (!('user' in message) || !message.user) {
            return;
        }
        aiHandler.rpgEnabledChannels.delete(message.channel);
        aiHandler.saveRpgEnabledChannels();
        await say({text: '👍 RPG mode has been turned **OFF** in this channel.'});
    });

    app.message(/^!gembot rpg status$/i, async ({message, say}) => {
        if (!('user' in message) || !message.user) {
            return;
        }
        const mode = aiHandler.rpgEnabledChannels.get(message.channel);
        if (mode) {
            await say({text: `RPG mode is currently **${mode.toUpperCase()}** in this channel.`});
        } else {
            await say({text: 'RPG mode is currently **OFF** in this channel.'});
        }
    });

    app.message(/^!rpgstats/i, async ({message, say}) => {
        if (!('user' in message) || !message.user || !message.text) {
            return;
        }

        const argument = message.text.replace(/^!rpgstats/i, '').trim();
        const requestedPlayerName = argument ? argument : undefined;

        if (requestedPlayerName && requestedPlayerName.toLowerCase() === 'help') {
            const helpText = '*`!rpgstats` Usage Guide*\n\n' +
                'Displays the character sheet for a player in the current RPG.\n\n' +
                '*Commands:*\n' +
                '- `!rpgstats`: Shows your own character sheet.\n' +
                '- `!rpgstats [character_name]`: Shows the character sheet for a specific player by their in-game name (e.g., `!rpgstats Aragorn`).';
            await say({text: helpText, thread_ts: message.ts});
            return;
        }

        const channelId = message.channel;

        if (!aiHandler.rpgEnabledChannels.has(channelId)) {
            await say({
                text: 'RPG mode is not active in this channel. Use `!gembot rpg gm` or `!gembot rpg player` to start.',
                thread_ts: message.ts
            });
            return;
        }

        const rpgContext = aiHandler.loadRpgContext(channelId);
        if (!rpgContext || !rpgContext.characters || rpgContext.characters.length === 0) {
            await say({text: 'I couldn\'t find any character data for this RPG.', thread_ts: message.ts});
            return;
        }

        let character;

        if (requestedPlayerName) {
            const lowerCaseName = requestedPlayerName.toLowerCase();
            character = rpgContext.characters.find((c: any) => c.name.trim().toLowerCase() === lowerCaseName);
        } else {
            const userId = message.user;
            character = rpgContext.characters.find((c: any) => c.slack_user_id === userId);
        }

        if (character) {
            const formatStats = (stats: any) => {
                if (!stats) return '  • N/A';
                return Object.entries(stats).map(([key, value]) => `  • ${key.charAt(0).toUpperCase() + key.slice(1)}: ${value}`).join('\n');
            };

            const formatInventory = (inventory: any) => {
                if (!inventory || inventory.length === 0) return '  • Empty';
                return inventory.map((item: string) => `  • ${item}`).join('\n');
            }

            const formatEquipment = (equip: any) => {
                if (!equip) return '  • N/A';
                return `  • Armor: ${equip.armor || 'None'}\n  • Weapon: ${equip.weapon || 'None'}`;
            }

            const characterSheet = `*Character Sheet: ${character.name}* (<@${character.slack_user_id}>)
*Race:* ${character.race || 'Unknown'} | *Class:* ${character.class || 'Unknown'}
*HP:* ${character.hp?.current ?? 'N/A'} / ${character.hp?.max ?? 'N/A'}

*Biography:*
> ${character.biography || 'No biography set.'}

*Appearance:*
> ${character.appearance || 'No appearance set.'}

*Stats:*
${formatStats(character.stats)}

*Armor & Weapons:*
${formatEquipment(character.armor_and_weapons)}

*Inventory:*
${formatInventory(character.inventory)}
    `.trim();

            await say({text: characterSheet, thread_ts: message.ts});
        } else {
            if (requestedPlayerName) {
                await say({text: `I couldn't find a character named "${requestedPlayerName}" in this game.`, thread_ts: message.ts});
            } else {
                await say({text: 'I couldn\'t find a character sheet for you in this game.', thread_ts: message.ts});
            }
        }
    });

    app.message(/^!gembot rpg$/i, async ({message, say}) => {
        if (!('user' in message) || !message.user) {
            return;
        }
        await say({
            text: 'Usage: `!gembot rpg <command>`\nAvailable commands: `gm`, `player`, `off`, `status`',
        });
    });

    app.message(/^!gembot gis(?:\s+(upload|url|on|off|status))?$/i, async ({message, context, say}) => {
        if (!('user' in message) || !message.user) {
            return;
        }
        const action = context.matches[1]?.trim();
        const threadTs = 'thread_ts' in message ? message.thread_ts : undefined;
        await handleGisModeCommand(action, say, threadTs);
    });

    app.message(/^!(ud|urban)\s+(.+)/i, async ({message, context, client}) => {
        if (!('user' in message) || !message.user) {
            return;
        }
        const searchTerm = context.matches[2].trim();
        const threadTs = 'thread_ts' in message ? message.thread_ts : undefined;

        try {
            const definitions = await fetchUrbanDefinitions(searchTerm);

            if (definitions.length === 0) {
                await client.chat.postMessage({
                    channel: message.channel,
                    text: `No definitions found for *${searchTerm}* on Urban Dictionary.`,
                    thread_ts: threadTs,
                });
                return;
            }

            const responseText = formatUrbanDefinitions(searchTerm, definitions);

            await client.chat.postMessage({
                channel: message.channel,
                text: responseText,
                thread_ts: threadTs,
            });
        } catch (error) {
            console.error('Error in !ud handler:', error);
            await client.chat.postMessage({
                channel: message.channel,
                text: `Sorry, I couldn't fetch the Urban Dictionary definition for "${searchTerm}".`,
                thread_ts: threadTs,
            });
        }
    });

    app.message(/^!up\s+(.+)/i, async ({message, context, client}) => {
        if (!('user' in message) || !message.user) {
            return;
        }
        const searchTerm = context.matches[1].trim();
        const threadTs = 'thread_ts' in message ? message.thread_ts : undefined;

        try {
            const definitions = await fetchUrbanDefinitions(searchTerm);

            if (definitions.length === 0) {
                await client.chat.postMessage({
                    channel: message.channel,
                    text: `No definitions found for *${searchTerm}* on Urban Dictionary.`,
                    thread_ts: threadTs,
                });
                return;
            }

            const responseText = formatUrbanDefinitions(searchTerm, definitions);

            await client.chat.postMessage({
                channel: message.channel,
                text: responseText,
                thread_ts: threadTs,
            });

            if (!config.vertex.projectId && !config.gemini.apiKey && !config.localImageGen.enabled) {
                await client.chat.postMessage({
                    channel: message.channel,
                    text: 'The image generation feature is not configured. A Google Cloud Project ID, Gemini API key, or local fallback backend is required.',
                    thread_ts: threadTs,
                });
                return;
            }

            const displayWord = definitions[0]?.word || searchTerm;

            const workingMessage = await client.chat.postMessage({
                channel: message.channel,
                text: `Generating an image for *${displayWord}*...`,
                thread_ts: threadTs,
            });

            try {
                const imagePrompt = await generateUrbanImagePrompt(searchTerm, definitions);
                const result = await aiHandler.generateImage(imagePrompt, {
                    onFallback: async (reason) => {
                        if (workingMessage.ts) {
                            try {
                                await client.chat.update({
                                    channel: message.channel,
                                    ts: workingMessage.ts,
                                    text: `Standard image backend rejected the request (*${reason}*). Shunting to local fallback model for *${displayWord}*...`,
                                });
                            } catch {
                                // Ignore status update errors
                            }
                        }
                    },
                });
                if (workingMessage.ts) {
                    await client.chat.delete({
                        channel: message.channel,
                        ts: workingMessage.ts,
                    });
                }
                if (result.imageBase64) {
                    await client.files.uploadV2({
                        channel_id: message.channel,
                        initial_comment: `Here is an image related to *${displayWord}*:\n${formatImageSourceFooter(result)}`,
                        file: Buffer.from(result.imageBase64, 'base64'),
                        filename: `${displayWord}.png`,
                        thread_ts: threadTs,
                    });
                    if (result.source !== 'local-fallback') {
                        trackImageInvocation(message.user);
                    }
                } else if (result.filteredReason) {
                    const text = result.fallbackError
                        ? `Sorry, I can't generate that image. Standard backend blocked it: *${result.filteredReason}*\n_(Local fallback also failed: ${result.fallbackError})_`
                        : `Sorry, I can't generate that image. It was blocked for the following reason: *${result.filteredReason}*`;
                    await client.chat.postMessage({
                        channel: message.channel,
                        text,
                        thread_ts: threadTs,
                    });
                } else {
                    await client.chat.postMessage({
                        channel: message.channel,
                        text: `Sorry, I couldn't generate an image for an unknown reason.`,
                        thread_ts: threadTs,
                    });
                }
            } catch (imageError) {
                console.error(`Error generating image for !up command "${displayWord}":`, imageError);
                if (workingMessage.ts) {
                    try {
                        await client.chat.delete({
                            channel: message.channel,
                            ts: workingMessage.ts,
                        });
                    } catch {}
                }
                const errorMessage = (imageError as any)?.apiError?.message || (imageError as Error).message;
                await client.chat.postMessage({
                    channel: message.channel,
                    text: `An error occurred while generating the image: ${errorMessage}`,
                    thread_ts: threadTs,
                });
            }
        } catch (error) {
            console.error(`Error in !up handler for "${searchTerm}":`, error);
            await client.chat.postMessage({
                channel: message.channel,
                text: `Sorry, I couldn't fetch the Urban Dictionary definition for "${searchTerm}".`,
                thread_ts: threadTs,
            });
        }
    });

    app.message(/^!(dict|dictionary)\s+(.+)/i, async ({message, context, client}) => {
        if (!('user' in message) || !message.user) {
            return;
        }
        const searchTerm = context.matches[2].trim();
        const threadTs = 'thread_ts' in message ? message.thread_ts : undefined;

        try {
            const entry = await fetchDictionaryEntry(searchTerm);

            if (!entry) {
                await client.chat.postMessage({
                    channel: message.channel,
                    text: `No definition found for *${searchTerm}*.`,
                    thread_ts: threadTs,
                });
                return;
            }

            const responseText = formatDictionaryEntry(entry);

            await client.chat.postMessage({
                channel: message.channel,
                text: responseText,
                thread_ts: threadTs,
            });
        } catch (error) {
            console.error(`Error in !dict handler for "${searchTerm}":`, error);
            await client.chat.postMessage({
                channel: message.channel,
                text: `Sorry, I couldn't fetch the definition for "${searchTerm}".`,
                thread_ts: threadTs,
            });
        }
    });

    app.message(/^!dp\s+(.+)/i, async ({message, context, client}) => {
        if (!('user' in message) || !message.user) {
            return;
        }
        const searchTerm = context.matches[1].trim();
        const threadTs = 'thread_ts' in message ? message.thread_ts : undefined;

        try {
            const entry = await fetchDictionaryEntry(searchTerm);

            if (!entry) {
                await client.chat.postMessage({
                    channel: message.channel,
                    text: `No definition found for *${searchTerm}*.`,
                    thread_ts: threadTs,
                });
                return;
            }

            const responseText = formatDictionaryEntry(entry);

            await client.chat.postMessage({
                channel: message.channel,
                text: responseText,
                thread_ts: threadTs,
            });

            if (!config.vertex.projectId && !config.gemini.apiKey && !config.localImageGen.enabled) {
                await client.chat.postMessage({
                    channel: message.channel,
                    text: 'The image generation feature is not configured. A Google Cloud Project ID, Gemini API key, or local fallback backend is required.',
                    thread_ts: threadTs,
                });
                return;
            }

            const workingMessage = await client.chat.postMessage({
                channel: message.channel,
                text: `Generating an image for *${entry.word}*...`,
                thread_ts: threadTs,
            });

            try {
                const imagePrompt = await generateDictionaryImagePrompt(entry);
                const result = await aiHandler.generateImage(imagePrompt, {
                    onFallback: async (reason) => {
                        if (workingMessage.ts) {
                            try {
                                await client.chat.update({
                                    channel: message.channel,
                                    ts: workingMessage.ts,
                                    text: `Standard image backend rejected the request (*${reason}*). Shunting to local fallback model for *${entry.word}*...`,
                                });
                            } catch {
                                // Ignore status update errors
                            }
                        }
                    },
                });
                if (workingMessage.ts) {
                    await client.chat.delete({
                        channel: message.channel,
                        ts: workingMessage.ts,
                    });
                }
                if (result.imageBase64) {
                    await client.files.uploadV2({
                        channel_id: message.channel,
                        initial_comment: `Here is an image related to *${entry.word}*:\n${formatImageSourceFooter(result)}`,
                        file: Buffer.from(result.imageBase64, 'base64'),
                        filename: `${entry.word}.png`,
                        thread_ts: threadTs,
                    });
                    if (result.source !== 'local-fallback') {
                        trackImageInvocation(message.user);
                    }
                } else if (result.filteredReason) {
                    const text = result.fallbackError
                        ? `Sorry, I can't generate that image. Standard backend blocked it: *${result.filteredReason}*\n_(Local fallback also failed: ${result.fallbackError})_`
                        : `Sorry, I can't generate that image. It was blocked for the following reason: *${result.filteredReason}*`;
                    await client.chat.postMessage({
                        channel: message.channel,
                        text,
                        thread_ts: threadTs,
                    });
                } else {
                    await client.chat.postMessage({
                        channel: message.channel,
                        text: `Sorry, I couldn't generate an image for an unknown reason.`,
                        thread_ts: threadTs,
                    });
                }
            } catch (imageError) {
                console.error(`Error generating image for !dp command "${entry.word}":`, imageError);
                if (workingMessage.ts) {
                    try {
                        await client.chat.delete({
                            channel: message.channel,
                            ts: workingMessage.ts,
                        });
                    } catch {}
                }
                const errorMessage = (imageError as any)?.apiError?.message || (imageError as Error).message;
                await client.chat.postMessage({
                    channel: message.channel,
                    text: `An error occurred while generating the image: ${errorMessage}`,
                    thread_ts: threadTs,
                });
            }
        } catch (error) {
            console.error(`Error in !dp handler for "${searchTerm}":`, error);
            await client.chat.postMessage({
                channel: message.channel,
                text: `Sorry, I couldn't fetch the definition for "${searchTerm}".`,
                thread_ts: threadTs,
            });
        }
    });

    app.message(/^!tidbit\s+subscribe(?:\s+(.+))?/i, async ({message, context, say, client}) => {
        if (!('user' in message) || !message.user) {
            return;
        }

        const rawN = context.matches?.[1]?.trim();
        const n = rawN ? Number(rawN) : NaN;

        if (!rawN || isNaN(n) || !Number.isInteger(n) || n < 1 || n > 5) {
            await say({
                text: '⚠️ Invalid number of tidbits. n must be an integer between 1 and 5, inclusive (e.g., !tidbit subscribe 3).',
                thread_ts: message.ts,
            });
            return;
        }

        let timezone = 'UTC';
        try {
            const userInfo = await client.users.info({ user: message.user });
            if (userInfo.user?.tz) {
                timezone = userInfo.user.tz;
            }
        } catch (error) {
            console.error(`Error fetching timezone for user ${message.user}:`, error);
        }

        try {
            upsertSubscription(message.user, message.channel, n, timezone);
            await say({
                text: `✅ You have subscribed to *Gembo's tidbits of the day*! You will receive ${n} tidbit(s) daily at 8:00 AM (${timezone}).`,
                thread_ts: message.ts,
            });

            try {
                const { text: tidbitText, blocks } = await generateTidbitsWithBlocks(n, message.user);
                if (blocks && blocks.length > 0) {
                    try {
                        await client.chat.postMessage({
                            channel: message.user,
                            text: tidbitText,
                            blocks,
                        });
                    } catch (blockError) {
                        console.warn(`Failed to send immediate tidbits with blocks to user ${message.user}, retrying with text only:`, blockError);
                        await client.chat.postMessage({
                            channel: message.user,
                            text: tidbitText,
                        });
                    }
                } else {
                    await client.chat.postMessage({
                        channel: message.user,
                        text: tidbitText,
                    });
                }
                const { localDateString } = getUserLocalDateTime(timezone);
                updateLastSentDate(message.user, localDateString);
            } catch (deliveryError) {
                console.error(`Error sending immediate tidbits to user ${message.user}:`, deliveryError);
            }
        } catch (error) {
            console.error('Error subscribing user to tidbits:', error);
            await say({
                text: 'Sorry, there was an error updating your subscription.',
                thread_ts: message.ts,
            });
        }
    });

    app.message(/^!tidbit\s+unsubscribe/i, async ({message, say}) => {
        if (!('user' in message) || !message.user) {
            return;
        }

        try {
            const removed = removeSubscription(message.user);
            if (removed) {
                await say({
                    text: `✅ You have been unsubscribed from *Gembo's tidbits of the day*.`,
                    thread_ts: message.ts,
                });
            } else {
                await say({
                    text: `You are not currently subscribed to *Gembo's tidbits of the day*.`,
                    thread_ts: message.ts,
                });
            }
        } catch (error) {
            console.error('Error unsubscribing user from tidbits:', error);
            await say({
                text: 'Sorry, there was an error removing your subscription.',
                thread_ts: message.ts,
            });
        }
    });

    app.message(/^!tidbit(?:\s+(.+))?$/i, async ({message, context, say}) => {
        if (!('user' in message) || !message.user) {
            return;
        }
        const sub = context.matches?.[1]?.trim();
        if (sub && (/^subscribe/i.test(sub) || /^unsubscribe/i.test(sub))) {
            return; // Handled by specific command listeners above
        }
        await say({
            text: 'Usage: `!tidbit subscribe <n>` (where 1 <= n <= 5) or `!tidbit unsubscribe`',
            thread_ts: message.ts,
        });
    });

    app.message(/^!(?:gembot\s+)?help$/i, async ({message, say}) => {
        const helpText = `
*Available Commands*

*AI & Fun*
• \`@<BotName> <prompt>\`: Mention the bot in a channel to start a new threaded conversation, or in an existing thread to have it join with context.
• \`@<BotName> feature request\`: Start an interactive automated feature request workflow to plan, code, test, and submit a PR.
• Posting any YouTube link: Automatically summarizes the linked video in a thread reply.
• \`!image <prompt>\`: Generates an image based on your text prompt using Imagen 4.
• \`!meme list\`: Lists popular meme templates.
• \`!meme search <term>\`: Search for meme templates.
• \`!meme <template> <text1> [| text2 ...]\`: Generates a meme. Multi-panel memes are supported using \`|\`.
• \`gis [flags][#] <term>\`: Search Google Images (flags: \`g\`, \`t\`, \`i\`, \`a\` (gif), \`m\`, \`l\`; e.g., \`gis dogs\`, \`gisa 2 cats\`).
• \`!gis mode <upload|url>\`: Switch GIS mode between uploading image files (only if rated 0 for safety) or posting URLs.
• \`!w <search term>\`: Look up a Wikipedia entry and its introductory blurb for the given term.
• \`!ud <term>\` or \`!urban <term>\`: Get definitions from Urban Dictionary.
• \`!up <term>\`: Get definitions from Urban Dictionary, and generate a related image.
• \`!dict <word>\` or \`!dictionary <word>\`: Look up definition, pronunciation, etymology, and demonym for a word.
• \`!dp <word>\`: Look up definition, pronunciation, etymology, and demonym for a word, and generate a related image.
• \`!pollen <zip_code>\`: Fetches 30-day pollen history and generates a chart.
• \`!emoji <name> <url>\`: Fetches an image from the URL and adds it as a custom workspace emoji.
• \`!tidbit subscribe <n>\`: Subscribes you to receive \`n\` tidbits daily at 8:00 AM in your local time zone (1 <= n <= 5).
• \`!tidbit unsubscribe\`: Unsubscribes you from daily tidbits.
• \`!gembot on\`: Enable Gembot in the current thread.
• \`!gembot off\`: Disable Gembot in the current thread.
• \`!gembot channel on\`: Enable Gembot for all messages in this channel.
• \`!gembot channel off\`: Disable Gembot for all messages in this channel.

*RPG Mode*
• \`!gembot rpg <gm|player|off|status>\`: Manage RPG mode for this channel.
  • \`gm\`: The bot acts as the Game Master, responding to every message.
  • \`player\`: The bot acts as a player, only responding when @-mentioned.
  • \`off\`: Disables RPG mode in the channel.
  • \`status\`: Checks the current RPG mode status for the channel.
• \`!roll <dice>\`: Rolls dice using standard dice notation (e.g., \`1d20\`, \`2d6+3\`).
• \`!rpgstats [character_name]\`: Displays the character sheet for yourself or a specific character in the current game.

*Stocks & Crypto*
• \`!q <TICKER...>\`: Get a real-time stock quote.
• \`!cq <TICKER...>\`: Get a real-time crypto quote (e.g., \`!cq BTC ETH\`).
• \`!chart <TICKER> [range] [-c COMPARE_TICKER]\`: Generates a stock chart. Ranges: \`1w\`, \`1m\`, \`3m\`, \`6m\`, \`1y\`, \`5y\`, \`my\`. Use \`-c\` to compare two tickers.
• \`!cchart <TICKER> [range]\`: Generates a crypto chart.
• \`!stats <TICKER...>\`: Get key statistics for a stock (Market Cap, 52-week high/low).
• \`!cstats <TICKER...>\`: Get key statistics for a crypto (Current Price, 52-week high/low).
• \`!earnings <TICKER>\`: Get upcoming earnings dates.
• \`!news [general|crypto]\`: Fetches the latest general stock or cryptocurrency news headlines.

*Watchlist*
• \`!watchlist\`: View your current stock watchlist with P/L.
• \`!watch <TICKER> [date] [price] [shares]\`: Add a stock to your watchlist.
• \`!unwatch <TICKER>\`: Remove a stock from your watchlist.

*Usage Tracking*
The bot tracks usage of the LLM and image generation features. You can check your usage with the following commands. The costs shown are estimates only and should not be used for billing purposes.
• \`!usage\`: Show your usage statistics for today.
• \`!usage YYYY-MM-DD\`: Show your usage statistics for a specific date.
• \`!usage all\`: Show a detailed, day-by-day breakdown of your entire usage history.
• \`!usage total\`: Show a lifetime summary of your usage statistics.
• \`!usage @user\`: Show another user's usage statistics for today.
• \`!usage @user YYYY-MM-DD\`: Show another user's usage statistics for a specific date.
`;
        await say({text: helpText, thread_ts: message.ts});
    });

    const gembotUsage =
        'Usage: `!gembot <command>`\n' +
        'Available commands:\n' +
        '• `on`: Enable Gembot in the current thread.\n' +
        '• `off`: Disable Gembot in the current thread.\n' +
        '• `channel on`: Enable Gembot for all messages in this channel.\n' +
        '• `channel off`: Disable Gembot for all messages in this channel.\n' +
        '• `rpg <gm|player|off|status>`: Manage RPG mode for this channel.\n' +
        '• `gis <upload|url|status>`: Switch GIS image delivery mode (upload file vs post URL).\n' +
        '• `help`: Show the help message with all commands.';

    app.message(/^!gembot$/i, async ({say}) => {
        await say(gembotUsage);
    });

    app.message(/^!gembot (.+)/i, async ({context, say}) => {
        const subcommand = context.matches[1].trim();

        const knownPatterns = [
            /^on$/i,
            /^off$/i,
            /^channel on$/i,
            /^channel off$/i,
            /^rpg (gm|player)$/i,
            /^rpg off$/i,
            /^rpg status$/i,
            /^rpg$/i,
            /^gis/i,
            /^help$/i,
        ];

        if (knownPatterns.some(pattern => pattern.test(subcommand))) {
            return; // It's a known command handled elsewhere, so we do nothing.
        }

        console.log(`Unknown gembot command: ${context.matches[1]}`);
        await say(gembotUsage);
    });
};
