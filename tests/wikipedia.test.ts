/*
 * GemBot: Wikipedia Command & Summary Feature Test Suite
 */

import * as assert from 'assert';
import * as fs from 'fs';
import * as path from 'path';
import fetch, { RequestInfo, RequestInit, Response } from 'node-fetch';
import {
    buildWikipediaUrl,
    escapeSlackText,
    truncateBlurb,
    fetchWikipediaSummary,
    formatWikipediaMessage,
    MAX_BLURB_LENGTH,
    WIKIPEDIA_SUMMARY_BASE_URL,
    WIKIPEDIA_ACTION_API_URL,
} from '../src/features/wikipedia';

interface MockResponseInit {
    status: number;
    body?: unknown;
}

function createMockResponse({ status, body }: MockResponseInit): Response {
    return {
        status,
        ok: status >= 200 && status < 300,
        json: async () => body,
    } as unknown as Response;
}

async function runTests() {
    console.log('Running Wikipedia Feature & !w Command Tests...\n');

    // 1. Regex tests
    console.log('1. Testing !w command regex matching...');
    const wikiRegex = /^!w\s+(.+)/i;

    const positiveCases: Array<[string, string]> = [
        ['!w Albert Einstein', 'Albert Einstein'],
        ['!W python', 'python'],
        ['!w   spaced   term', 'spaced   term'],
        ['!w C++', 'C++'],
    ];

    for (const [input, expected] of positiveCases) {
        const match = input.match(wikiRegex);
        assert.ok(match, `Regex should match "${input}"`);
        assert.strictEqual(match![1].trim(), expected);
    }

    const negativeCases = [
        '!w',
        '!watch AAPL',
        '!watchlist',
        'check !w test',
    ];

    for (const input of negativeCases) {
        const match = input.match(wikiRegex);
        assert.ok(!match, `Regex should NOT match "${input}"`);
    }

    // Whitespace-only input after !w must be rejected after trimming
    const whitespaceInput = '!w   ';
    const wsMatch = whitespaceInput.match(wikiRegex);
    assert.strictEqual(wsMatch ? wsMatch[1].trim() : '', '', 'Whitespace-only !w input should trim to empty string');
    console.log('PASSED: !w regex tests\n');

    // 2. buildWikipediaUrl tests
    console.log('2. Testing buildWikipediaUrl...');
    assert.strictEqual(
        buildWikipediaUrl('Albert Einstein'),
        'https://en.wikipedia.org/wiki/Albert_Einstein'
    );
    assert.strictEqual(
        buildWikipediaUrl('  spaced    out   title  '),
        'https://en.wikipedia.org/wiki/spaced_out_title'
    );
    assert.strictEqual(
        buildWikipediaUrl('C++'),
        'https://en.wikipedia.org/wiki/C%2B%2B'
    );
    assert.strictEqual(
        buildWikipediaUrl('C#'),
        'https://en.wikipedia.org/wiki/C%23'
    );
    assert.strictEqual(
        buildWikipediaUrl('AC/DC'),
        'https://en.wikipedia.org/wiki/AC%2FDC'
    );
    console.log('PASSED: buildWikipediaUrl tests\n');

    // 3. Direct summary hit (HTTP 200)
    console.log('3. Testing direct summary hit (HTTP 200)...');
    {
        const recordedCalls: Array<{ url: string; headers: Record<string, string> }> = [];
        const customUserAgent = 'GemBot-Test/1.0 (https://example.com)';
        const mockFetch = (async (url: RequestInfo, init?: RequestInit): Promise<Response> => {
            recordedCalls.push({
                url: String(url),
                headers: (init?.headers as Record<string, string>) || {},
            });
            return createMockResponse({
                status: 200,
                body: {
                    type: 'standard',
                    title: 'Albert Einstein',
                    description: 'German-born theoretical physicist (1879–1955)',
                    extract: 'Albert Einstein was a German-born theoretical physicist who developed the theory of relativity.',
                    content_urls: {
                        desktop: {
                            page: 'https://en.wikipedia.org/wiki/Albert_Einstein',
                        },
                    },
                },
            });
        }) as typeof fetch;

        const result = await fetchWikipediaSummary('Albert Einstein', {
            userAgent: customUserAgent,
            fetchFn: mockFetch,
        });

        assert.strictEqual(recordedCalls.length, 1);
        assert.strictEqual(recordedCalls[0].url, `${WIKIPEDIA_SUMMARY_BASE_URL}/Albert_Einstein`);
        assert.strictEqual(recordedCalls[0].headers['User-Agent'], customUserAgent);
        assert.strictEqual(recordedCalls[0].headers['Accept'], 'application/json');

        assert.strictEqual(result.status, 'found');
        if (result.status === 'found') {
            assert.strictEqual(result.article.title, 'Albert Einstein');
            assert.strictEqual(
                result.article.extract,
                'Albert Einstein was a German-born theoretical physicist who developed the theory of relativity.'
            );
            assert.strictEqual(result.article.url, 'https://en.wikipedia.org/wiki/Albert_Einstein');
        }

        const formatted = formatWikipediaMessage(result);
        assert.ok(formatted.includes('*Albert Einstein*'), 'Formatted output should include bold title');
        assert.ok(
            formatted.includes('Albert Einstein was a German-born theoretical physicist'),
            'Formatted output should include introductory blurb'
        );
        assert.ok(
            formatted.includes('https://en.wikipedia.org/wiki/Albert_Einstein'),
            'Formatted output should include canonical URL'
        );
    }
    console.log('PASSED: Direct summary hit tests\n');

    // 4. Search fallback on HTTP 404
    console.log('4. Testing MediaWiki search fallback on HTTP 404...');
    {
        const urlsCalled: string[] = [];
        const mockFetch = (async (url: RequestInfo): Promise<Response> => {
            const urlStr = String(url);
            urlsCalled.push(urlStr);

            if (urlStr === `${WIKIPEDIA_SUMMARY_BASE_URL}/einstien`) {
                return createMockResponse({ status: 404, body: { title: 'Not found.' } });
            }
            if (urlStr.startsWith(`${WIKIPEDIA_ACTION_API_URL}?`) && urlStr.includes('srsearch=einstien')) {
                return createMockResponse({
                    status: 200,
                    body: {
                        query: {
                            search: [{ title: 'Albert Einstein' }],
                        },
                    },
                });
            }
            if (urlStr === `${WIKIPEDIA_SUMMARY_BASE_URL}/Albert_Einstein`) {
                return createMockResponse({
                    status: 200,
                    body: {
                        type: 'standard',
                        title: 'Albert Einstein',
                        extract: 'Albert Einstein was a theoretical physicist.',
                        content_urls: {
                            desktop: {
                                page: 'https://en.wikipedia.org/wiki/Albert_Einstein',
                            },
                        },
                    },
                });
            }
            throw new Error(`Unexpected URL: ${urlStr}`);
        }) as typeof fetch;

        const result = await fetchWikipediaSummary('einstien', { fetchFn: mockFetch });
        assert.strictEqual(urlsCalled.length, 3);
        assert.strictEqual(result.status, 'found');
        if (result.status === 'found') {
            assert.strictEqual(result.article.title, 'Albert Einstein');
            assert.strictEqual(result.article.extract, 'Albert Einstein was a theoretical physicist.');
            assert.strictEqual(result.article.url, 'https://en.wikipedia.org/wiki/Albert_Einstein');
        }
    }
    console.log('PASSED: Search fallback tests\n');

    // 5. Not found (HTTP 404 + empty search results, plus identical-slug avoidance & empty input)
    console.log('5. Testing not_found handling...');
    {
        const mockFetch = (async (url: RequestInfo): Promise<Response> => {
            const urlStr = String(url);
            if (urlStr.startsWith(WIKIPEDIA_SUMMARY_BASE_URL)) {
                return createMockResponse({ status: 404 });
            }
            if (urlStr.startsWith(WIKIPEDIA_ACTION_API_URL)) {
                return createMockResponse({
                    status: 200,
                    body: { query: { search: [] } },
                });
            }
            throw new Error(`Unexpected URL: ${urlStr}`);
        }) as typeof fetch;

        const result = await fetchWikipediaSummary('xyzzy_nonexistent_term_12345', { fetchFn: mockFetch });
        assert.strictEqual(result.status, 'not_found');
        const formatted = formatWikipediaMessage(result);
        assert.strictEqual(formatted, 'No Wikipedia article found for "xyzzy_nonexistent_term_12345".');

        // Identical slug from search should not trigger duplicate 404 summary request
        let summaryCalls = 0;
        const dupSlugFetch = (async (url: RequestInfo): Promise<Response> => {
            const urlStr = String(url);
            if (urlStr.startsWith(WIKIPEDIA_SUMMARY_BASE_URL)) {
                summaryCalls++;
                return createMockResponse({ status: 404 });
            }
            return createMockResponse({
                status: 200,
                body: { query: { search: [{ title: 'Missing Page' }] } },
            });
        }) as typeof fetch;

        const dupResult = await fetchWikipediaSummary('Missing Page', { fetchFn: dupSlugFetch });
        assert.strictEqual(dupResult.status, 'not_found');
        assert.strictEqual(summaryCalls, 1, 'Should not issue duplicate summary request for identical slug');

        // Whitespace-only input
        const emptyResult = await fetchWikipediaSummary('   ', { fetchFn: mockFetch });
        assert.strictEqual(emptyResult.status, 'not_found');
    }
    console.log('PASSED: not_found handling tests\n');

    // 6. Disambiguation page
    console.log('6. Testing disambiguation page formatting...');
    {
        const mockFetch = (async (): Promise<Response> => {
            return createMockResponse({
                status: 200,
                body: {
                    type: 'disambiguation',
                    title: 'Mercury',
                    extract: 'Mercury most commonly refers to: Mercury (planet), Mercury (element), or Mercury (mythology).',
                    content_urls: {
                        desktop: {
                            page: 'https://en.wikipedia.org/wiki/Mercury',
                        },
                    },
                },
            });
        }) as typeof fetch;

        const result = await fetchWikipediaSummary('Mercury', { fetchFn: mockFetch });
        assert.strictEqual(result.status, 'found');
        const formatted = formatWikipediaMessage(result);
        assert.ok(formatted.includes('*Mercury* _(Disambiguation)_'), 'Should include disambiguation tag');
        assert.ok(formatted.includes('Mercury (planet)'), 'Should include disambiguation blurb');
        assert.ok(formatted.includes('https://en.wikipedia.org/wiki/Mercury'), 'Should include article URL');
    }
    console.log('PASSED: Disambiguation page tests\n');

    // 7. Empty extract / no-extract handling
    console.log('7. Testing empty extract and no-extract handling...');
    {
        // Case A: empty extract falls back to description
        const descFallbackFetch = (async (): Promise<Response> => {
            return createMockResponse({
                status: 200,
                body: {
                    type: 'no-extract',
                    title: 'Example Stub',
                    extract: '',
                    description: 'Short description fallback',
                    content_urls: {
                        desktop: {
                            page: 'https://en.wikipedia.org/wiki/Example_Stub',
                        },
                    },
                },
            });
        }) as typeof fetch;

        const resWithDesc = await fetchWikipediaSummary('Example Stub', { fetchFn: descFallbackFetch });
        assert.strictEqual(resWithDesc.status, 'found');
        if (resWithDesc.status === 'found') {
            assert.strictEqual(resWithDesc.article.extract, 'Short description fallback');
        }
        const formattedDesc = formatWikipediaMessage(resWithDesc);
        assert.strictEqual(
            formattedDesc,
            '*Example Stub*\nShort description fallback\n\nhttps://en.wikipedia.org/wiki/Example_Stub'
        );

        // Case B: both extract and description empty -> clean *Title*\n<url> without extra blank lines
        const emptyBothFetch = (async (): Promise<Response> => {
            return createMockResponse({
                status: 200,
                body: {
                    type: 'no-extract',
                    title: 'Empty Page',
                    extract: '   ',
                    description: '',
                    content_urls: {
                        desktop: {
                            page: 'https://en.wikipedia.org/wiki/Empty_Page',
                        },
                    },
                },
            });
        }) as typeof fetch;

        const resEmpty = await fetchWikipediaSummary('Empty Page', { fetchFn: emptyBothFetch });
        assert.strictEqual(resEmpty.status, 'found');
        const formattedEmpty = formatWikipediaMessage(resEmpty);
        assert.strictEqual(formattedEmpty, '*Empty Page*\nhttps://en.wikipedia.org/wiki/Empty_Page');
        assert.ok(!formattedEmpty.includes('\n\n'), 'Should not include blank lines when blurb is empty');
    }
    console.log('PASSED: Empty extract / no-extract tests\n');

    // 8. API/network error & timeout graceful fallback
    console.log('8. Testing API/network error & timeout graceful fallback...');
    {
        const origWarn = console.warn;
        console.warn = () => {};
        try {
            // HTTP 500 error
            const http500Fetch = (async (): Promise<Response> => {
                return createMockResponse({ status: 500 });
            }) as typeof fetch;

            const err500 = await fetchWikipediaSummary('Quantum mechanics', { fetchFn: http500Fetch });
            assert.strictEqual(err500.status, 'error');
            if (err500.status === 'error') {
                assert.strictEqual(err500.fallbackUrl, 'https://en.wikipedia.org/wiki/Quantum_mechanics');
                assert.ok(err500.errorMessage.includes('500'));
            }
            assert.strictEqual(
                formatWikipediaMessage(err500),
                'Wikipedia entry for "Quantum mechanics": https://en.wikipedia.org/wiki/Quantum_mechanics'
            );

            // Network rejection
            const networkErrFetch = (async (): Promise<Response> => {
                throw new Error('ECONNRESET');
            }) as typeof fetch;

            const errNet = await fetchWikipediaSummary('Black hole', { fetchFn: networkErrFetch });
            assert.strictEqual(errNet.status, 'error');
            assert.strictEqual(
                formatWikipediaMessage(errNet),
                'Wikipedia entry for "Black hole": https://en.wikipedia.org/wiki/Black_hole'
            );

            // Timeout via AbortController
            const slowFetch = (async (_url: RequestInfo, init?: RequestInit): Promise<Response> => {
                return new Promise((_resolve, reject) => {
                    const signal = init?.signal;
                    if (signal) {
                        signal.addEventListener('abort', () => {
                            reject(new Error('The operation was aborted.'));
                        });
                    }
                });
            }) as typeof fetch;

            const errTimeout = await fetchWikipediaSummary('Slow page', {
                timeoutMs: 25,
                fetchFn: slowFetch,
            });
            assert.strictEqual(errTimeout.status, 'error');
            if (errTimeout.status === 'error') {
                assert.strictEqual(errTimeout.fallbackUrl, 'https://en.wikipedia.org/wiki/Slow_page');
            }
            assert.strictEqual(
                formatWikipediaMessage(errTimeout),
                'Wikipedia entry for "Slow page": https://en.wikipedia.org/wiki/Slow_page'
            );
        } finally {
            console.warn = origWarn;
        }
    }
    console.log('PASSED: API/network error & timeout fallback tests\n');

    // 9. Slack mrkdwn escaping & truncation
    console.log('9. Testing Slack mrkdwn escaping & blurb truncation...');
    {
        assert.strictEqual(
            escapeSlackText('AT&T <script> & > test'),
            'AT&amp;T &lt;script&gt; &amp; &gt; test'
        );

        const escapedMsg = formatWikipediaMessage({
            status: 'found',
            article: {
                title: 'AT&T <Corp>',
                extract: 'A & B are <important> values.',
                url: 'https://en.wikipedia.org/wiki/AT%26T?a=1&b=2',
            },
        });
        assert.ok(escapedMsg.includes('*AT&amp;T &lt;Corp&gt;*'), 'Title should be escaped');
        assert.ok(escapedMsg.includes('A &amp; B are &lt;important&gt; values.'), 'Extract should be escaped');
        assert.ok(
            escapedMsg.includes('https://en.wikipedia.org/wiki/AT%26T?a=1&b=2'),
            'URL should remain unescaped and intact'
        );

        // Truncation: word-boundary preservation (no sentences)
        const repeatedWords = Array.from({ length: 400 }, (_, i) => `word${i}`).join(' ');
        assert.ok(repeatedWords.length > MAX_BLURB_LENGTH);
        const truncatedWords = truncateBlurb(repeatedWords);
        assert.ok(truncatedWords.length <= MAX_BLURB_LENGTH, 'Truncated blurb must not exceed MAX_BLURB_LENGTH');
        assert.ok(truncatedWords.endsWith('…'), 'Truncated blurb must end with ellipsis');
        const withoutEllipsis = truncatedWords.slice(0, -1);
        const lastToken = withoutEllipsis.split(/\s+/).pop()!;
        assert.ok(/^word\d+$/.test(lastToken), `Last token "${lastToken}" should not be split mid-word`);
        assert.ok(
            repeatedWords.startsWith(withoutEllipsis) &&
            (repeatedWords[withoutEllipsis.length] === ' ' || repeatedWords[withoutEllipsis.length] === undefined),
            'Cut should align cleanly on a word boundary'
        );

        // Truncation: sentence-boundary preference (>= 60% of maxLength)
        const sentenceA = 'A'.repeat(65) + '. ';
        const sentenceB = 'B'.repeat(60) + '.';
        const truncatedSentence = truncateBlurb(sentenceA + sentenceB, 100);
        assert.ok(truncatedSentence.length <= 100, 'Sentence-truncated blurb must not exceed maxLength');
        assert.ok(truncatedSentence.endsWith('…'), 'Sentence-truncated blurb must end with ellipsis');
        assert.ok(truncatedSentence.startsWith('A'.repeat(65) + '.'), 'Should preserve full first sentence');
        assert.ok(!truncatedSentence.includes('B'), 'Should cut before second sentence');

        // Line-break normalization
        assert.strictEqual(truncateBlurb('Line 1\r\n\r\n\r\n\r\nLine 2  '), 'Line 1\n\nLine 2');
    }
    console.log('PASSED: Slack escaping & truncation tests\n');

    // 10. Wiring verification in src/listeners/commands.ts
    console.log('10. Verifying !w handler wiring in src/listeners/commands.ts...');
    {
        const commandsPath = path.join(__dirname, '../src/listeners/commands.ts');
        const commandsContent = fs.readFileSync(commandsPath, 'utf-8').replace(/\r\n/g, '\n');

        const handlerStart = commandsContent.indexOf('app.message(/^!w\\s+(.+)/i');
        assert.ok(handlerStart !== -1, 'commands.ts should register /^!w\\s+(.+)/i listener');

        const nextHandlerStart = commandsContent.indexOf('app.message(', handlerStart + 1);
        const wikiHandlerBlock = commandsContent.slice(
            handlerStart,
            nextHandlerStart !== -1 ? nextHandlerStart : undefined
        );

        assert.ok(
            wikiHandlerBlock.includes('fetchWikipediaSummary'),
            '!w handler should call fetchWikipediaSummary'
        );
        assert.ok(
            wikiHandlerBlock.includes('formatWikipediaMessage'),
            '!w handler should call formatWikipediaMessage'
        );
        assert.ok(
            wikiHandlerBlock.includes('config.wikipedia.userAgent'),
            '!w handler should pass config.wikipedia.userAgent'
        );
        assert.ok(
            wikiHandlerBlock.includes('unfurl_links: false'),
            '!w handler should suppress link unfurling when blurb is present'
        );
    }
    console.log('PASSED: commands.ts wiring verification\n');

    console.log('ALL WIKIPEDIA TESTS PASSED!');
}

runTests().catch((err) => {
    console.error('TEST FAILED:', err);
    process.exit(1);
});
