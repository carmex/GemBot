/*
 * GemBot: Custom Emoji Command (!emoji) Test Suite
 */

import * as assert from 'assert';
import * as http from 'http';
import sharp from 'sharp';
import {
    EMOJI_CONSTRAINTS,
    clearCachedWorkspaceUrl,
    fetchImageBuffer,
    isPrivateOrLocalHost,
    mapSlackEmojiError,
    normalizeCookieHeader,
    parseEmojiCommandArgs,
    uploadCustomEmojiToSlack,
    validateAndPrepareEmojiImage,
} from '../src/features/emoji-manager';

async function createSolidPng(
    width: number,
    height: number,
    rgba: { r: number; g: number; b: number; alpha?: number } = { r: 66, g: 133, b: 244, alpha: 1 }
): Promise<Buffer> {
    return sharp({
        create: {
            width,
            height,
            channels: 4,
            background: { r: rgba.r, g: rgba.g, b: rgba.b, alpha: rgba.alpha ?? 1 },
        },
    })
        .png()
        .toBuffer();
}

async function createSolidWebpWithAlpha(width: number, height: number): Promise<Buffer> {
    return sharp({
        create: {
            width,
            height,
            channels: 4,
            background: { r: 255, g: 100, b: 50, alpha: 0.5 },
        },
    })
        .webp()
        .toBuffer();
}

async function createAnimatedGif(
    width: number,
    frameHeight: number,
    frameCount: number
): Promise<Buffer> {
    const totalHeight = frameHeight * frameCount;
    const raw = Buffer.alloc(width * totalHeight * 4);
    for (let f = 0; f < frameCount; f++) {
        const r = (f * 53) % 256;
        const g = (f * 97 + 40) % 256;
        const b = (f * 149 + 80) % 256;
        const frameOffset = f * width * frameHeight * 4;
        for (let i = 0; i < width * frameHeight; i++) {
            const idx = frameOffset + i * 4;
            raw[idx] = r;
            raw[idx + 1] = g;
            raw[idx + 2] = b;
            raw[idx + 3] = 255;
        }
    }

    return sharp(raw, {
        raw: {
            width,
            height: totalHeight,
            channels: 4,
            pageHeight: frameHeight,
        },
    })
        .gif({ delay: new Array(frameCount).fill(100) })
        .toBuffer();
}

function startServer(
    handler: http.RequestListener
): Promise<{ server: http.Server; baseUrl: string }> {
    return new Promise((resolve, reject) => {
        const server = http.createServer(handler);
        server.on('error', reject);
        server.listen(0, '127.0.0.1', () => {
            const addr = server.address();
            if (!addr || typeof addr === 'string') {
                reject(new Error('Failed to bind test HTTP server'));
                return;
            }
            resolve({ server, baseUrl: `http://127.0.0.1:${addr.port}` });
        });
    });
}

function closeServer(server: http.Server): Promise<void> {
    return new Promise((resolve) => server.close(() => resolve()));
}

