/*
 * GemBot: Automatic YouTube Video Summarization Test Suite
 */

import assert from 'assert';
import {
    extractYouTubeVideoId,
    extractYouTubeVideos,
    isYouTubeUrl,
    parseTranscriptXml,
    YouTubeVideoRef,
} from '../src/features/tools/youtube';
import {
    YouTubeSummarizer,
    YouTubeServiceLike,
} from '../src/features/youtube-summarizer';
import {
    isPureYouTubeMessage,
    buildYouTubeEnrichedPrompt,
} from '../src/listeners/events';
import { LLMProvider, LLMResult } from '../src/features/llm/providers/types';
import { Config } from '../src/config';

function makeVideoRef(videoId: string): YouTubeVideoRef {
    return {
        videoId,
        url: `https://youtu.be/${videoId}`,
        canonicalUrl: `https://www.youtube.com/watch?v=${videoId}`,
    };
}

function makeMockConfig(overrides: Partial<Config> = {}): Config {
    return {
        youtube: {
            autoSummarize: true,
            maxVideosPerMessage: 3,
        },
        openai: {
            baseUrl: 'http://localhost:1234/v1',
            model: 'test-model',
            maxContextSize: 4096,
        },
        ...overrides,
    } as Config;
}

async function runTests() {
    console.log('Running YouTube Summarizer Test Suite...\n');

    // 1. URL Extraction & Canonicalization
    console.log('=== 1. URL Extraction & Canonicalization ===');
    const ID = 'dQw4w9WgXcQ';
    const validUrls = [
        `https://www.youtube.com/watch?v=${ID}`,
        `https://youtube.com/watch?v=${ID}`,
        `https://m.youtube.com/watch?v=${ID}&t=42s`,
        `https://music.youtube.com/watch?v=${ID}`,
        `http://youtu.be/${ID}`,
        `https://youtu.be/${ID}?si=abc123`,
        `https://www.youtube.com/shorts/${ID}`,
        `https://www.youtube.com/live/${ID}`,
        `https://www.youtube.com/embed/${ID}`,
        `https://www.youtube.com/v/${ID}`,
        `https://www.youtube-nocookie.com/embed/${ID}`,
        `https://www.youtube.com/watch?feature=shared&amp;v=${ID}`,
    ];

    for (const url of validUrls) {
        assert.strictEqual(
            extractYouTubeVideoId(url),
            ID,
            `Expected ${ID} from ${url}`
        );
        assert.strictEqual(isYouTubeUrl(url), true, `Expected isYouTubeUrl=true for ${url}`);
    }

    const invalidUrls = [
        'https://www.youtube.com/',
        'https://www.youtube.com/@handle',
        'https://www.youtube.com/channel/UC1234567890',
        'https://www.youtube.com/playlist?list=PL1234567890',
        'https://www.youtube.com/results?search_query=cats',
        'https://www.youtube.com/watch?v=short',
        'https://www.youtube.com/watch?v=waytoolongvideoid123',
        'https://notyoutube.com/watch?v=dQw4w9WgXcQ',
        'https://youtube.com.evil.com/watch?v=dQw4w9WgXcQ',
        'ftp://www.youtube.com/watch?v=dQw4w9WgXcQ',
        'not a url',
        '',
    ];

    for (const url of invalidUrls) {
        assert.strictEqual(
            extractYouTubeVideoId(url),
            null,
            `Expected null from invalid URL: ${url}`
        );
        assert.strictEqual(isYouTubeUrl(url), false, `Expected isYouTubeUrl=false for ${url}`);
    }

    // Slack formatted links + &amp; unescaping + deduplication
    const slackMessage =
        `Check <https://youtu.be/${ID}> and ` +
        `<https://www.youtube.com/watch?feature=shared&amp;v=${ID}|Title> ` +
        `plus https://www.youtube.com/shorts/abcdefghijk and https://example.com/page`;
    const extracted = extractYouTubeVideos(slackMessage);
    assert.strictEqual(extracted.length, 2, 'Should deduplicate identical video IDs');
    assert.strictEqual(extracted[0].videoId, ID);
    assert.strictEqual(extracted[0].canonicalUrl, `https://www.youtube.com/watch?v=${ID}`);
    assert.strictEqual(extracted[1].videoId, 'abcdefghijk');
    assert.strictEqual(extracted[1].canonicalUrl, 'https://www.youtube.com/watch?v=abcdefghijk');
    console.log('PASSED: URL extraction, &amp; unescaping, validation, and deduplication');

    // 2. isPureYouTubeMessage & buildYouTubeEnrichedPrompt
    console.log('\n=== 2. Message Helpers ===');
    assert.strictEqual(isPureYouTubeMessage(`<https://youtu.be/${ID}>`), true);
    assert.strictEqual(isPureYouTubeMessage(`https://youtu.be/${ID} https://youtu.be/abcdefghijk`), true);
    assert.strictEqual(isPureYouTubeMessage(`<@UBOT123> <https://youtu.be/${ID}>`, 'UBOT123'), true);
    assert.strictEqual(isPureYouTubeMessage(`<@UBOT123> https://www.youtube.com/watch?feature=shared&amp;v=${ID}!`, 'UBOT123'), true);
    assert.strictEqual(isPureYouTubeMessage(`What does this say? <https://youtu.be/${ID}>`), false);
    assert.strictEqual(isPureYouTubeMessage(`<@UBOT123> summarize this <https://youtu.be/${ID}>`, 'UBOT123'), false);
    assert.strictEqual(isPureYouTubeMessage(`<https://youtu.be/${ID}> and https://example.com`), false);
    assert.strictEqual(isPureYouTubeMessage('Just a normal message'), false);
    assert.strictEqual(isPureYouTubeMessage(''), false);

    const enriched = buildYouTubeEnrichedPrompt('user_name: Alice | message: thoughts?', 'Great video about testing.');
    assert.ok(enriched.includes('thoughts?'));
    assert.ok(enriched.includes('Great video about testing.'));
    assert.ok(enriched.includes('[YouTube Video Summary Context]'));
    assert.ok(enriched.includes('Do NOT respond with <DO_NOT_RESPOND>'));
    console.log('PASSED: isPureYouTubeMessage and buildYouTubeEnrichedPrompt');

    // 3. Transcript XML Parsing
    console.log('\n=== 3. Transcript XML Parsing ===');
    const standardXml = `<?xml version="1.0" encoding="utf-8" ?>
        <transcript>
            <text start="0" dur="3.5">Hello &amp; welcome</text>
            <text start="3.5" dur="2.1">It&#39;s a &quot;great&quot; day &lt;now&gt;</text>
            <text start="6.0" dur="1.0">   </text>
        </transcript>`;
    const parsedStandard = parseTranscriptXml(standardXml);
    assert.strictEqual(parsedStandard.length, 2);
    assert.strictEqual(parsedStandard[0].start, 0);
    assert.strictEqual(parsedStandard[0].duration, 3.5);
    assert.strictEqual(parsedStandard[0].text, 'Hello & welcome');
    assert.strictEqual(parsedStandard[1].text, 'It\'s a "great" day <now>');

    const srv3Xml = `<timedtext format="3"><body>
        <p t="1000" d="2500"><s>Hello</s> <s>&#39;world&#39;</s></p>
        <p t="4000" d="1500"><s>Second</s> <s>&#x2014; line</s></p>
    </body></timedtext>`;
    const parsedSrv3 = parseTranscriptXml(srv3Xml);
    assert.strictEqual(parsedSrv3.length, 2);
    assert.strictEqual(parsedSrv3[0].start, 1);
    assert.strictEqual(parsedSrv3[0].duration, 2.5);
    assert.strictEqual(parsedSrv3[0].text, "Hello 'world'");
    assert.strictEqual(parsedSrv3[1].start, 4);
    assert.strictEqual(parsedSrv3[1].duration, 1.5);
    assert.strictEqual(parsedSrv3[1].text, 'Second — line');
    console.log('PASSED: Standard and srv3 timedtext XML parsing');

    // 4. YouTubeSummarizer Tier 1 (Gemini native video)
    console.log('\n=== 4. YouTubeSummarizer Tiers ===');
    {
        let capturedQuestion: any = null;
        const mockGeminiProvider: LLMProvider = {
            name: () => 'gemini',
            countTokens: async () => 10,
            chat: async (question): Promise<LLMResult> => {
                capturedQuestion = question;
                return { text: '## Overview\n**Great** video!\n- Point one\n- Point two' };
            },
        };
        const mockYt: YouTubeServiceLike = {
            getVideoMetadata: async () => ({
                videoId: ID,
                title: 'Test Video',
                channelTitle: 'Test Channel',
            }),
            getTranscript: async () => {
                throw new Error('Should not be called when Tier 1 succeeds');
            },
        };

        const summarizer = new YouTubeSummarizer(mockGeminiProvider, undefined, makeMockConfig(), mockYt);
        const result = await summarizer.summarizeVideo(makeVideoRef(ID));

        assert.strictEqual(result.method, 'gemini-video');
        assert.strictEqual(result.title, 'Test Video');
        assert.strictEqual(result.channelTitle, 'Test Channel');
        assert.ok(Array.isArray(capturedQuestion), 'Gemini Tier 1 should pass Part[]');
        assert.strictEqual(capturedQuestion[0].fileData.fileUri, `https://www.youtube.com/watch?v=${ID}`);
        assert.strictEqual(capturedQuestion[0].fileData.mimeType, 'video/mp4');
        assert.ok(!result.summary.includes('**Great**'), 'Should convert **bold** to Slack *bold*');
        assert.ok(result.summary.includes('*Great*'));
        assert.ok(!result.summary.includes('## Overview'), 'Should convert # headers to Slack bold');
        assert.ok(result.summary.includes('• Point one'), 'Should convert - bullets to •');
        console.log('PASSED: Tier 1 Gemini native fileData and Slack formatting');
    }

    // 5. Tier 1 failure falls back to Tier 2 transcript
    {
        let callCount = 0;
        const mockGeminiFallback: LLMProvider = {
            name: () => 'gemini',
            countTokens: async () => 10,
            chat: async (question): Promise<LLMResult> => {
                callCount++;
                if (callCount === 1) {
                    assert.ok(Array.isArray(question));
                    throw new Error('Video unavailable for multimodal analysis');
                }
                assert.strictEqual(typeof question, 'string');
                assert.ok((question as string).includes('Transcript:'));
                return { text: 'Transcript-based summary.' };
            },
        };
        const mockYt: YouTubeServiceLike = {
            getVideoMetadata: async () => ({ videoId: ID, title: 'Fallback Video' }),
            getTranscript: async () => [
                { start: 0, duration: 5, text: 'Hello everyone, today we test fallbacks.' },
            ],
        };

        const summarizer = new YouTubeSummarizer(mockGeminiFallback, undefined, makeMockConfig(), mockYt);
        const result = await summarizer.summarizeVideo(makeVideoRef(ID));

        assert.strictEqual(result.method, 'transcript');
        assert.strictEqual(result.summary, 'Transcript-based summary.');
        assert.strictEqual(callCount, 2);
        console.log('PASSED: Gemini Tier 1 failure falls back to Tier 2 transcript');
    }

    // 6. OpenAI provider skips fileData and uses Summarizer.summarizeText when transcript exceeds context budget
    {
        let chatCalled = false;
        let summarizeTextCalled = false;
        const mockOpenAIProvider: LLMProvider = {
            name: () => 'openai',
            countTokens: async () => 10,
            chat: async (question): Promise<LLMResult> => {
                chatCalled = true;
                assert.strictEqual(typeof question, 'string', 'OpenAI provider must never receive FileDataPart');
                return { text: 'Short summary' };
            },
        };
        const mockChunkSummarizer: any = {
            summarizeText: async (text: string, question: string) => {
                summarizeTextCalled = true;
                assert.ok(text.length > 500);
                assert.ok(question.includes('YouTube video'));
                return '**Chunked** summary result';
            },
        };
        const mockYt: YouTubeServiceLike = {
            getVideoMetadata: async () => ({ videoId: ID, title: 'Long Video', channelTitle: 'Long Channel' }),
            getTranscript: async () => [
                { start: 0, duration: 60, text: 'word '.repeat(200) },
            ],
        };

        const smallCfg = makeMockConfig({
            openai: {
                baseUrl: 'http://localhost:1234/v1',
                model: 'small-model',
                maxContextSize: 100, // 250 char budget
            },
        });
        const summarizer = new YouTubeSummarizer(mockOpenAIProvider, mockChunkSummarizer, smallCfg, mockYt);
        const result = await summarizer.summarizeVideo(makeVideoRef(ID));

        assert.strictEqual(result.method, 'transcript');
        assert.strictEqual(summarizeTextCalled, true, 'Should delegate long transcript to Summarizer.summarizeText');
        assert.strictEqual(chatCalled, false);
        assert.strictEqual(result.summary, '*Chunked* summary result');
        console.log('PASSED: OpenAI provider skips fileData and chunks via Summarizer.summarizeText');
    }

    // 7. Tier 3 metadata-only fallback
    {
        const mockOpenAIProvider: LLMProvider = {
            name: () => 'openai',
            countTokens: async () => 10,
            chat: async (question): Promise<LLMResult> => {
                assert.ok(typeof question === 'string' && question.includes('ONLY on the metadata below'));
                return { text: 'Overview based on description.' };
            },
        };
        const mockYt: YouTubeServiceLike = {
            getVideoMetadata: async () => ({
                videoId: ID,
                title: 'Captionless Video',
                channelTitle: 'Silent Creator',
                description: 'A video with no captions.',
            }),
            getTranscript: async () => [],
        };

        const summarizer = new YouTubeSummarizer(mockOpenAIProvider, undefined, makeMockConfig(), mockYt);
        const result = await summarizer.summarizeVideo(makeVideoRef(ID));

        assert.strictEqual(result.method, 'metadata-only');
        assert.ok(result.summary.includes('Overview based on description.'));
        assert.ok(result.summary.includes('transcript was unavailable'));
        console.log('PASSED: Tier 3 metadata-only fallback with disclaimer');
    }

    // 8. Complete failure returns graceful error result without throwing
    {
        const mockProvider: LLMProvider = {
            name: () => 'gemini',
            countTokens: async () => 10,
            chat: async () => {
                throw new Error('Private video');
            },
        };
        const mockYt: YouTubeServiceLike = {
            getVideoMetadata: async () => null,
            getTranscript: async () => {
                throw new Error('No captions');
            },
        };

        const summarizer = new YouTubeSummarizer(mockProvider, undefined, makeMockConfig(), mockYt);
        const result = await summarizer.summarizeVideo(makeVideoRef(ID));

        assert.strictEqual(result.method, 'error');
        assert.ok(result.summary.includes('Unable to summarize'));
        console.log('PASSED: Graceful error result on complete failure');
    }

    // 9. Multi-video capping and truncation notice
    {
        const mockProvider: LLMProvider = {
            name: () => 'openai',
            countTokens: async () => 10,
            chat: async () => ({ text: 'Video summary body.' }),
        };
        const mockYt: YouTubeServiceLike = {
            getVideoMetadata: async (videoId) => ({ videoId, title: `Title ${videoId}`, channelTitle: 'Chan' }),
            getTranscript: async () => [{ start: 0, duration: 5, text: 'Hello' }],
        };
        const cfg = makeMockConfig({ youtube: { autoSummarize: true, maxVideosPerMessage: 2 } });
        const summarizer = new YouTubeSummarizer(mockProvider, undefined, cfg, mockYt);

        const videos = [
            makeVideoRef('aaaaaaaaaaa'),
            makeVideoRef('bbbbbbbbbbb'),
            makeVideoRef('ccccccccccc'),
            makeVideoRef('ddddddddddd'),
        ];
        const multi = await summarizer.summarizeVideos(videos);

        assert.strictEqual(multi.results.length, 2);
        assert.strictEqual(multi.truncatedCount, 2);
        assert.ok(multi.formattedText.includes('Title aaaaaaaaaaa'));
        assert.ok(multi.formattedText.includes('Title bbbbbbbbbbb'));
        assert.ok(!multi.formattedText.includes('Title ccccccccccc'));
        assert.ok(multi.formattedText.includes('────────────────────'));
        assert.ok(multi.formattedText.includes('Summarized the first 2 of 4 YouTube links in this message.'));
        console.log('PASSED: Multi-video capping, divider formatting, and truncation notice');
    }

    console.log('\nALL YOUTUBE SUMMARIZER TESTS PASSED!');
}

runTests().catch((err) => {
    console.error('Test Suite Failed:', err);
    process.exit(1);
});
