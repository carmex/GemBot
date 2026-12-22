import fetch, { RequestInit, Response } from 'node-fetch';
import { config } from '../../config';
import { extractUrls } from '../utils';

export interface YouTubeSearchResult {
    videoId: string;
    title: string;
    description: string;
    channelTitle: string;
    publishedAt: string;
    thumbnails: any;
}

export interface YouTubeTranscriptItem {
    text: string;
    start: number;
    duration: number;
}

export interface YouTubeVideoRef {
    videoId: string;
    url: string;
    canonicalUrl: string;
}

export interface YouTubeVideoMetadata {
    videoId: string;
    title: string;
    channelTitle?: string;
    description?: string;
    publishedAt?: string;
    duration?: string;
    viewCount?: string;
}

const YOUTUBE_VIDEO_ID_REGEX = /^[a-zA-Z0-9_-]{11}$/;
const BROWSER_USER_AGENT = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/121.0.0.0 Safari/537.36';

/**
 * Extracts and validates an 11-character YouTube video ID from a URL.
 * Unescapes Slack HTML entities (e.g. `&amp;`) before parsing.
 */
export function extractYouTubeVideoId(rawUrl: string): string | null {
    if (!rawUrl || typeof rawUrl !== 'string') {
        return null;
    }

    const cleaned = rawUrl.trim().replace(/&amp;/g, '&');
    let parsed: URL;
    try {
        parsed = new URL(cleaned);
    } catch {
        return null;
    }

    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
        return null;
    }

    const hostname = parsed.hostname.toLowerCase();
    const segments = parsed.pathname.split('/').filter(Boolean);
    let candidate: string | null = null;

    if (hostname === 'youtu.be') {
        candidate = segments[0] || null;
    } else if (
        hostname === 'youtube.com' ||
        hostname.endsWith('.youtube.com') ||
        hostname === 'youtube-nocookie.com' ||
        hostname.endsWith('.youtube-nocookie.com')
    ) {
        if (segments[0] === 'watch') {
            candidate = parsed.searchParams.get('v');
        } else if (
            segments.length >= 2 &&
            ['shorts', 'live', 'embed', 'v'].includes(segments[0])
        ) {
            candidate = segments[1];
        } else {
            return null;
        }
    } else {
        return null;
    }

    if (!candidate || !YOUTUBE_VIDEO_ID_REGEX.test(candidate)) {
        return null;
    }

    return candidate;
}

/**
 * Returns true if the given URL points to a valid YouTube video.
 */
export function isYouTubeUrl(url: string): boolean {
    return extractYouTubeVideoId(url) !== null;
}

/**
 * Extracts all unique YouTube video references from a Slack or plain-text message,
 * preserving first-seen order and deduplicating by video ID.
 */
export function extractYouTubeVideos(text: string): YouTubeVideoRef[] {
    if (!text) {
        return [];
    }

    const urls = extractUrls(text);
    const seen = new Set<string>();
    const videos: YouTubeVideoRef[] = [];

    for (const rawUrl of urls) {
        const cleanedUrl = rawUrl.trim().replace(/&amp;/g, '&').replace(/[.,;)!]+$/, '');
        const videoId = extractYouTubeVideoId(cleanedUrl);
        if (!videoId || seen.has(videoId)) {
            continue;
        }
        seen.add(videoId);
        videos.push({
            videoId,
            url: cleanedUrl,
            canonicalUrl: `https://www.youtube.com/watch?v=${videoId}`,
        });
    }

    return videos;
}

function decodeHtmlEntities(input: string): string {
    return input
        .replace(/&#x([0-9a-fA-F]+);/g, (_, hex) => {
            const code = parseInt(hex, 16);
            return Number.isNaN(code) ? _ : String.fromCodePoint(code);
        })
        .replace(/&#(\d+);/g, (_, dec) => {
            const code = parseInt(dec, 10);
            return Number.isNaN(code) ? _ : String.fromCodePoint(code);
        })
        .replace(/&amp;/g, '&')
        .replace(/&lt;/g, '<')
        .replace(/&gt;/g, '>')
        .replace(/&quot;/g, '"')
        .replace(/&apos;/g, "'")
        .replace(/&nbsp;/g, ' ')
        .replace(/\s+/g, ' ')
        .trim();
}

/**
 * Parses YouTube transcript XML in either standard `<transcript><text ...>` format
 * or `srv3` `<timedtext><p ...><s>...</s></p></timedtext>` format.
 */