async function runTests() {
    console.log('=== Running Custom Emoji (!emoji) Test Suite ===\n');

    // =====================================================
    // 1. Argument Parsing & Name/URL Validation Tests
    // =====================================================
    console.log('--- 1. Argument Parsing & Validation Tests ---');

    {
        const res = parseEmojiCommandArgs('party_parrot https://example.com/a.png');
        assert.strictEqual(res.ok, true, 'Valid name and URL should succeed');
        if (res.ok) {
            assert.strictEqual(res.name, 'party_parrot');
            assert.strictEqual(res.url, 'https://example.com/a.png');
        }
    }

    {
        const res = parseEmojiCommandArgs(':party-parrot: <https://example.com/a.png>');
        assert.strictEqual(res.ok, true, 'Colon-wrapped name and Slack <url> should succeed');
        if (res.ok) {
            assert.strictEqual(res.name, 'party-parrot');
            assert.strictEqual(res.url, 'https://example.com/a.png');
        }
    }

    {
        const res = parseEmojiCommandArgs('UPPER_Case <https://example.com/a.png|a.png>');
        assert.strictEqual(res.ok, true, 'Uppercase name and Slack <url|label> should normalize');
        if (res.ok) {
            assert.strictEqual(res.name, 'upper_case');
            assert.strictEqual(res.url, 'https://example.com/a.png');
        }
    }

    // Missing / extra args
    for (const bad of ['', '   ', 'onlyname', 'a https://example.com/1.png extra']) {
        const res = parseEmojiCommandArgs(bad);
        assert.strictEqual(res.ok, false, `Invalid arg count "${bad}" should fail`);
        if (!res.ok) {
            assert.ok(res.error.includes('!emoji <name> <url>'), 'Should return usage message');
        }
    }

    // Invalid names
    for (const badName of ['bad!name', '::', 'a'.repeat(101), 'has.dot', 'emoji@1']) {
        const res = parseEmojiCommandArgs(`${badName} https://example.com/a.png`);
        assert.strictEqual(res.ok, false, `Invalid name "${badName}" should fail`);
    }

    // Invalid URL protocols
    for (const badUrl of [
        'ftp://example.com/a.png',
        'file:///etc/passwd',
        'javascript:alert(1)',
        'not-a-url',
    ]) {
        const res = parseEmojiCommandArgs(`valid_name ${badUrl}`);
        assert.strictEqual(res.ok, false, `Invalid URL "${badUrl}" should fail`);
    }

    // SSRF / private host blocking
    for (const privateHost of [
        'localhost',
        '127.0.0.1',
        '10.0.0.5',
        '192.168.1.10',
        '172.16.0.1',
        '172.31.255.254',
        '169.254.169.254',
        '0.0.0.0',
        '::1',
        '[::1]',
        'printer.local',
        '::ffff:127.0.0.1',
        '::ffff:7f00:1',
    ]) {
        assert.strictEqual(
            isPrivateOrLocalHost(privateHost),
            true,
            `Host "${privateHost}" must be blocked as private/local`
        );
    }

    for (const publicHost of ['example.com', '172.32.0.1', '8.8.8.8', 'cdn.slack-edge.com']) {
        assert.strictEqual(
            isPrivateOrLocalHost(publicHost),
            false,
            `Public host "${publicHost}" should be allowed`
        );
    }

    {
        const blocked = parseEmojiCommandArgs('local_test http://127.0.0.1:8080/a.png');
        assert.strictEqual(blocked.ok, false, 'Private URL should fail by default');

        const allowed = parseEmojiCommandArgs('local_test http://127.0.0.1:8080/a.png', {
            allowPrivateUrls: true,
        });
        assert.strictEqual(allowed.ok, true, 'Private URL should pass when allowPrivateUrls is true');
    }

    console.log('✓ Argument parsing, name validation, URL unwrapping, and SSRF tests passed');

    // =====================================================
    // 2. Cookie Normalization & Error Mapping Tests
    // =====================================================
    console.log('\n--- 2. Cookie Normalization & Slack Error Mapping Tests ---');

    assert.strictEqual(
        normalizeCookieHeader('xoxd-abc%2Fdef%3D'),
        'd=xoxd-abc%2Fdef%3D',
        'Percent-encoded cookie should not be double-encoded'
    );
    assert.strictEqual(
        normalizeCookieHeader('xoxd-abc/def+ghi='),
        'd=xoxd-abc%2Fdef%2Bghi%3D',
        'Decoded cookie with /, +, = should be percent-encoded'
    );
    assert.strictEqual(
        normalizeCookieHeader('d=xoxd-abc%2Fdef%3D'),
        'd=xoxd-abc%2Fdef%3D',
        'Already d=-prefixed cookie should stay single-prefixed'
    );
    assert.strictEqual(
        normalizeCookieHeader('"d=xoxd-abc/def="'),
        'd=xoxd-abc%2Fdef%3D',
        'Quoted d= decoded cookie should be stripped and encoded'
    );
    assert.strictEqual(
        normalizeCookieHeader('b=123; d=xoxd-abc%2Fdef%3D'),
        'b=123; d=xoxd-abc%2Fdef%3D',
        'Multi-cookie header containing d= should be preserved'
    );

    assert.ok(
        mapSlackEmojiError('error_name_taken', 'foo').includes(':foo:'),
        'error_name_taken should include emoji name'
    );
    assert.ok(
        mapSlackEmojiError('invalid_auth', 'foo').includes('README.md'),
        'invalid_auth should reference README.md refresh steps'
    );
    assert.ok(
        mapSlackEmojiError('not_an_enterprise', 'foo').includes('SLACK_EMOJI_USER_TOKEN'),
        'not_an_enterprise should guide user to xoxc/xoxd config'
    );

    console.log('✓ Cookie normalization and Slack error mapping tests passed');

    // =====================================================
    // 3. Image Fetching & Error Handling Tests
    // =====================================================
    console.log('\n--- 3. Image Fetching & Error Handling Tests ---');

    const valid128Png = await createSolidPng(128, 128);
    const oversizedPayload = Buffer.alloc(EMOJI_CONSTRAINTS.MAX_DOWNLOAD_BYTES + 1024, 0x41);

    const fixtureServer = await startServer((req, res) => {
        if (req.url === '/ok.png') {
            res.writeHead(200, { 'Content-Type': 'image/png' });
            res.end(valid128Png);
            return;
        }
        if (req.url === '/not-found') {
            res.writeHead(404, { 'Content-Type': 'text/plain' });
            res.end('Not Found');
            return;
        }
        if (req.url === '/server-error') {
            res.writeHead(500, { 'Content-Type': 'text/plain' });
            res.end('Internal Error');
            return;
        }
        if (req.url === '/html') {
            res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
            res.end('<html><body>Not an image</body></html>');
            return;
        }
        if (req.url === '/too-big-header') {
            res.writeHead(200, {
                'Content-Type': 'image/png',
                'Content-Length': String(oversizedPayload.length),
            });
            res.end(oversizedPayload);
            return;
        }
        if (req.url === '/too-big-stream') {
            // Chunked transfer encoding omits Content-Length
            res.writeHead(200, { 'Content-Type': 'image/png' });
            const chunkSize = 256 * 1024;
            for (let offset = 0; offset < oversizedPayload.length; offset += chunkSize) {
                res.write(oversizedPayload.subarray(offset, offset + chunkSize));
            }
            res.end();
            return;
        }
        if (req.url === '/slow') {
            setTimeout(() => {
                if (!res.writableEnded) {
                    res.writeHead(200, { 'Content-Type': 'image/png' });
                    res.end(valid128Png);
                }
            }, 800);
            return;
        }
        if (req.url === '/fake-png') {
            res.writeHead(200, { 'Content-Type': 'image/png' });
            res.end('<html><body>pretending to be png</body></html>');
            return;
        }
        res.writeHead(404);
        res.end();
    });

    try {
        const okRes = await fetchImageBuffer(`${fixtureServer.baseUrl}/ok.png`, {
            allowPrivateUrls: true,
        });
        assert.strictEqual(okRes.ok, true, 'Fetching valid PNG should succeed');
        if (okRes.ok) {
            assert.strictEqual(okRes.buffer.length, valid128Png.length);
        }

        const r404 = await fetchImageBuffer(`${fixtureServer.baseUrl}/not-found`, {
            allowPrivateUrls: true,
        });
        assert.strictEqual(r404.ok, false, 'HTTP 404 should fail');
        if (!r404.ok) {
            assert.ok(r404.error.includes('404'), `Expected 404 in error, got: ${r404.error}`);
        }

        const r500 = await fetchImageBuffer(`${fixtureServer.baseUrl}/server-error`, {
            allowPrivateUrls: true,
        });
        assert.strictEqual(r500.ok, false, 'HTTP 500 should fail');
        if (!r500.ok) {
            assert.ok(r500.error.includes('500'), `Expected 500 in error, got: ${r500.error}`);
        }

        const rHtml = await fetchImageBuffer(`${fixtureServer.baseUrl}/html`, {
            allowPrivateUrls: true,
        });
        assert.strictEqual(rHtml.ok, false, 'text/html Content-Type should be rejected');
        if (!rHtml.ok) {
            assert.ok(rHtml.error.includes('text/html'), `Expected text/html in error: ${rHtml.error}`);
        }

        const rTooBigHeader = await fetchImageBuffer(`${fixtureServer.baseUrl}/too-big-header`, {
            allowPrivateUrls: true,
        });
        assert.strictEqual(rTooBigHeader.ok, false, 'Oversized Content-Length should be rejected');

        const rTooBigStream = await fetchImageBuffer(`${fixtureServer.baseUrl}/too-big-stream`, {
            allowPrivateUrls: true,
        });
        assert.strictEqual(rTooBigStream.ok, false, 'Oversized streamed body should be rejected');

        const rTimeout = await fetchImageBuffer(`${fixtureServer.baseUrl}/slow`, {
            allowPrivateUrls: true,
            timeoutMs: 120,
        });
        assert.strictEqual(rTimeout.ok, false, 'Slow endpoint should time out');
        if (!rTimeout.ok) {
            assert.ok(
                rTimeout.error.toLowerCase().includes('timed out'),
                `Expected timeout message, got: ${rTimeout.error}`
            );
        }

        const rUnreachable = await fetchImageBuffer('http://127.0.0.1:1/unreachable.png', {
            allowPrivateUrls: true,
            timeoutMs: 2000,
        });
        assert.strictEqual(rUnreachable.ok, false, 'Unreachable port should return fetch error');
        if (!rUnreachable.ok) {
            assert.ok(rUnreachable.error.includes('Failed to fetch image from URL'));
        }

        // SSRF check in fetchImageBuffer directly
        const rPrivateBlocked = await fetchImageBuffer(`${fixtureServer.baseUrl}/ok.png`, {
            allowPrivateUrls: false,
        });
        assert.strictEqual(rPrivateBlocked.ok, false, 'fetchImageBuffer must block private URLs by default');

        console.log('✓ Image fetching & error handling tests passed');

        // =====================================================
        // 4. Image Constraint Validation & Optimization Tests
        // =====================================================
        console.log('\n--- 4. Image Validation & Optimization Tests ---');

        // Valid 128x128 PNG -> passes unchanged
        {
            const res = await validateAndPrepareEmojiImage(valid128Png);
            assert.strictEqual(res.ok, true, 'Valid 128x128 PNG should succeed');
            if (res.ok) {
                assert.strictEqual(res.format, 'png');
                assert.strictEqual(res.width, 128);
                assert.strictEqual(res.height, 128);
                assert.strictEqual(res.buffer, valid128Png, 'Already-compliant PNG should be unchanged');
            }
        }

        // Valid 512x512 PNG -> resized down to <= 128x128 and <= 128 KB
        {
            const bigPng = await createSolidPng(512, 512);
            const res = await validateAndPrepareEmojiImage(bigPng);
            assert.strictEqual(res.ok, true, '512x512 PNG should be resized and accepted');
            if (res.ok) {
                assert.strictEqual(res.format, 'png');
                assert.ok(res.width <= 128 && res.height <= 128, 'Output must fit within 128x128');
                assert.ok(
                    res.buffer.length <= EMOJI_CONSTRAINTS.SLACK_MAX_EMOJI_BYTES,
                    'Output must be <= 128 KB'
                );
            }
        }

        // Valid 200x200 WebP with alpha -> converted to PNG <= 128x128, <= 128 KB
        {
            const webpAlpha = await createSolidWebpWithAlpha(200, 200);
            const res = await validateAndPrepareEmojiImage(webpAlpha);
            assert.strictEqual(res.ok, true, '200x200 WebP with alpha should convert to PNG');
            if (res.ok) {
                assert.strictEqual(res.format, 'png');
                assert.strictEqual(res.sourceFormat, 'webp');
                assert.strictEqual(res.mimeType, 'image/png');
                assert.strictEqual(res.ext, 'png');
                assert.ok(res.width <= 128 && res.height <= 128);
                assert.ok(res.buffer.length <= EMOJI_CONSTRAINTS.SLACK_MAX_EMOJI_BYTES);
            }
        }

        // Valid animated 2-frame 64x64 GIF -> pageHeight prevents misreading stacked 64x128 as 1:2 aspect ratio
        {
            const animGif = await createAnimatedGif(64, 64, 2);
            const res = await validateAndPrepareEmojiImage(animGif);
            assert.strictEqual(res.ok, true, 'Animated 2-frame 64x64 GIF should succeed');
            if (res.ok) {
                assert.strictEqual(res.format, 'gif');
                assert.strictEqual(res.isAnimated, true);
                assert.strictEqual(res.width, 64);
                assert.strictEqual(res.height, 64);
            }
        }

        // Valid larger animated 2-frame 200x200 GIF -> resized to <= 128x128 GIF
        {
            const bigAnimGif = await createAnimatedGif(200, 200, 2);
            const res = await validateAndPrepareEmojiImage(bigAnimGif);
            assert.strictEqual(res.ok, true, 'Animated 2-frame 200x200 GIF should resize cleanly');
            if (res.ok) {
                assert.strictEqual(res.format, 'gif');
                assert.strictEqual(res.isAnimated, true);
                assert.ok(res.width <= 128 && res.height <= 128, `Expected <=128, got ${res.width}x${res.height}`);
                assert.ok(res.buffer.length <= EMOJI_CONSTRAINTS.SLACK_MAX_EMOJI_BYTES);
            }
        }

        // Invalid animated GIF > 50 frames
        {
            const tooManyFramesGif = await createAnimatedGif(32, 32, 51);
            const res = await validateAndPrepareEmojiImage(tooManyFramesGif);
            assert.strictEqual(res.ok, false, '51-frame animated GIF should be rejected');
            if (!res.ok) {
                assert.ok(res.error.includes('50 frames'), `Expected frame count error, got: ${res.error}`);
            }
        }

        // Too small (8x8)
        {
            const tinyPng = await createSolidPng(8, 8);
            const res = await validateAndPrepareEmojiImage(tinyPng);
            assert.strictEqual(res.ok, false, '8x8 PNG should be rejected as too small');
            if (!res.ok) {
                assert.ok(res.error.includes('too small'), `Expected too small error, got: ${res.error}`);
            }
        }

        // Too large (2500x2500)
        {
            const hugePng = await createSolidPng(2500, 2500);
            const res = await validateAndPrepareEmojiImage(hugePng);
            assert.strictEqual(res.ok, false, '2500x2500 PNG should be rejected as too large');
            if (!res.ok) {
                assert.ok(res.error.includes('too large'), `Expected too large error, got: ${res.error}`);
            }
        }

        // Bad aspect ratio (300x100 = 3:1 and 100x300 = 1:3)
        {
            const widePng = await createSolidPng(300, 100);
            const resWide = await validateAndPrepareEmojiImage(widePng);
            assert.strictEqual(resWide.ok, false, '300x100 PNG should be rejected for aspect ratio');
            if (!resWide.ok) {
                assert.ok(resWide.error.includes('aspect ratio'));
            }

            const tallPng = await createSolidPng(100, 300);
            const resTall = await validateAndPrepareEmojiImage(tallPng);
            assert.strictEqual(resTall.ok, false, '100x300 PNG should be rejected for aspect ratio');
            if (!resTall.ok) {
                assert.ok(resTall.error.includes('aspect ratio'));
            }
        }

        // Corrupted / HTML bytes pretending to be PNG
        {
            const res = await validateAndPrepareEmojiImage(
                Buffer.from('<html><body>not a png</body></html>', 'utf-8')
            );
            assert.strictEqual(res.ok, false, 'Corrupted/HTML bytes should be rejected');
            if (!res.ok) {
                assert.ok(res.error.includes('not a valid image'));
            }
        }

        // Unsupported format (SVG)
        {
            const svgBytes = Buffer.from(
                '<svg xmlns="http://www.w3.org/2000/svg" width="64" height="64"><rect width="64" height="64" fill="red"/></svg>',
                'utf-8'
            );
            const res = await validateAndPrepareEmojiImage(svgBytes);
            assert.strictEqual(res.ok, false, 'SVG should be rejected as unsupported format');
            if (!res.ok) {
                assert.ok(res.error.includes('Unsupported image format'));
            }
        }

        console.log('✓ Image validation & optimization tests passed');

        // =====================================================
        // 5. Slack Upload & End-to-End Handler Tests
        // =====================================================
        console.log('\n--- 5. Slack Upload & End-to-End Handler Tests ---');

        // Set dummy required env vars before loading src/commands/emoji (which imports src/config)
        process.env.SLACK_BOT_TOKEN = process.env.SLACK_BOT_TOKEN || 'xoxb-test-token';
        process.env.SLACK_APP_TOKEN = process.env.SLACK_APP_TOKEN || 'xapp-test-token';
        const { handleEmojiCommand } = await import('../src/commands/emoji');

        let slackMockMode: 'ok' | 'name_taken' | 'invalid_auth' = 'ok';
        let capturedUpload: {
            url: string;
            authHeader: string | undefined;
            cookieHeader: string | undefined;
            contentType: string | undefined;
            bodyText: string;
            bodyBuffer: Buffer;
        } | null = null;

        const mockSlackServer = await startServer((req, res) => {
            const chunks: Buffer[] = [];
            req.on('data', (chunk) => chunks.push(Buffer.from(chunk)));
            req.on('end', () => {
                const bodyBuffer = Buffer.concat(chunks);
                capturedUpload = {
                    url: req.url || '',
                    authHeader: req.headers['authorization'],
                    cookieHeader: req.headers['cookie'],
                    contentType: req.headers['content-type'],
                    bodyText: bodyBuffer.toString('latin1'),
                    bodyBuffer,
                };

                res.writeHead(200, { 'Content-Type': 'application/json' });
                if (slackMockMode === 'ok') {
                    res.end(JSON.stringify({ ok: true }));
                } else if (slackMockMode === 'name_taken') {
                    res.end(JSON.stringify({ ok: false, error: 'error_name_taken' }));
                } else {
                    res.end(JSON.stringify({ ok: false, error: 'invalid_auth' }));
                }
            });
        });

        try {
            clearCachedWorkspaceUrl();

            // 5a. End-to-end success path
            {
                slackMockMode = 'ok';
                capturedUpload = null;
                const sayCalls: any[] = [];
                const reactionCalls: any[] = [];
                let authTestCalls = 0;

                const mockClient = {
                    auth: {
                        test: async () => {
                            authTestCalls++;
                            return { ok: true, url: `${mockSlackServer.baseUrl}/` };
                        },
                    },
                    reactions: {
                        add: async (args: any) => {
                            reactionCalls.push(args);
                            return { ok: true };
                        },
                    },
                };

                await handleEmojiCommand(
                    {
                        message: { channel: 'C12345', ts: '1700000000.000100', user: 'U123' },
                        rawArgs: `:Test_Parrot: <${fixtureServer.baseUrl}/ok.png|ok.png>`,
                        client: mockClient,
                        say: async (msg: any) => {
                            sayCalls.push(msg);
                        },
                    },
                    {
                        credentials: {
                            emojiUserToken: 'xoxc-test-user-token',
                            emojiCookie: 'xoxd-abc/def+ghi=',
                        },
                        allowPrivateUrls: true,
                        reactionRetryDelaysMs: [1, 1],
                        sleepFn: async () => {},
                    }
                );

                assert.strictEqual(authTestCalls, 1, 'Should resolve workspace URL via auth.test');
                assert.strictEqual(sayCalls.length, 0, 'say must NOT be called on success');
                assert.strictEqual(reactionCalls.length, 1, 'reactions.add must be called once');
                assert.deepStrictEqual(reactionCalls[0], {
                    channel: 'C12345',
                    timestamp: '1700000000.000100',
                    name: 'test_parrot',
                });

                assert.ok(capturedUpload !== null, 'Slack emoji.add endpoint should have been called');
                if (capturedUpload) {
                    const upload = capturedUpload as {
                        url: string;
                        authHeader: string | undefined;
                        cookieHeader: string | undefined;
                        contentType: string | undefined;
                        bodyText: string;
                        bodyBuffer: Buffer;
                    };
                    assert.strictEqual(upload.url, '/api/emoji.add');
                    assert.strictEqual(upload.authHeader, 'Bearer xoxc-test-user-token');
                    assert.strictEqual(upload.cookieHeader, 'd=xoxd-abc%2Fdef%2Bghi%3D');
                    assert.ok(
                        upload.contentType?.includes('multipart/form-data'),
                        'Upload must be multipart/form-data'
                    );
                    assert.ok(upload.bodyText.includes('name="token"'), 'Must include token field');
                    assert.ok(upload.bodyText.includes('xoxc-test-user-token'));
                    assert.ok(upload.bodyText.includes('name="name"'), 'Must include name field');
                    assert.ok(upload.bodyText.includes('test_parrot'));
                    assert.ok(upload.bodyText.includes('name="mode"'), 'Must include mode field');
                    assert.ok(upload.bodyText.includes('data'));
                    assert.ok(
                        upload.bodyText.includes('name="image"; filename="test_parrot.png"'),
                        'Must include image binary field with filename'
                    );
                    assert.ok(
                        upload.bodyBuffer.includes(valid128Png),
                        'Multipart payload must contain exact PNG binary'
                    );
                }
            }

            // 5b. Eventual consistency retry on invalid_name
            {
                slackMockMode = 'ok';
                const sayCalls: any[] = [];
                let reactionAttempts = 0;
                const sleptMs: number[] = [];

                const mockClient = {
                    auth: {
                        test: async () => ({ ok: true, url: `${mockSlackServer.baseUrl}/` }),
                    },
                    reactions: {
                        add: async () => {
                            reactionAttempts++;
                            if (reactionAttempts === 1) {
                                const err: any = new Error('An API error occurred: invalid_name');
                                err.data = { error: 'invalid_name' };
                                throw err;
                            }
                            return { ok: true };
                        },
                    },
                };

                await handleEmojiCommand(
                    {
                        message: { channel: 'C12345', ts: '1700000000.000200', user: 'U123' },
                        rawArgs: `retry_emoji ${fixtureServer.baseUrl}/ok.png`,
                        client: mockClient,
                        say: async (msg: any) => {
                            sayCalls.push(msg);
                        },
                    },
                    {
                        credentials: {
                            emojiUserToken: 'xoxc-test-user-token',
                            emojiCookie: 'd=xoxd-encoded%2Fval',
                            workspaceUrl: mockSlackServer.baseUrl,
                        },
                        allowPrivateUrls: true,
                        reactionRetryDelaysMs: [500, 1000],
                        sleepFn: async (ms: number) => {
                            sleptMs.push(ms);
                        },
                    }
                );

                assert.strictEqual(reactionAttempts, 2, 'Should retry once after invalid_name');
                assert.deepStrictEqual(sleptMs, [500], 'Should wait first backoff delay');
                assert.strictEqual(sayCalls.length, 0, 'Should NOT post error after retry succeeds');
            }

            // 5c. Reaction persistent failure -> threaded fallback message
            {
                slackMockMode = 'ok';
                const sayCalls: any[] = [];

                const mockClient = {
                    reactions: {
                        add: async () => {
                            const err: any = new Error('An API error occurred: missing_scope');
                            err.data = { error: 'missing_scope' };
                            throw err;
                        },
                    },
                };

                await handleEmojiCommand(
                    {
                        message: { channel: 'C12345', ts: '1700000000.000250', user: 'U123' },
                        rawArgs: `fallback_emoji ${fixtureServer.baseUrl}/ok.png`,
                        client: mockClient,
                        say: async (msg: any) => {
                            sayCalls.push(msg);
                        },
                    },
                    {
                        credentials: {
                            emojiUserToken: 'xoxc-test-user-token',
                            emojiCookie: 'd=xoxd-encoded%2Fval',
                            workspaceUrl: mockSlackServer.baseUrl,
                        },
                        allowPrivateUrls: true,
                        reactionRetryDelaysMs: [1, 1],
                        sleepFn: async () => {},
                    }
                );

                assert.strictEqual(sayCalls.length, 1, 'Should post fallback notice if reaction fails');
                assert.strictEqual(sayCalls[0].thread_ts, '1700000000.000250');
                assert.ok(sayCalls[0].text.includes(':fallback_emoji:'));
                assert.ok(sayCalls[0].text.includes('missing_scope'));
            }

            // 5d. Fetch failure -> threaded reply with status, no reaction
            {
                const sayCalls: any[] = [];
                const reactionCalls: any[] = [];

                await handleEmojiCommand(
                    {
                        message: { channel: 'C12345', ts: '1700000000.000300', user: 'U123' },
                        rawArgs: `broken_fetch ${fixtureServer.baseUrl}/not-found`,
                        client: {
                            reactions: {
                                add: async (args: any) => reactionCalls.push(args),
                            },
                        },
                        say: async (msg: any) => sayCalls.push(msg),
                    },
                    {
                        credentials: {
                            emojiUserToken: 'xoxc-test-user-token',
                            emojiCookie: 'd=xoxd-val',
                            workspaceUrl: mockSlackServer.baseUrl,
                        },
                        allowPrivateUrls: true,
                    }
                );

                assert.strictEqual(reactionCalls.length, 0, 'reactions.add must not be called on fetch error');
                assert.strictEqual(sayCalls.length, 1);
                assert.strictEqual(sayCalls[0].thread_ts, '1700000000.000300');
                assert.ok(sayCalls[0].text.includes('404'));
            }

            // 5e. Validation failure inside existing thread -> replies to thread_ts
            {
                const sayCalls: any[] = [];
                const reactionCalls: any[] = [];

                await handleEmojiCommand(
                    {
                        message: {
                            channel: 'C12345',
                            ts: '1700000000.000401',
                            thread_ts: '1700000000.000400',
                            user: 'U123',
                        },
                        rawArgs: `corrupt_img ${fixtureServer.baseUrl}/fake-png`,
                        client: {
                            reactions: {
                                add: async (args: any) => reactionCalls.push(args),
                            },
                        },
                        say: async (msg: any) => sayCalls.push(msg),
                    },
                    {
                        credentials: {
                            emojiUserToken: 'xoxc-test-user-token',
                            emojiCookie: 'd=xoxd-val',
                            workspaceUrl: mockSlackServer.baseUrl,
                        },
                        allowPrivateUrls: true,
                    }
                );

                assert.strictEqual(reactionCalls.length, 0);
                assert.strictEqual(sayCalls.length, 1);
                assert.strictEqual(
                    sayCalls[0].thread_ts,
                    '1700000000.000400',
                    'Must preserve existing thread_ts when invoked inside a thread'
                );
                assert.ok(sayCalls[0].text.includes('not a valid image'));
            }

            // 5f. Slack error_name_taken -> threaded reply, no reaction
            {
                slackMockMode = 'name_taken';
                const sayCalls: any[] = [];
                const reactionCalls: any[] = [];

                await handleEmojiCommand(
                    {
                        message: { channel: 'C12345', ts: '1700000000.000500', user: 'U123' },
                        rawArgs: `dupe_emoji ${fixtureServer.baseUrl}/ok.png`,
                        client: {
                            reactions: {
                                add: async (args: any) => reactionCalls.push(args),
                            },
                        },
                        say: async (msg: any) => sayCalls.push(msg),
                    },
                    {
                        credentials: {
                            emojiUserToken: 'xoxc-test-user-token',
                            emojiCookie: 'd=xoxd-val',
                            workspaceUrl: mockSlackServer.baseUrl,
                        },
                        allowPrivateUrls: true,
                    }
                );

                assert.strictEqual(reactionCalls.length, 0);
                assert.strictEqual(sayCalls.length, 1);
                assert.strictEqual(sayCalls[0].thread_ts, '1700000000.000500');
                assert.ok(sayCalls[0].text.includes('already exists'));
            }

            // 5g. Slack invalid_auth -> threaded reply with refresh guidance
            {
                slackMockMode = 'invalid_auth';
                const sayCalls: any[] = [];
                const reactionCalls: any[] = [];

                await handleEmojiCommand(
                    {
                        message: { channel: 'C12345', ts: '1700000000.000600', user: 'U123' },
                        rawArgs: `expired_auth ${fixtureServer.baseUrl}/ok.png`,
                        client: {
                            reactions: {
                                add: async (args: any) => reactionCalls.push(args),
                            },
                        },
                        say: async (msg: any) => sayCalls.push(msg),
                    },
                    {
                        credentials: {
                            emojiUserToken: 'xoxc-expired',
                            emojiCookie: 'd=xoxd-expired',
                            workspaceUrl: mockSlackServer.baseUrl,
                        },
                        allowPrivateUrls: true,
                    }
                );

                assert.strictEqual(reactionCalls.length, 0);
                assert.strictEqual(sayCalls.length, 1);
                assert.strictEqual(sayCalls[0].thread_ts, '1700000000.000600');
                assert.ok(sayCalls[0].text.includes('invalid_auth'));
                assert.ok(sayCalls[0].text.includes('README.md'));
            }

            // 5h. Missing credentials -> fails fast with threaded config message
            {
                const sayCalls: any[] = [];
                const reactionCalls: any[] = [];

                await handleEmojiCommand(
                    {
                        message: { channel: 'C12345', ts: '1700000000.000700', user: 'U123' },
                        rawArgs: `no_creds ${fixtureServer.baseUrl}/ok.png`,
                        client: {
                            reactions: {
                                add: async (args: any) => reactionCalls.push(args),
                            },
                        },
                        say: async (msg: any) => sayCalls.push(msg),
                    },
                    {
                        credentials: {},
                        allowPrivateUrls: true,
                    }
                );

                assert.strictEqual(reactionCalls.length, 0);
                assert.strictEqual(sayCalls.length, 1);
                assert.strictEqual(sayCalls[0].thread_ts, '1700000000.000700');
                assert.ok(sayCalls[0].text.includes('SLACK_EMOJI_USER_TOKEN'));
            }

            // 5i. Enterprise Grid admin.emoji.add mode
            {
                const adminCalls: any[] = [];
                const mockClient = {
                    admin: {
                        emoji: {
                            add: async (args: any) => {
                                adminCalls.push(args);
                                return { ok: true };
                            },
                        },
                    },
                };

                const okGrid = await uploadCustomEmojiToSlack({
                    name: 'grid_emoji',
                    imageBuffer: valid128Png,
                    mimeType: 'image/png',
                    ext: 'png',
                    sourceUrl: 'https://example.com/ok.png',
                    sourceBufferLength: valid128Png.length,
                    sourceFormat: 'png',
                    client: mockClient,
                    adminToken: 'xoxp-admin-token',
                });
                assert.strictEqual(okGrid.ok, true, 'Enterprise Grid admin.emoji.add should succeed');
                assert.strictEqual(adminCalls.length, 1);
                assert.deepStrictEqual(adminCalls[0], {
                    token: 'xoxp-admin-token',
                    name: 'grid_emoji',
                    url: 'https://example.com/ok.png',
                });

                const badGrid = await uploadCustomEmojiToSlack({
                    name: 'grid_webp',
                    imageBuffer: valid128Png,
                    mimeType: 'image/png',
                    ext: 'png',
                    sourceUrl: 'https://example.com/a.webp',
                    sourceBufferLength: valid128Png.length,
                    sourceFormat: 'webp',
                    client: mockClient,
                    adminToken: 'xoxp-admin-token',
                });
                assert.strictEqual(
                    badGrid.ok,
                    false,
                    'Enterprise Grid admin.emoji.add should reject non-native WebP source URL'
                );
            }

            console.log('✓ Slack upload & end-to-end handler tests passed');
        } finally {
            await closeServer(mockSlackServer.server);
        }
    } finally {
        await closeServer(fixtureServer.server);
    }

    console.log('\nALL EMOJI TESTS PASSED!');
}

runTests().catch((err) => {
    console.error('Emoji test suite failed:', err);
    process.exit(1);
});
