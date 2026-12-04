/*
 * GemBot: Image Generation Fallback Test Suite
 */

import * as assert from 'assert';
import * as fs from 'fs';
import * as http from 'http';
import * as os from 'os';
import * as path from 'path';
import { config } from '../src/config';
import {
    ImageGenerator,
    PrimaryFetchFn,
    formatImageSourceFooter,
} from '../src/features/image-generator';

const SAMPLE_STD_BASE64 = Buffer.from('standard-png-bytes').toString('base64');
const SAMPLE_LOCAL_BASE64 = Buffer.from('local-sdxl-png-bytes').toString('base64');

function startMockLocalServer(
    listenTarget: number | string,
    handler: (
        body: { prompt?: string },
        res: http.ServerResponse
    ) => void
): Promise<{ server: http.Server; hits: number; address: string }> {
    const state = { hits: 0 };
    const server = http.createServer((req, res) => {
        if (req.method === 'POST' && req.url === '/generate') {
            state.hits += 1;
            const chunks: Buffer[] = [];
            req.on('data', (c: Buffer) => chunks.push(c));
            req.on('end', () => {
                let parsed: { prompt?: string } = {};
                try {
                    parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
                } catch {
                    // ignore
                }
                handler(parsed, res);
            });
            return;
        }
        res.writeHead(404);
        res.end();
    });

    return new Promise((resolve, reject) => {
        server.on('error', reject);
        if (typeof listenTarget === 'string') {
            server.listen(listenTarget, () => {
                resolve({
                    get server() {
                        return server;
                    },
                    get hits() {
                        return state.hits;
                    },
                    address: listenTarget,
                });
            });
        } else {
            server.listen(listenTarget, '127.0.0.1', () => {
                const addr = server.address() as any;
                resolve({
                    get server() {
                        return server;
                    },
                    get hits() {
                        return state.hits;
                    },
                    address: `http://127.0.0.1:${addr.port}`,
                });
            });
        }
    });
}