export function parseTranscriptXml(body: string): YouTubeTranscriptItem[] {
    if (!body || body.trim() === '') {
        return [];
    }

    const items: YouTubeTranscriptItem[] = [];

    // 1. Standard XML format: <text start="0.0" dur="3.5">...</text>
    const standardRegex = /<text\b[^>]*start="([\d.]+)"(?:[^>]*dur="([\d.]+)")?[^>]*>([\s\S]*?)<\/text>/g;
    let match: RegExpExecArray | null;
    while ((match = standardRegex.exec(body)) !== null) {
        const start = parseFloat(match[1]);
        const duration = match[2] ? parseFloat(match[2]) : 0;
        const text = decodeHtmlEntities(match[3].replace(/<[^>]+>/g, ' '));
        if (text) {
            items.push({ text, start, duration });
        }
    }

    if (items.length > 0) {
        return items;
    }

    // 2. srv3 XML format: <p t="1000" d="2500"><s>Hello</s> <s>world</s></p>
    const srv3Regex = /<p\b[^>]*\bt="(\d+)"(?:[^>]*\bd="(\d+)")?[^>]*>([\s\S]*?)<\/p>/g;
    while ((match = srv3Regex.exec(body)) !== null) {
        const start = parseInt(match[1], 10) / 1000;
        const duration = match[2] ? parseInt(match[2], 10) / 1000 : 0;
        const text = decodeHtmlEntities(match[3].replace(/<[^>]+>/g, ' '));
        if (text) {
            items.push({ text, start, duration });
        }
    }

    return items;
}

async function fetchWithTimeout(url: string, options: RequestInit = {}, timeoutMs: number = 8000): Promise<Response> {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), timeoutMs);
    try {
        return await fetch(url, {
            ...options,
            signal: controller.signal,
        });
    } finally {
        clearTimeout(timeout);
    }
}

/**
 * Service for native YouTube operations bypassing broken MCP servers
 */
export class YouTubeService {
    private static getApiKey(): string | undefined {
        return config.youtube?.apiKey || config.search.googleApiKey || process.env.YOUTUBE_API_KEY;
    }

    /**
     * Search for videos on YouTube using the Data API v3
     */
    static async searchVideos(query: string, maxResults: number = 5): Promise<YouTubeSearchResult[]> {
        const apiKey = this.getApiKey();
        if (!apiKey) {
            throw new Error('YouTube API key (YOUTUBE_API_KEY / GOOGLE_API_KEY) is not configured.');
        }

        const url = `https://www.googleapis.com/youtube/v3/search?part=snippet&q=${encodeURIComponent(query)}&maxResults=${maxResults}&type=video&key=${apiKey}`;

        const response = await fetch(url);
        if (!response.ok) {
            const error: any = await response.json();
            throw new Error(`YouTube Search API error: ${error.error?.message || response.statusText}`);
        }

        const data: any = await response.json();
        return (data.items || []).map((item: any) => ({
            videoId: item.id.videoId,
            title: item.snippet.title,
            description: item.snippet.description,
            channelTitle: item.snippet.channelTitle,
            publishedAt: item.snippet.publishedAt,
            thumbnails: item.snippet.thumbnails
        }));
    }

    /**
     * Get detailed information about a YouTube video
     */
    static async getVideo(videoId: string): Promise<any> {
        const apiKey = this.getApiKey();
        if (!apiKey) {
            throw new Error('YouTube API key (YOUTUBE_API_KEY / GOOGLE_API_KEY) is not configured.');
        }

        const url = `https://www.googleapis.com/youtube/v3/videos?part=snippet,contentDetails,statistics&id=${videoId}&key=${apiKey}`;

        const response = await fetch(url);
        if (!response.ok) {
            const error: any = await response.json();
            throw new Error(`YouTube Videos API error: ${error.error?.message || response.statusText}`);
        }

        const data: any = await response.json();
        if (!data.items || data.items.length === 0) {
            throw new Error(`Video not found: ${videoId}`);
        }

        return data.items[0];
    }

    /**
     * Fetches basic/detailed metadata for a video using YouTube Data API v3 when configured,
     * falling back to YouTube's keyless oEmbed endpoint.
     */
    static async getVideoMetadata(videoId: string): Promise<YouTubeVideoMetadata | null> {
        const apiKey = this.getApiKey();
        if (apiKey) {
            try {
                const item = await this.getVideo(videoId);
                const title = item?.snippet?.title || '';
                const description = item?.snippet?.description;
                if (title || description) {
                    return {
                        videoId,
                        title,
                        channelTitle: item?.snippet?.channelTitle,
                        description,
                        publishedAt: item?.snippet?.publishedAt,
                        duration: item?.contentDetails?.duration,
                        viewCount: item?.statistics?.viewCount,
                    };
                }
            } catch (error) {
                console.warn(`[YouTube] Data API metadata lookup failed for ${videoId}, falling back to oEmbed:`, error);
            }
        }

        try {
            const oembedUrl = `https://www.youtube.com/oembed?url=${encodeURIComponent(`https://www.youtube.com/watch?v=${videoId}`)}&format=json`;
            const response = await fetchWithTimeout(oembedUrl, {
                headers: {
                    'User-Agent': BROWSER_USER_AGENT,
                },
            }, 5000);

            if (response.ok) {
                const data: any = await response.json();
                if (data?.title) {
                    return {
                        videoId,
                        title: data.title,
                        channelTitle: data.author_name,
                    };
                }
            }
        } catch (error) {
            console.warn(`[YouTube] oEmbed metadata lookup failed for ${videoId}:`, error);
        }

        return null;
    }

