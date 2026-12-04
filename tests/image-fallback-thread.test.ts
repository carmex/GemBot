/*
 * GemBot: !image Fallback Threading Test Suite
 */

import * as assert from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import type { GenerateImageOptions, ImageGenerationResult } from '../src/features/image-generator';

const SAMPLE_STD_BASE64 = Buffer.from('standard-png-bytes').toString('base64');
const SAMPLE_LOCAL_BASE64 = Buffer.from('local-sdxl-png-bytes').toString('base64');

interface HarnessState {
    sayCalls: Array<any>;
    updateCalls: Array<any>;
    deleteCalls: Array<any>;
    uploadCalls: Array<any>;
}

function createHarness(
    generateImageImpl: (
        prompt: string,
        options?: GenerateImageOptions
    ) => Promise<ImageGenerationResult>,
    options?: { throwOnUpload?: Error }
) {
    const state: HarnessState = {
        sayCalls: [],
        updateCalls: [],
        deleteCalls: [],
        uploadCalls: [],
    };

    const say = async (arg: any) => {
        state.sayCalls.push(arg);
        return { ts: 'working-msg-ts' };
    };

    const client = {
        chat: {
            update: async (arg: any) => {
                state.updateCalls.push(arg);
                return { ok: true };
            },
            delete: async (arg: any) => {
                state.deleteCalls.push(arg);
                return { ok: true };
            },
        },
        files: {
            uploadV2: async (arg: any) => {
                state.uploadCalls.push(arg);
                if (options?.throwOnUpload) {
                    throw options.throwOnUpload;
                }
                return { ok: true };
            },
        },
    };

    const aiHandler = {
        generateImage: generateImageImpl,
    };

    return { state, say, client, aiHandler };
}