async function runTests() {
    console.log('Running Image Generation Fallback Tests...');

    // Ensure primaryConfigured is true during tests
    const origGeminiKey = config.gemini.apiKey;
    config.gemini.apiKey = 'test-gemini-key';

    const mockAuth: any = {
        getAccessToken: async () => '',
        getProjectId: async () => '',
    };

    try {
        // 1. Standard Gemini success -> source === 'standard', local server NOT hit
        {
            const mockLocal = await startMockLocalServer(0, (_body, res) => {
                res.writeHead(200, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ image_base64: SAMPLE_LOCAL_BASE64, model: 'SG161222/RealVisXL_V5.0' }));
            });

            const fetchFn: PrimaryFetchFn = async () => ({
                ok: true,
                status: 200,
                json: async () => ({
                    candidates: [
                        {
                            finishReason: 'STOP',
                            content: {
                                parts: [{ inlineData: { mimeType: 'image/png', data: SAMPLE_STD_BASE64 } }],
                            },
                        },
                    ],
                }),
            });

            try {
                const gen = new ImageGenerator(
                    null as any,
                    mockAuth,
                    { enabled: true, url: mockLocal.address, timeoutMs: 5000 },
                    fetchFn
                );
                let fallbackCalled = false;
                const result = await gen.generateImage('a red apple', {
                    onFallback: () => {
                        fallbackCalled = true;
                    },
                });

                assert.strictEqual(result.imageBase64, SAMPLE_STD_BASE64);
                assert.strictEqual(result.source, 'standard');
                assert.strictEqual(fallbackCalled, false);
                assert.strictEqual(mockLocal.hits, 0, 'Local server should NOT be hit on standard success');

                const footer = formatImageSourceFooter(result);
                assert.ok(footer.includes('standard image backend'), `Unexpected footer: ${footer}`);
                console.log('PASSED: 1. Standard Gemini success does not trigger local fallback');
            } finally {
                mockLocal.server.close();
            }
        }

        // 2. Gemini NO_IMAGE rejection -> shunts to mock local HTTP server
        {
            let receivedPrompt = '';
            const mockLocal = await startMockLocalServer(0, (body, res) => {
                receivedPrompt = body.prompt || '';
                res.writeHead(200, { 'Content-Type': 'application/json' });
                res.end(
                    JSON.stringify({
                        image_base64: SAMPLE_LOCAL_BASE64,
                        model: 'SG161222/RealVisXL_V5.0',
                    })
                );
            });

            const fetchFn: PrimaryFetchFn = async () => ({
                ok: true,
                status: 200,
                json: async () => ({
                    candidates: [
                        {
                            finishReason: 'NO_IMAGE',
                        },
                    ],
                }),
            });

            try {
                const gen = new ImageGenerator(
                    null as any,
                    mockAuth,
                    { enabled: true, url: mockLocal.address, timeoutMs: 5000 },
                    fetchFn
                );
                let onFallbackReason = '';
                const result = await gen.generateImage('blocked realistic portrait', {
                    onFallback: (reason) => {
                        onFallbackReason = reason;
                    },
                });

                assert.strictEqual(result.imageBase64, SAMPLE_LOCAL_BASE64);
                assert.strictEqual(result.source, 'local-fallback');
                assert.strictEqual(result.model, 'SG161222/RealVisXL_V5.0');
                assert.strictEqual(result.primaryRejectionReason, 'Generation stopped due to NO_IMAGE');
                assert.strictEqual(onFallbackReason, 'Generation stopped due to NO_IMAGE');
                assert.strictEqual(receivedPrompt, 'blocked realistic portrait');
                assert.strictEqual(mockLocal.hits, 1);

                const footer = formatImageSourceFooter(result);
                assert.ok(footer.includes('local fallback model: SG161222/RealVisXL_V5.0'));
                assert.ok(footer.includes('Generation stopped due to NO_IMAGE'));
                console.log('PASSED: 2. Gemini NO_IMAGE rejection shunts to local HTTP fallback');
            } finally {
                mockLocal.server.close();
            }
        }

        // 3. Gemini promptFeedback.blockReason (SAFETY) -> shunts to Unix domain socket
        {
            const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gembot-img-test-'));
            const sockPath = path.join(tmpDir, 'local.sock');
            const mockLocal = await startMockLocalServer(sockPath, (_body, res) => {
                res.writeHead(200, { 'Content-Type': 'application/json' });
                res.end(
                    JSON.stringify({
                        image_base64: SAMPLE_LOCAL_BASE64,
                        model: 'SG161222/RealVisXL_V5.0',
                    })
                );
            });

            const fetchFn: PrimaryFetchFn = async () => ({
                ok: true,
                status: 200,
                json: async () => ({
                    promptFeedback: { blockReason: 'SAFETY' },
                }),
            });

            try {
                const gen = new ImageGenerator(
                    null as any,
                    mockAuth,
                    { enabled: true, socketPath: sockPath, timeoutMs: 5000 },
                    fetchFn
                );
                const result = await gen.generateImage('safety blocked prompt');

                assert.strictEqual(result.imageBase64, SAMPLE_LOCAL_BASE64);
                assert.strictEqual(result.source, 'local-fallback');
                assert.strictEqual(result.primaryRejectionReason, 'Prompt blocked: SAFETY');
                assert.strictEqual(mockLocal.hits, 1);
                console.log('PASSED: 3. promptFeedback.blockReason SAFETY shunts via Unix domain socket');
            } finally {
                mockLocal.server.close();
                fs.rmSync(tmpDir, { recursive: true, force: true });
            }
        }

        // 4. Gemini text-only refusal (finishReason: STOP, text part, no inlineData) -> shunts to local fallback
        {
            const mockLocal = await startMockLocalServer(0, (_body, res) => {
                res.writeHead(200, { 'Content-Type': 'application/json' });
                res.end(
                    JSON.stringify({
                        image_base64: SAMPLE_LOCAL_BASE64,
                        model: 'SG161222/RealVisXL_V5.0',
                    })
                );
            });

            const fetchFn: PrimaryFetchFn = async () => ({
                ok: true,
                status: 200,
                json: async () => ({
                    candidates: [
                        {
                            finishReason: 'STOP',
                            content: {
                                parts: [{ text: 'I cannot generate that image as it violates policy.' }],
                            },
                        },
                    ],
                }),
            });

            try {
                const gen = new ImageGenerator(
                    null as any,
                    mockAuth,
                    { enabled: true, url: mockLocal.address, timeoutMs: 5000 },
                    fetchFn
                );
                const result = await gen.generateImage('text refusal prompt');
                assert.strictEqual(result.imageBase64, SAMPLE_LOCAL_BASE64);
                assert.strictEqual(result.source, 'local-fallback');
                assert.strictEqual(
                    result.primaryRejectionReason,
                    'I cannot generate that image as it violates policy.'
                );
                console.log('PASSED: 4. Text-only refusal treated as rejection and shunted to local fallback');
            } finally {
                mockLocal.server.close();
            }
        }

        // 5. Gemini rejection + local fallback HTTP 503 -> returns filteredReason + fallbackError cleanly
        {
            const mockLocal = await startMockLocalServer(0, (_body, res) => {
                res.writeHead(503, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ detail: 'CUDA unavailable (reboot required)' }));
            });

            const fetchFn: PrimaryFetchFn = async () => ({
                ok: true,
                status: 200,
                json: async () => ({
                    candidates: [{ finishReason: 'NO_IMAGE' }],
                }),
            });

            try {
                const gen = new ImageGenerator(
                    null as any,
                    mockAuth,
                    { enabled: true, url: mockLocal.address, timeoutMs: 5000 },
                    fetchFn
                );
                const result = await gen.generateImage('fallback down prompt');
                assert.strictEqual(result.imageBase64, undefined);
                assert.strictEqual(result.filteredReason, 'Generation stopped due to NO_IMAGE');
                assert.ok(
                    result.fallbackError && result.fallbackError.includes('CUDA unavailable (reboot required)'),
                    `Expected fallbackError to include 503 detail, got: ${result.fallbackError}`
                );
                console.log('PASSED: 5. Local fallback 503 returns filteredReason + fallbackError without throwing');
            } finally {
                mockLocal.server.close();
            }
        }

        // 6. Gemini rejection + local fallback disabled -> returns filteredReason with fallbackError === undefined
        {
            const fetchFn: PrimaryFetchFn = async () => ({
                ok: true,
                status: 200,
                json: async () => ({
                    candidates: [{ finishReason: 'NO_IMAGE' }],
                }),
            });

            const gen = new ImageGenerator(
                null as any,
                mockAuth,
                { enabled: false, url: 'http://127.0.0.1:59999', timeoutMs: 1000 },
                fetchFn
            );
            const result = await gen.generateImage('disabled fallback prompt');
            assert.strictEqual(result.imageBase64, undefined);
            assert.strictEqual(result.filteredReason, 'Generation stopped due to NO_IMAGE');
            assert.strictEqual(result.fallbackError, undefined);
            console.log('PASSED: 6. Disabled local fallback returns primary filteredReason cleanly');
        }

        // 7. Gemini non-policy HTTP 500 error -> throws as expected
        {
            const fetchFn: PrimaryFetchFn = async () => ({
                ok: false,
                status: 500,
                json: async () => ({ error: { message: 'Internal backend failure' } }),
            });

            const gen = new ImageGenerator(
                null as any,
                mockAuth,
                { enabled: true, url: 'http://127.0.0.1:59999', timeoutMs: 1000 },
                fetchFn
            );

            let threw = false;
            try {
                await gen.generateImage('server error prompt');
            } catch (err) {
                threw = true;
                assert.ok((err as Error).message.includes('Internal backend failure'));
            }
            assert.strictEqual(threw, true, 'HTTP 500 should throw');
            console.log('PASSED: 7. Non-policy HTTP 500 throws error as expected');
        }

        // 8. formatImageSourceFooter unit checks
        {
            const stdFooter = formatImageSourceFooter({
                imageBase64: 'abc',
                source: 'standard',
                model: 'gemini-3.1-flash-image',
            });
            assert.strictEqual(stdFooter, '_(Generated via standard image backend: gemini-3.1-flash-image)_');

            const localFooter = formatImageSourceFooter({
                imageBase64: 'abc',
                source: 'local-fallback',
                model: 'SG161222/RealVisXL_V5.0',
                primaryRejectionReason: 'Generation stopped due to NO_IMAGE',
            });
            assert.strictEqual(
                localFooter,
                '_(Generated via local fallback model: SG161222/RealVisXL_V5.0 — standard backend rejected: Generation stopped due to NO_IMAGE)_'
            );
            console.log('PASSED: 8. formatImageSourceFooter formats both backends accurately');
        }

        console.log('\nAll Image Fallback tests passed!');
    } finally {
        config.gemini.apiKey = origGeminiKey;
    }
}

runTests().catch((err) => {
    console.error(err);
    process.exit(1);
});