    /**
     * Get the transcript of a YouTube video using the Innertube player API
     * with an HTML watch-page scrape fallback.
     */
    static async getTranscript(videoId: string, lang: string = 'en'): Promise<YouTubeTranscriptItem[]> {
        try {
            let renderer: any = null;

            // Strategy 1: Innertube Player API (ANDROID client)
            try {
                const innertubeResponse = await fetchWithTimeout(
                    'https://www.youtube.com/youtubei/v1/player?prettyPrint=false',
                    {
                        method: 'POST',
                        headers: {
                            'Content-Type': 'application/json',
                            'User-Agent': BROWSER_USER_AGENT,
                        },
                        body: JSON.stringify({
                            videoId,
                            context: {
                                client: {
                                    clientName: 'ANDROID',
                                    clientVersion: '20.10.38',
                                    hl: lang,
                                },
                            },
                        }),
                    },
                    8000
                );

                if (innertubeResponse.ok) {
                    const data: any = await innertubeResponse.json();
                    const candidate = data?.captions?.playerCaptionsTracklistRenderer;
                    if (candidate?.captionTracks && candidate.captionTracks.length > 0) {
                        renderer = candidate;
                    }
                }
            } catch (err) {
                console.warn(`[YouTube] Innertube player API failed for ${videoId}, falling back to HTML scrape:`, err);
            }

            // Strategy 2: HTML watch page scrape fallback
            if (!renderer || !renderer.captionTracks || renderer.captionTracks.length === 0) {
                const videoUrl = `https://www.youtube.com/watch?v=${videoId}`;
                const response = await fetchWithTimeout(
                    videoUrl,
                    {
                        headers: {
                            'User-Agent': BROWSER_USER_AGENT,
                            'Accept-Language': `${lang},en;q=0.9`,
                            'Cookie': 'CONSENT=YES+cb',
                        },
                    },
                    8000
                );
                const html = await response.text();

                let playerResponse: any;
                const playerResponseMatch = html.match(/ytInitialPlayerResponse\s*=\s*({[\s\S]+?})\s*;\s*(?:var\s+meta|<\/script|\n)/);

                if (playerResponseMatch) {
                    playerResponse = JSON.parse(playerResponseMatch[1]);
                } else {
                    const captionsMatch = html.match(/"captions":\s*({[\s\S]+?}),\s*"videoDetails"/);
                    if (captionsMatch) {
                        playerResponse = { captions: JSON.parse(captionsMatch[1]) };
                    }
                }

                renderer = playerResponse?.captions?.playerCaptionsTracklistRenderer;
            }

            if (!renderer || !renderer.captionTracks || renderer.captionTracks.length === 0) {
                throw new Error('Could not find captions in YouTube response. Transcripts might be disabled for this video.');
            }

            return await this.fetchTranscriptFromRenderer(renderer, lang);
        } catch (error) {
            throw new Error(`Failed to get transcript: ${error instanceof Error ? error.message : String(error)}`);
        }
    }

    private static selectBestTrack(tracks: any[], targetLang: string): any {
        return (
            tracks.find((t: any) => t.languageCode === targetLang) ||
            tracks.find((t: any) => typeof t.languageCode === 'string' && t.languageCode.startsWith(`${targetLang}-`)) ||
            tracks.find((t: any) => t.languageCode === 'en' || (typeof t.languageCode === 'string' && t.languageCode.startsWith('en-'))) ||
            tracks[0]
        );
    }

    private static async fetchTranscriptFromRenderer(renderer: any, targetLang: string): Promise<YouTubeTranscriptItem[]> {
        if (!renderer || !renderer.captionTracks || renderer.captionTracks.length === 0) {
            throw new Error('No caption tracks found for this video.');
        }

        const track = this.selectBestTrack(renderer.captionTracks, targetLang);
        if (!track?.baseUrl) {
            throw new Error('Selected caption track is missing baseUrl.');
        }

        const headers = {
            'Referer': 'https://www.youtube.com/',
            'User-Agent': BROWSER_USER_AGENT,
        };

        const transcriptResponse = await fetchWithTimeout(track.baseUrl, { headers }, 8000);
        if (!transcriptResponse.ok) {
            throw new Error(`Failed to fetch transcript data: ${transcriptResponse.statusText}`);
        }

        const body = await transcriptResponse.text();
        let items = parseTranscriptXml(body);

        if (items.length === 0) {
            const srv3Url = `${track.baseUrl}${track.baseUrl.includes('?') ? '&' : '?'}fmt=srv3`;
            const srv3Response = await fetchWithTimeout(srv3Url, { headers }, 8000);
            if (srv3Response.ok) {
                const srv3Body = await srv3Response.text();
                items = parseTranscriptXml(srv3Body);
            }
        }

        if (items.length === 0) {
            console.warn(`[YouTube] Empty or unparseable transcript body for ${track.baseUrl}`);
        }

        return items;
    }
}
