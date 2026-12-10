/*
 * GemBot: Auto-Disable on Consecutive Commented Thread Messages Test Suite
 */

import * as assert from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

async function runTests() {
    console.log('Running Auto-Disable Commented Thread Messages Tests...');

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gembot-auto-disable-test-'));
    const origDataDir = process.env.DATA_DIR;
    const origBotToken = process.env.SLACK_BOT_TOKEN;
    const origAppToken = process.env.SLACK_APP_TOKEN;

    process.env.DATA_DIR = tmpDir;
    if (!process.env.SLACK_BOT_TOKEN) {
        process.env.SLACK_BOT_TOKEN = 'xoxb-test-token';
    }
    if (!process.env.SLACK_APP_TOKEN) {
        process.env.SLACK_APP_TOKEN = 'xapp-test-token';
    }

    const { config } = await import('../src/config');
    const {
        initializeThreadDatabase,
        saveThreadHistory,
        hasThreadHistory,
    } = await import('../src/features/thread-db');
    const {
        ThreadCommentTracker,
        AUTO_DISABLE_COMMENT_REASON,
        GEMBOT_THREAD_DISABLED_MESSAGE,
        GEMBOT_THREAD_ENABLED_MESSAGE,
        getThreadKey,
    } = await import('../src/features/thread-comment-tracker');
    const { registerEventListeners } = await import('../src/listeners/events');
    const { registerCommandListeners } = await import('../src/listeners/commands');

    const origAiProvider = config.ai.provider;
    const origGeminiKey = config.gemini.apiKey;
    config.ai.provider = 'gemini';
    config.gemini.apiKey = 'test-gemini-key';

    initializeThreadDatabase();

    let tsCounter = 1000;
    const nextTs = () => `1700000.${++tsCounter}`;

    try {
        // =========================================================================
        // Unit Tests: ThreadCommentTracker
        // =========================================================================

        // 1. 1 or 2 consecutive comments from 2 different users -> shouldAutoDisable === false
        {
            const tracker = new ThreadCommentTracker();
            const r1 = tracker.recordComment('C1-T1', 'U1');
            assert.strictEqual(r1.count, 1);
            assert.strictEqual(r1.distinctUserCount, 1);
            assert.strictEqual(r1.shouldAutoDisable, false);

            const r2 = tracker.recordComment('C1-T1', 'U2');
            assert.strictEqual(r2.count, 2);
            assert.strictEqual(r2.distinctUserCount, 2);
            assert.strictEqual(r2.shouldAutoDisable, false);
            console.log('PASSED: Unit 1. 1-2 consecutive comments from 2 users do not auto-disable');
        }

        // 2. 3 consecutive comments from the same user -> shouldAutoDisable === false
        {
            const tracker = new ThreadCommentTracker();
            tracker.recordComment('C1-T2', 'U1');
            tracker.recordComment('C1-T2', 'U1');
            const r3 = tracker.recordComment('C1-T2', 'U1');
            assert.strictEqual(r3.count, 3);
            assert.strictEqual(r3.distinctUserCount, 1);
            assert.strictEqual(r3.shouldAutoDisable, false);
            console.log('PASSED: Unit 2. 3 consecutive comments from 1 user do not auto-disable');
        }

        // 3. 3rd consecutive comment from a second user (U1,U2,U1; U1,U1,U2; U1,U2,U2) -> true
        {
            const seqs: Array<[string, string, string]> = [
                ['U1', 'U2', 'U1'],
                ['U1', 'U1', 'U2'],
                ['U1', 'U2', 'U2'],
            ];
            seqs.forEach((seq, idx) => {
                const tracker = new ThreadCommentTracker();
                tracker.recordComment(`C1-T3-${idx}`, seq[0]);
                tracker.recordComment(`C1-T3-${idx}`, seq[1]);
                const r3 = tracker.recordComment(`C1-T3-${idx}`, seq[2]);
                assert.strictEqual(r3.count, 3);
                assert.strictEqual(r3.distinctUserCount, 2);
                assert.strictEqual(r3.shouldAutoDisable, true);
            });
            console.log('PASSED: Unit 3. 3 consecutive comments from 2 distinct users auto-disable');
        }

        // 4. 3 consecutive comments from 3 different users -> true
        {
            const tracker = new ThreadCommentTracker();
            tracker.recordComment('C1-T4', 'U1');
            tracker.recordComment('C1-T4', 'U2');
            const r3 = tracker.recordComment('C1-T4', 'U3');
            assert.strictEqual(r3.count, 3);
            assert.strictEqual(r3.distinctUserCount, 3);
            assert.strictEqual(r3.shouldAutoDisable, true);
            console.log('PASSED: Unit 4. 3 consecutive comments from 3 distinct users auto-disable');
        }

        // 5. 4th consecutive comment after 3 from U1 when U2 joins -> true
        {
            const tracker = new ThreadCommentTracker();
            assert.strictEqual(tracker.recordComment('C1-T5', 'U1').shouldAutoDisable, false);
            assert.strictEqual(tracker.recordComment('C1-T5', 'U1').shouldAutoDisable, false);
            assert.strictEqual(tracker.recordComment('C1-T5', 'U1').shouldAutoDisable, false);
            const r4 = tracker.recordComment('C1-T5', 'U2');
            assert.strictEqual(r4.count, 4);
            assert.strictEqual(r4.distinctUserCount, 2);
            assert.strictEqual(r4.shouldAutoDisable, true);
            console.log('PASSED: Unit 5. 4th consecutive comment when 2nd user joins auto-disables');
        }

        // 6. reset(threadKey) clears count and distinct users
        {
            const tracker = new ThreadCommentTracker();
            tracker.recordComment('C1-T6', 'U1');
            tracker.recordComment('C1-T6', 'U2');
            tracker.reset('C1-T6');
            assert.strictEqual(tracker.getStreak('C1-T6'), null);
            const afterReset = tracker.recordComment('C1-T6', 'U3');
            assert.strictEqual(afterReset.count, 1);
            assert.strictEqual(afterReset.distinctUserCount, 1);
            assert.strictEqual(afterReset.shouldAutoDisable, false);
            console.log('PASSED: Unit 6. reset() clears count and distinct users');
        }

        // 7. Independent threads do not interfere
        {
            const tracker = new ThreadCommentTracker();
            tracker.recordComment('C1-TA', 'U1');
            tracker.recordComment('C1-TB', 'U2');
            tracker.recordComment('C1-TA', 'U2');
            const b2 = tracker.recordComment('C1-TB', 'U1');
            assert.strictEqual(b2.count, 2);
            assert.strictEqual(b2.shouldAutoDisable, false);
            const a3 = tracker.recordComment('C1-TA', 'U1');
            assert.strictEqual(a3.count, 3);
            assert.strictEqual(a3.shouldAutoDisable, true);
            console.log('PASSED: Unit 7. Independent threads maintain separate streaks');
        }

        // 8. Capacity eviction keeps map bounded
        {
            const tracker = new ThreadCommentTracker({ maxEntries: 2 });
            tracker.recordComment('T1', 'U1');
            tracker.recordComment('T2', 'U1');
            tracker.recordComment('T3', 'U1'); // Evicts T1
            assert.strictEqual(tracker.getStreak('T1'), null);
            assert.ok(tracker.getStreak('T2') !== null);
            assert.ok(tracker.getStreak('T3') !== null);
            console.log('PASSED: Unit 8. Capacity eviction evicts oldest thread entry');
        }

        // =========================================================================
        // Integration Harness
        // =========================================================================
        function createHarness(options?: { sayDelayMs?: number }) {
            let appMentionHandler: Function | null = null;
            let messageMiddleware: Function | null = null;
            let messageHandler: Function | null = null;
            const commandHandlers: Array<{ pattern: RegExp; handler: Function }> = [];

            const mockApp: any = {
                event: (name: string, handler: Function) => {
                    if (name === 'app_mention') {
                        appMentionHandler = handler;
                    }
                },
                message: (arg1: any, arg2?: any) => {
                    if (typeof arg1 === 'function' && typeof arg2 === 'function') {
                        messageMiddleware = arg1;
                        messageHandler = arg2;
                    } else if (arg1 instanceof RegExp && typeof arg2 === 'function') {
                        commandHandlers.push({ pattern: arg1, handler: arg2 });
                    }
                },
            };

            const sayCalls: Array<{ text: string; thread_ts?: string }> = [];
            let saveDisabledCount = 0;
            let processAICalls = 0;

            const mockAIHandler: any = {
                enabledChannels: new Set<string>(),
                rpgEnabledChannels: new Map<string, string>(),
                disabledThreads: new Set<string>(),
                threadCommentTracker: new ThreadCommentTracker(),
                lastWarningTimestamp: new Map<string, number>(),
                saveDisabledThreads: () => {
                    saveDisabledCount += 1;
                },
                historyBuilder: {
                    buildHistoryFromThread: async () => [],
                    buildHistoryFromChannel: async () => [],
                },
                processAIQuestion: async () => {
                    processAICalls += 1;
                    return { text: 'AI reply' };
                },
                loadThreadSummary: () => null,
                saveThreadSummary: () => {},
            };

            registerEventListeners(mockApp, mockAIHandler);
            registerCommandListeners(mockApp, mockAIHandler);

            const say = async (arg: { text: string; thread_ts?: string }) => {
                if (options?.sayDelayMs) {
                    await new Promise((r) => setTimeout(r, options.sayDelayMs));
                }
                sayCalls.push(arg);
                return { ok: true };
            };

            const client: any = {
                reactions: { add: async () => {} },
                users: {
                    info: async ({ user }: { user: string }) => ({
                        ok: true,
                        user: {
                            id: user,
                            name: user,
                            real_name: user,
                            profile: { display_name: user },
                        },
                    }),
                },
            };

            const botUserId = 'U_BOT';

            const sendMessage = async (msg: {
                channel: string;
                user?: string;
                bot_id?: string;
                thread_ts?: string;
                ts?: string;
                text: string;
            }) => {
                const message = {
                    ts: msg.ts ?? nextTs(),
                    channel: msg.channel,
                    user: msg.user,
                    bot_id: msg.bot_id,
                    thread_ts: msg.thread_ts,
                    text: msg.text,
                };
                const context = { botUserId };

                // First run command handlers if text matches (just like Bolt listeners)
                for (const cmd of commandHandlers) {
                    const match = message.text.match(cmd.pattern);
                    if (match) {
                        await cmd.handler({
                            message,
                            context: { ...context, matches: match },
                            say,
                            client,
                        });
                    }
                }

                // Then run events.ts middleware + messageHandler
                let nextCalled = false;
                await messageMiddleware!({
                    message,
                    context,
                    next: async () => {
                        nextCalled = true;
                    },
                });
                if (nextCalled) {
                    await messageHandler!({ message, context, say, client });
                }
            };

            const sendMention = async (evt: {
                channel: string;
                user?: string;
                bot_id?: string;
                thread_ts?: string;
                ts?: string;
                text: string;
            }) => {
                const event = {
                    ts: evt.ts ?? nextTs(),
                    channel: evt.channel,
                    user: evt.user,
                    bot_id: evt.bot_id,
                    thread_ts: evt.thread_ts,
                    text: evt.text,
                };
                await appMentionHandler!({
                    event,
                    context: { botUserId },
                    say,
                    client,
                });
            };

            return {
                mockAIHandler,
                sayCalls,
                getSaveDisabledCount: () => saveDisabledCount,
                getProcessAICalls: () => processAICalls,
                sendMessage,
                sendMention,
            };
        }

        // 9. Active thread: 3 consecutive // messages from U1, U2, U1 -> auto-disables & stops AI
        {
            const h = createHarness();
            const channel = 'C_INT_9';
            const threadTs = nextTs();
            saveThreadHistory(threadTs, channel, [{ role: 'user', parts: [{ text: 'hi' }] }]);
            assert.strictEqual(hasThreadHistory(threadTs), true);

            await h.sendMessage({ channel, thread_ts: threadTs, user: 'U1', text: '// side note 1' });
            await h.sendMessage({ channel, thread_ts: threadTs, user: 'U2', text: '// side note 2' });
            assert.strictEqual(h.mockAIHandler.disabledThreads.has(getThreadKey(channel, threadTs)), false);
            assert.strictEqual(h.sayCalls.length, 0);

            await h.sendMessage({ channel, thread_ts: threadTs, user: 'U1', text: '// side note 3' });
            assert.strictEqual(h.mockAIHandler.disabledThreads.has(getThreadKey(channel, threadTs)), true);
            assert.strictEqual(h.getSaveDisabledCount(), 1);
            assert.strictEqual(h.sayCalls.length, 1);
            assert.strictEqual(h.sayCalls[0].thread_ts, threadTs);
            assert.ok(h.sayCalls[0].text.includes(AUTO_DISABLE_COMMENT_REASON));
            assert.ok(h.sayCalls[0].text.includes(GEMBOT_THREAD_DISABLED_MESSAGE));

            // Subsequent non-commented thread message does NOT invoke processAIQuestion
            await h.sendMessage({ channel, thread_ts: threadTs, user: 'U1', text: 'Gembot are you there?' });
            assert.strictEqual(h.getProcessAICalls(), 0);
            console.log('PASSED: Integration 9. Active thread auto-disables on 3rd consecutive comment from 2nd user');
        }

        // 10. Non-commented user message between // messages resets streak
        {
            const h = createHarness();
            const channel = 'C_INT_10';
            const threadTs = nextTs();
            saveThreadHistory(threadTs, channel, [{ role: 'user', parts: [{ text: 'hi' }] }]);

            await h.sendMessage({ channel, thread_ts: threadTs, user: 'U1', text: '// a' });
            await h.sendMessage({ channel, thread_ts: threadTs, user: 'U2', text: '// b' });
            await h.sendMessage({ channel, thread_ts: threadTs, user: 'U1', text: 'hello' });
            assert.strictEqual(h.getProcessAICalls(), 1);
            await h.sendMessage({ channel, thread_ts: threadTs, user: 'U2', text: '// c' });

            assert.strictEqual(h.mockAIHandler.disabledThreads.has(getThreadKey(channel, threadTs)), false);
            assert.strictEqual(h.sayCalls.filter((c) => c.text.includes(GEMBOT_THREAD_DISABLED_MESSAGE)).length, 0);
            console.log('PASSED: Integration 10. Non-commented message resets comment streak');
        }

        // 11. !command message in middleware between // messages resets streak
        {
            const h = createHarness();
            const channel = 'C_INT_11';
            const threadTs = nextTs();
            saveThreadHistory(threadTs, channel, [{ role: 'user', parts: [{ text: 'hi' }] }]);

            await h.sendMessage({ channel, thread_ts: threadTs, user: 'U1', text: '// a' });
            await h.sendMessage({ channel, thread_ts: threadTs, user: 'U2', text: '// b' });
            await h.sendMessage({ channel, thread_ts: threadTs, user: 'U1', text: '!q AAPL' });
            await h.sendMessage({ channel, thread_ts: threadTs, user: 'U2', text: '// c' });

            assert.strictEqual(h.mockAIHandler.disabledThreads.has(getThreadKey(channel, threadTs)), false);
            assert.strictEqual(
                h.mockAIHandler.threadCommentTracker.getStreak(getThreadKey(channel, threadTs))?.count,
                1
            );
            console.log('PASSED: Integration 11. !command message in middleware resets comment streak');
        }

        // 12. Commented @mention firing both app_mention and message with same ts counts once
        {
            const h = createHarness();
            const channel = 'C_INT_12';
            const threadTs = nextTs();
            saveThreadHistory(threadTs, channel, [{ role: 'user', parts: [{ text: 'hi' }] }]);

            const sharedTs1 = nextTs();
            await h.sendMention({ channel, thread_ts: threadTs, ts: sharedTs1, user: 'U1', text: '<@U_BOT> // side note' });
            await h.sendMessage({ channel, thread_ts: threadTs, ts: sharedTs1, user: 'U1', text: '<@U_BOT> // side note' });

            const sharedTs2 = nextTs();
            await h.sendMessage({ channel, thread_ts: threadTs, ts: sharedTs2, user: 'U2', text: '<@U_BOT> // another' });
            await h.sendMention({ channel, thread_ts: threadTs, ts: sharedTs2, user: 'U2', text: '<@U_BOT> // another' });

            // Should only have count=2, NOT disabled yet
            const streak = h.mockAIHandler.threadCommentTracker.getStreak(getThreadKey(channel, threadTs));
            assert.strictEqual(streak?.count, 2);
            assert.strictEqual(h.mockAIHandler.disabledThreads.has(getThreadKey(channel, threadTs)), false);

            // 3rd distinct commented message pushes it to 3 -> disabled
            await h.sendMessage({ channel, thread_ts: threadTs, user: 'U1', text: '// third' });
            assert.strictEqual(h.mockAIHandler.disabledThreads.has(getThreadKey(channel, threadTs)), true);
            assert.strictEqual(h.sayCalls.length, 1);
            console.log('PASSED: Integration 12. Double-delivered commented @mention counts exactly once');
        }

        // 13. Thread where GemBot is NOT involved (no row in threads.db) -> does NOT disable
        {
            const h = createHarness();
            const channel = 'C_INT_13';
            const threadTs = nextTs();
            assert.strictEqual(hasThreadHistory(threadTs), false);

            await h.sendMessage({ channel, thread_ts: threadTs, user: 'U1', text: '// one' });
            await h.sendMessage({ channel, thread_ts: threadTs, user: 'U2', text: '// two' });
            await h.sendMessage({ channel, thread_ts: threadTs, user: 'U1', text: '// three' });

            assert.strictEqual(h.mockAIHandler.disabledThreads.has(getThreadKey(channel, threadTs)), false);
            assert.strictEqual(h.sayCalls.length, 0);
            console.log('PASSED: Integration 13. Uninvolved thread does not auto-disable');
        }

        // 14. Main-channel (non-thread) // messages do NOT trigger thread auto-disable
        {
            const h = createHarness();
            const channel = 'C_INT_14';
            await h.sendMessage({ channel, user: 'U1', text: '// one' });
            await h.sendMessage({ channel, user: 'U2', text: '// two' });
            await h.sendMessage({ channel, user: 'U1', text: '// three' });

            assert.strictEqual(h.mockAIHandler.disabledThreads.size, 0);
            assert.strictEqual(h.sayCalls.length, 0);
            console.log('PASSED: Integration 14. Main-channel // messages do not trigger auto-disable');
        }

        // 15. Already-disabled thread receiving more // messages does NOT post duplicate disable messages
        {
            const h = createHarness();
            const channel = 'C_INT_15';
            const threadTs = nextTs();
            saveThreadHistory(threadTs, channel, [{ role: 'user', parts: [{ text: 'hi' }] }]);
            h.mockAIHandler.disabledThreads.add(getThreadKey(channel, threadTs));

            await h.sendMessage({ channel, thread_ts: threadTs, user: 'U1', text: '// one' });
            await h.sendMessage({ channel, thread_ts: threadTs, user: 'U2', text: '// two' });
            await h.sendMessage({ channel, thread_ts: threadTs, user: 'U1', text: '// three' });

            assert.strictEqual(h.sayCalls.length, 0);
            console.log('PASSED: Integration 15. Already-disabled thread does not post duplicate disable notice');
        }

        // 16. Re-enabling via !gembot on removes thread, resets tracker, requires fresh streak
        {
            const h = createHarness();
            const channel = 'C_INT_16';
            const threadTs = nextTs();
            saveThreadHistory(threadTs, channel, [{ role: 'user', parts: [{ text: 'hi' }] }]);

            await h.sendMessage({ channel, thread_ts: threadTs, user: 'U1', text: '// 1' });
            await h.sendMessage({ channel, thread_ts: threadTs, user: 'U2', text: '// 2' });
            await h.sendMessage({ channel, thread_ts: threadTs, user: 'U1', text: '// 3' });
            assert.strictEqual(h.mockAIHandler.disabledThreads.has(getThreadKey(channel, threadTs)), true);
            assert.strictEqual(h.sayCalls.length, 1);

            await h.sendMessage({ channel, thread_ts: threadTs, user: 'U2', text: '!gembot on' });
            assert.strictEqual(h.mockAIHandler.disabledThreads.has(getThreadKey(channel, threadTs)), false);
            assert.strictEqual(h.sayCalls.length, 2);
            assert.strictEqual(h.sayCalls[1].text, GEMBOT_THREAD_ENABLED_MESSAGE);

            // Needs fresh 3 consecutive comments from 2+ users
            await h.sendMessage({ channel, thread_ts: threadTs, user: 'U1', text: '// fresh 1' });
            await h.sendMessage({ channel, thread_ts: threadTs, user: 'U2', text: '// fresh 2' });
            assert.strictEqual(h.mockAIHandler.disabledThreads.has(getThreadKey(channel, threadTs)), false);

            await h.sendMessage({ channel, thread_ts: threadTs, user: 'U1', text: '// fresh 3' });
            assert.strictEqual(h.mockAIHandler.disabledThreads.has(getThreadKey(channel, threadTs)), true);
            assert.strictEqual(h.sayCalls.length, 3);
            console.log('PASSED: Integration 16. !gembot on resets streak and requires fresh streak to disable');
        }

        // 17. Concurrent burst (3rd and 4th // messages concurrent with delayed say) triggers only once
        {
            const h = createHarness({ sayDelayMs: 30 });
            const channel = 'C_INT_17';
            const threadTs = nextTs();
            saveThreadHistory(threadTs, channel, [{ role: 'user', parts: [{ text: 'hi' }] }]);

            await h.sendMessage({ channel, thread_ts: threadTs, user: 'U1', text: '// 1' });
            await h.sendMessage({ channel, thread_ts: threadTs, user: 'U2', text: '// 2' });

            await Promise.all([
                h.sendMessage({ channel, thread_ts: threadTs, user: 'U1', text: '// 3' }),
                h.sendMessage({ channel, thread_ts: threadTs, user: 'U2', text: '// 4' }),
            ]);

            assert.strictEqual(h.mockAIHandler.disabledThreads.has(getThreadKey(channel, threadTs)), true);
            assert.strictEqual(h.sayCalls.length, 1);
            assert.strictEqual(h.getSaveDisabledCount(), 1);
            console.log('PASSED: Integration 17. Concurrent burst triggers disableGembotInThread only once');
        }

        // 18. RPG 'gm' channel threads and bot-authored messages are ignored
        {
            const h = createHarness();
            const rpgChannel = 'C_INT_18_RPG';
            const rpgThread = nextTs();
            h.mockAIHandler.rpgEnabledChannels.set(rpgChannel, 'gm');
            saveThreadHistory(rpgThread, rpgChannel, [{ role: 'user', parts: [{ text: 'hi' }] }]);

            await h.sendMessage({ channel: rpgChannel, thread_ts: rpgThread, user: 'U1', text: '// 1' });
            await h.sendMessage({ channel: rpgChannel, thread_ts: rpgThread, user: 'U2', text: '// 2' });
            await h.sendMessage({ channel: rpgChannel, thread_ts: rpgThread, user: 'U1', text: '// 3' });
            assert.strictEqual(h.mockAIHandler.disabledThreads.has(getThreadKey(rpgChannel, rpgThread)), false);
            assert.strictEqual(h.sayCalls.length, 0);

            const botChannel = 'C_INT_18_BOT';
            const botThread = nextTs();
            saveThreadHistory(botThread, botChannel, [{ role: 'user', parts: [{ text: 'hi' }] }]);

            await h.sendMessage({ channel: botChannel, thread_ts: botThread, user: 'U_BOT', text: '// bot self' });
            await h.sendMessage({ channel: botChannel, thread_ts: botThread, user: 'U_OTHER_BOT', bot_id: 'B999', text: '// other bot' });
            await h.sendMessage({ channel: botChannel, thread_ts: botThread, user: 'U1', text: '// human 1' });
            await h.sendMessage({ channel: botChannel, thread_ts: botThread, user: 'U2', text: '// human 2' });
            // Only 2 human comments counted; should NOT auto-disable
            assert.strictEqual(h.mockAIHandler.disabledThreads.has(getThreadKey(botChannel, botThread)), false);
            assert.strictEqual(
                h.mockAIHandler.threadCommentTracker.getStreak(getThreadKey(botChannel, botThread))?.count,
                2
            );
            console.log('PASSED: Integration 18. RPG gm channel and bot-authored messages are ignored');
        }

        console.log('\nAll Auto-Disable Commented Thread Messages tests passed!');
    } finally {
        config.ai.provider = origAiProvider;
        config.gemini.apiKey = origGeminiKey;

        if (origDataDir === undefined) {
            delete process.env.DATA_DIR;
        } else {
            process.env.DATA_DIR = origDataDir;
        }
        if (origBotToken === undefined) {
            delete process.env.SLACK_BOT_TOKEN;
        } else {
            process.env.SLACK_BOT_TOKEN = origBotToken;
        }
        if (origAppToken === undefined) {
            delete process.env.SLACK_APP_TOKEN;
        } else {
            process.env.SLACK_APP_TOKEN = origAppToken;
        }

        fs.rmSync(tmpDir, { recursive: true, force: true });
    }

    process.exit(0);
}

runTests().catch((err) => {
    console.error(err);
    process.exit(1);
});