async function runTests() {
    console.log('Running !image Fallback Threading Tests...');

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gembot-img-thread-test-'));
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
    const { registerCommandListeners, resolveImageResponseThreadTs } = await import(
        '../src/listeners/commands'
    );

    const origGeminiKey = config.gemini.apiKey;
    const origVertexProjectId = config.vertex.projectId;
    const origLocalEnabled = config.localImageGen.enabled;

    config.gemini.apiKey = 'test-gemini-key';
    config.localImageGen.enabled = true;

    try {
        // --- Unit tests for resolveImageResponseThreadTs ---
        assert.strictEqual(
            resolveImageResponseThreadTs({ ts: '1700.0001' }, false),
            undefined,
            'Unit 1: Main channel + non-fallback should return undefined'
        );
        console.log('PASSED: Unit 1. Main channel + non-fallback -> undefined');

        assert.strictEqual(
            resolveImageResponseThreadTs({ ts: '1700.0001' }, true),
            '1700.0001',
            'Unit 2: Main channel + fallback should return message.ts'
        );
        console.log('PASSED: Unit 2. Main channel + fallback -> message.ts');

        assert.strictEqual(
            resolveImageResponseThreadTs({ ts: '1700.0002', thread_ts: '1700.0001' }, false),
            '1700.0001',
            'Unit 3: Existing thread + non-fallback should return message.thread_ts'
        );
        console.log('PASSED: Unit 3. Existing thread + non-fallback -> message.thread_ts');

        assert.strictEqual(
            resolveImageResponseThreadTs({ ts: '1700.0002', thread_ts: '1700.0001' }, true),
            '1700.0001',
            'Unit 4: Existing thread + fallback should return message.thread_ts (not message.ts)'
        );
        console.log('PASSED: Unit 4. Existing thread + fallback -> message.thread_ts');

        // Helper to extract the /^!image\s+(.+)/ handler
        const extractImageHandler = (aiHandler: any) => {
            const handlers: Array<{ pattern: RegExp; handler: Function }> = [];
            const mockApp: any = {
                message: (pattern: RegExp, handler: Function) => {
                    handlers.push({ pattern, handler });
                },
            };
            registerCommandListeners(mockApp, aiHandler);
            const found = handlers.find(
                (h) => h.pattern.toString() === '/^!image\\s+(.+)/'
            );
            assert.ok(found, 'Expected /^!image\\s+(.+)/ handler to be registered');
            return found!.handler;
        };

        // --- Handler Integration Tests ---

        // 1. Main channel + standard backend success -> uploadV2 thread_ts: undefined
        {
            const { state, say, client, aiHandler } = createHarness(async () => ({
                imageBase64: SAMPLE_STD_BASE64,
                source: 'standard',
                model: 'gemini-3.1-flash-image',
            }));
            const handler = extractImageHandler(aiHandler);

            await handler({
                message: { user: 'U1', channel: 'C1', ts: '1700.1001', text: '!image red apple' },
                context: { matches: ['!image red apple', 'red apple'] },
                say,
                client,
            });

            assert.strictEqual(state.sayCalls.length, 1);
            assert.strictEqual(state.sayCalls[0].thread_ts, undefined);
            assert.strictEqual(state.updateCalls.length, 0);
            assert.strictEqual(state.deleteCalls.length, 1);
            assert.strictEqual(state.deleteCalls[0].ts, 'working-msg-ts');
            assert.strictEqual(state.uploadCalls.length, 1);
            assert.strictEqual(state.uploadCalls[0].thread_ts, undefined);
            console.log('PASSED: Handler 1. Main channel + standard success keeps thread_ts undefined');
        }

        // 2. Main channel + local fallback success (onFallback called) -> uploadV2 thread_ts: message.ts
        {
            const { state, say, client, aiHandler } = createHarness(async (_prompt, opts) => {
                await opts?.onFallback?.('Generation stopped due to NO_IMAGE');
                return {
                    imageBase64: SAMPLE_LOCAL_BASE64,
                    source: 'local-fallback',
                    model: 'SG161222/RealVisXL_V5.0',
                    primaryRejectionReason: 'Generation stopped due to NO_IMAGE',
                };
            });
            const handler = extractImageHandler(aiHandler);

            await handler({
                message: { user: 'U1', channel: 'C1', ts: '1700.2001', text: '!image portrait' },
                context: { matches: ['!image portrait', 'portrait'] },
                say,
                client,
            });

            assert.strictEqual(state.sayCalls.length, 1);
            assert.strictEqual(state.updateCalls.length, 1);
            assert.strictEqual(state.updateCalls[0].ts, 'working-msg-ts');
            assert.strictEqual(state.deleteCalls.length, 1);
            assert.strictEqual(state.uploadCalls.length, 1);
            assert.strictEqual(state.uploadCalls[0].thread_ts, '1700.2001');
            console.log('PASSED: Handler 2. Main channel + local fallback threads upload under message.ts');
        }

        // 3. Main channel + local fallback success without onFallback firing -> uploadV2 thread_ts: message.ts
        {
            const { state, say, client, aiHandler } = createHarness(async () => ({
                imageBase64: SAMPLE_LOCAL_BASE64,
                source: 'local-fallback',
                model: 'SG161222/RealVisXL_V5.0',
            }));
            const handler = extractImageHandler(aiHandler);

            await handler({
                message: { user: 'U1', channel: 'C1', ts: '1700.3001', text: '!image landscape' },
                context: { matches: ['!image landscape', 'landscape'] },
                say,
                client,
            });

            assert.strictEqual(state.uploadCalls.length, 1);
            assert.strictEqual(state.uploadCalls[0].thread_ts, '1700.3001');
            console.log('PASSED: Handler 3. Local fallback without onFallback still threads under message.ts');
        }

        // 4. Existing thread + local fallback success -> uploadV2 thread_ts: message.thread_ts (not message.ts)
        {
            const { state, say, client, aiHandler } = createHarness(async (_prompt, opts) => {
                await opts?.onFallback?.('Prompt blocked: SAFETY');
                return {
                    imageBase64: SAMPLE_LOCAL_BASE64,
                    source: 'local-fallback',
                    model: 'SG161222/RealVisXL_V5.0',
                    primaryRejectionReason: 'Prompt blocked: SAFETY',
                };
            });
            const handler = extractImageHandler(aiHandler);

            await handler({
                message: {
                    user: 'U1',
                    channel: 'C1',
                    ts: '1700.4002',
                    thread_ts: '1700.4001',
                    text: '!image castle',
                },
                context: { matches: ['!image castle', 'castle'] },
                say,
                client,
            });

            assert.strictEqual(state.sayCalls[0].thread_ts, '1700.4001');
            assert.strictEqual(state.uploadCalls.length, 1);
            assert.strictEqual(state.uploadCalls[0].thread_ts, '1700.4001');
            console.log('PASSED: Handler 4. Existing thread + local fallback replies in existing thread_ts');
        }

        // 5. Existing thread + standard backend success -> uploadV2 thread_ts: message.thread_ts
        {
            const { state, say, client, aiHandler } = createHarness(async () => ({
                imageBase64: SAMPLE_STD_BASE64,
                source: 'standard',
                model: 'gemini-3.1-flash-image',
            }));
            const handler = extractImageHandler(aiHandler);

            await handler({
                message: {
                    user: 'U1',
                    channel: 'C1',
                    ts: '1700.5002',
                    thread_ts: '1700.5001',
                    text: '!image sunset',
                },
                context: { matches: ['!image sunset', 'sunset'] },
                say,
                client,
            });

            assert.strictEqual(state.uploadCalls.length, 1);
            assert.strictEqual(state.uploadCalls[0].thread_ts, '1700.5001');
            console.log('PASSED: Handler 5. Existing thread + standard success replies in existing thread_ts');
        }

        // 6. Main channel + local fallback attempted and failed -> say thread_ts: message.ts
        {
            const { state, say, client, aiHandler } = createHarness(async (_prompt, opts) => {
                await opts?.onFallback?.('Generation stopped due to NO_IMAGE');
                return {
                    filteredReason: 'Generation stopped due to NO_IMAGE',
                    fallbackError: 'HTTP 503 CUDA unavailable',
                };
            });
            const handler = extractImageHandler(aiHandler);

            await handler({
                message: { user: 'U1', channel: 'C1', ts: '1700.6001', text: '!image blocked' },
                context: { matches: ['!image blocked', 'blocked'] },
                say,
                client,
            });

            assert.strictEqual(state.uploadCalls.length, 0);
            assert.strictEqual(state.sayCalls.length, 2);
            assert.strictEqual(state.sayCalls[1].thread_ts, '1700.6001');
            assert.ok(state.sayCalls[1].text.includes('Local fallback also failed'));
            console.log('PASSED: Handler 6. Main channel + local fallback failure threads error under message.ts');
        }

        // 7. Main channel + primary rejected with local fallback disabled -> say thread_ts: undefined
        {
            const { state, say, client, aiHandler } = createHarness(async () => ({
                filteredReason: 'Generation stopped due to NO_IMAGE',
                source: 'standard',
            }));
            const handler = extractImageHandler(aiHandler);

            await handler({
                message: { user: 'U1', channel: 'C1', ts: '1700.7001', text: '!image rejected' },
                context: { matches: ['!image rejected', 'rejected'] },
                say,
                client,
            });

            assert.strictEqual(state.uploadCalls.length, 0);
            assert.strictEqual(state.sayCalls.length, 2);
            assert.strictEqual(state.sayCalls[1].thread_ts, undefined);
            console.log('PASSED: Handler 7. Primary rejection without fallback keeps thread_ts undefined');
        }

        // 8a. Main channel + upload throws after fallback -> catch say thread_ts: message.ts, no double-delete
        {
            const { state, say, client, aiHandler } = createHarness(
                async (_prompt, opts) => {
                    await opts?.onFallback?.('Generation stopped due to NO_IMAGE');
                    return {
                        imageBase64: SAMPLE_LOCAL_BASE64,
                        source: 'local-fallback',
                        model: 'SG161222/RealVisXL_V5.0',
                    };
                },
                { throwOnUpload: new Error('Slack upload failed') }
            );
            const handler = extractImageHandler(aiHandler);

            await handler({
                message: { user: 'U1', channel: 'C1', ts: '1700.8001', text: '!image upload fail' },
                context: { matches: ['!image upload fail', 'upload fail'] },
                say,
                client,
            });

            assert.strictEqual(
                state.deleteCalls.length,
                1,
                'Working message should be deleted only once when upload fails'
            );
            assert.strictEqual(state.sayCalls.length, 2);
            assert.strictEqual(state.sayCalls[1].thread_ts, '1700.8001');
            assert.ok(state.sayCalls[1].text.includes('Slack upload failed'));
            console.log('PASSED: Handler 8a. Upload failure after fallback threads error and avoids double-delete');
        }

        // 8b. Main channel + generateImage throws after onFallback -> working message deleted once, catch say thread_ts: message.ts
        {
            const { state, say, client, aiHandler } = createHarness(async (_prompt, opts) => {
                await opts?.onFallback?.('Generation stopped due to NO_IMAGE');
                throw new Error('Unexpected local failure');
            });
            const handler = extractImageHandler(aiHandler);

            await handler({
                message: { user: 'U1', channel: 'C1', ts: '1700.8002', text: '!image gen fail' },
                context: { matches: ['!image gen fail', 'gen fail'] },
                say,
                client,
            });

            assert.strictEqual(state.deleteCalls.length, 1);
            assert.strictEqual(state.deleteCalls[0].ts, 'working-msg-ts');
            assert.strictEqual(state.sayCalls.length, 2);
            assert.strictEqual(state.sayCalls[1].thread_ts, '1700.8002');
            assert.ok(state.sayCalls[1].text.includes('Unexpected local failure'));
            console.log('PASSED: Handler 8b. Throw during fallback cleans up working message and threads error');
        }

        console.log('\nAll !image Fallback Threading tests passed!');
    } finally {
        config.gemini.apiKey = origGeminiKey;
        config.vertex.projectId = origVertexProjectId;
        config.localImageGen.enabled = origLocalEnabled;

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

        // Wait briefly for any unawaited trackImageInvocation write in usage-db before removing tmpDir
        await new Promise((resolve) => setTimeout(resolve, 100));
        fs.rmSync(tmpDir, { recursive: true, force: true });
    }
}

runTests().catch((err) => {
    console.error(err);
    process.exit(1);
});
