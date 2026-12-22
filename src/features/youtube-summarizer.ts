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

import { Part } from '@google/generative-ai';
import { Config, config } from '../config';
import { LLMProvider } from './llm/providers/types';
import { Summarizer } from './summarizer';
import {
    YouTubeService,
    YouTubeTranscriptItem,
    YouTubeVideoMetadata,
    YouTubeVideoRef,
} from './tools/youtube';
import { markdownToSlack } from './utils';

export interface VideoSummaryResult {
    videoId: string;
    canonicalUrl: string;
    title?: string;
    channelTitle?: string;
    summary: string;
    method: 'gemini-video' | 'transcript' | 'metadata-only' | 'error';
}

export interface MultiVideoSummaryResult {
    formattedText: string;
    results: VideoSummaryResult[];
    truncatedCount: number;
}

export interface YouTubeServiceLike {
    getVideoMetadata(videoId: string): Promise<YouTubeVideoMetadata | null>;
    getTranscript(videoId: string, lang?: string): Promise<YouTubeTranscriptItem[]>;
}

export const YOUTUBE_SUMMARY_SYSTEM_PROMPT = `You are GemBot, summarizing a YouTube video for a Slack channel.
Produce a clear, objective, concise summary formatted strictly in Slack mrkdwn:
• Start with a 2–3 sentence high-level overview of the video.
• Follow with 3–5 concise bulleted key takeaways using "•" bullets.
• Use Slack mrkdwn syntax only: *bold*, _italic_, "•" bullets. Do NOT use **bold**, # headers, or Markdown links.
• Do NOT repeat the video title as a heading (it is already shown above your summary).
• Never output <DO_NOT_RESPOND>.`;

const VIDEO_DIVIDER = '\n\n────────────────────\n\n';
const METADATA_ONLY_NOTE = "_Note: Video transcript was unavailable; this summary is based on the video's title and description._";

function formatTimestamp(seconds: number): string {
    const total = Math.max(0, Math.floor(seconds));
    const hrs = Math.floor(total / 3600);
    const mins = Math.floor((total % 3600) / 60);
    const secs = total % 60;
    const pad = (n: number) => n.toString().padStart(2, '0');
    return hrs > 0 ? `[${hrs}:${pad(mins)}:${pad(secs)}]` : `[${pad(mins)}:${pad(secs)}]`;
}

function formatTranscriptForPrompt(items: YouTubeTranscriptItem[]): string {
    const lines: string[] = [];
    let currentBucket: string[] = [];
    let lastMarkerTime = -Infinity;

    for (const item of items) {
        const text = item.text?.trim();
        if (!text) continue;

        if (lastMarkerTime === -Infinity || item.start - lastMarkerTime >= 60) {
            if (currentBucket.length > 0) {
                lines.push(currentBucket.join(' '));
                currentBucket = [];
            }
            lines.push(formatTimestamp(item.start));
            lastMarkerTime = item.start;
        }
        currentBucket.push(text);
    }

    if (currentBucket.length > 0) {
        lines.push(currentBucket.join(' '));
    }

    return lines.join('\n').trim();
}

function buildGeminiVideoPrompt(video: YouTubeVideoRef, metadata: YouTubeVideoMetadata | null): string {
    const lines = [
        'Watch and listen to this YouTube video and provide a concise Slack mrkdwn summary (2–3 sentence overview followed by 3–5 concise "•" key takeaways).',
        `URL: ${video.canonicalUrl}`,
    ];
    if (metadata?.title) {
        lines.push(`Title: ${metadata.title}`);
    }
    if (metadata?.channelTitle) {
        lines.push(`Channel: ${metadata.channelTitle}`);
    }
    return lines.join('\n');
}

function buildTranscriptPrompt(
    video: YouTubeVideoRef,
    metadata: YouTubeVideoMetadata | null,
    transcriptText: string
): string {
    const lines = [
        'Summarize the following YouTube video transcript in Slack mrkdwn (2–3 sentence overview followed by 3–5 concise "•" key takeaways).',
        `URL: ${video.canonicalUrl}`,
    ];
    if (metadata?.title) {
        lines.push(`Title: ${metadata.title}`);
    }
    if (metadata?.channelTitle) {
        lines.push(`Channel: ${metadata.channelTitle}`);
    }
    lines.push('', 'Transcript:', transcriptText);
    return lines.join('\n');
}

function buildMetadataPrompt(video: YouTubeVideoRef, metadata: YouTubeVideoMetadata): string {
    const lines = [
        'The video transcript could not be retrieved. Based ONLY on the metadata below, provide a brief Slack mrkdwn summary of what this video appears to cover. Do NOT fabricate specific claims, quotes, or details that are not present in the metadata.',
        `URL: ${video.canonicalUrl}`,
    ];
    if (metadata.title) {
        lines.push(`Title: ${metadata.title}`);
    }
    if (metadata.channelTitle) {
        lines.push(`Channel: ${metadata.channelTitle}`);
    }
    if (metadata.description) {
        lines.push(`Description:\n${metadata.description.slice(0, 4000)}`);
    }
    return lines.join('\n');
}

export class YouTubeSummarizer {
    constructor(
        private provider: LLMProvider,
        private summarizer?: Summarizer,
        private cfg: Config = config,
        private youtubeService: YouTubeServiceLike = YouTubeService
    ) {}

    public async summarizeVideo(video: YouTubeVideoRef): Promise<VideoSummaryResult> {
        let metadata: YouTubeVideoMetadata | null = null;
        try {
            metadata = await this.youtubeService.getVideoMetadata(video.videoId);
        } catch (err) {
            console.warn(`[YouTubeSummarizer] Metadata fetch failed for ${video.videoId}:`, err);
            metadata = null;
        }

        // Tier 1: Native Gemini multimodal YouTube URL understanding
        if (this.provider.name() === 'gemini') {
            try {
                const parts: Part[] = [
                    {
                        fileData: {
                            fileUri: video.canonicalUrl,
                            mimeType: 'video/mp4',
                        },
                    },
                    {
                        text: buildGeminiVideoPrompt(video, metadata),
                    },
                ];

                const result = await this.provider.chat(parts, {
                    systemPrompt: YOUTUBE_SUMMARY_SYSTEM_PROMPT,
                });

                const summaryText = result?.text?.trim();
                if (summaryText) {
                    return {
                        videoId: video.videoId,
                        canonicalUrl: video.canonicalUrl,
                        title: metadata?.title,
                        channelTitle: metadata?.channelTitle,
                        summary: markdownToSlack(summaryText),
                        method: 'gemini-video',
                    };
                }
            } catch (err) {
                console.warn(`[YouTubeSummarizer] Tier 1 Gemini video summarization failed for ${video.videoId}, falling back to transcript:`, err);
            }
        }

        // Tier 2: Caption transcript summarization
        let transcriptItems: YouTubeTranscriptItem[] = [];
        try {
            transcriptItems = await this.youtubeService.getTranscript(video.videoId);
        } catch (err) {
            console.warn(`[YouTubeSummarizer] Transcript fetch failed for ${video.videoId}:`, err);
            transcriptItems = [];
        }

        if (transcriptItems.length > 0) {
            try {
                let transcriptText = formatTranscriptForPrompt(transcriptItems);
                const maxChars =
                    this.provider.name() === 'gemini'
                        ? 100000
                        : Math.floor((this.cfg.openai?.maxContextSize || 4096) * 2.5);

                if (transcriptText.length > maxChars) {
                    if (this.provider.name() !== 'gemini' && this.summarizer) {
                        const rawSummary = await this.summarizer.summarizeText(
                            transcriptText,
                            'Provide a concise summary and 3-5 key takeaways of this YouTube video in Slack mrkdwn format.'
                        );
                        if (rawSummary && rawSummary.trim()) {
                            return {
                                videoId: video.videoId,
                                canonicalUrl: video.canonicalUrl,
                                title: metadata?.title,
                                channelTitle: metadata?.channelTitle,
                                summary: markdownToSlack(rawSummary.trim()),
                                method: 'transcript',
                            };
                        }
                    } else {
                        transcriptText = `${transcriptText.slice(0, maxChars)}\n[Transcript truncated]`;
                    }
                }

                const transcriptPrompt = buildTranscriptPrompt(video, metadata, transcriptText);
                const result = await this.provider.chat(transcriptPrompt, {
                    systemPrompt: YOUTUBE_SUMMARY_SYSTEM_PROMPT,
                });

                const summaryText = result?.text?.trim();
                if (summaryText) {
                    return {
                        videoId: video.videoId,
                        canonicalUrl: video.canonicalUrl,
                        title: metadata?.title,
                        channelTitle: metadata?.channelTitle,
                        summary: markdownToSlack(summaryText),
                        method: 'transcript',
                    };
                }
            } catch (err) {
                console.warn(`[YouTubeSummarizer] Tier 2 transcript summarization failed for ${video.videoId}:`, err);
            }
        }

        // Tier 3: Metadata-only fallback
        if (metadata && (metadata.title || metadata.description)) {
            try {
                const metadataPrompt = buildMetadataPrompt(video, metadata);
                const result = await this.provider.chat(metadataPrompt, {
                    systemPrompt: YOUTUBE_SUMMARY_SYSTEM_PROMPT,
                });

                const summaryText = result?.text?.trim();
                if (summaryText) {
                    return {
                        videoId: video.videoId,
                        canonicalUrl: video.canonicalUrl,
                        title: metadata.title,
                        channelTitle: metadata.channelTitle,
                        summary: `${markdownToSlack(summaryText)}\n${METADATA_ONLY_NOTE}`,
                        method: 'metadata-only',
                    };
                }
            } catch (err) {
                console.warn(`[YouTubeSummarizer] Tier 3 metadata-only summarization failed for ${video.videoId}:`, err);
            }
        }

        return {
            videoId: video.videoId,
            canonicalUrl: video.canonicalUrl,
            title: metadata?.title,
            channelTitle: metadata?.channelTitle,
            summary: 'Unable to summarize this video (it may be private, deleted, age-restricted, or unavailable).',
            method: 'error',
        };
    }

    public async summarizeVideos(videos: YouTubeVideoRef[]): Promise<MultiVideoSummaryResult> {
        const maxVideos = Math.max(1, this.cfg.youtube?.maxVideosPerMessage ?? 3);
        const toProcess = videos.slice(0, maxVideos);
        const truncatedCount = Math.max(0, videos.length - toProcess.length);

        const results: VideoSummaryResult[] = [];
        for (const video of toProcess) {
            const result = await this.summarizeVideo(video);
            results.push(result);
        }

        const blocks = results.map((r) => {
            if (r.method === 'error') {
                return `⚠️ *YouTube Summary Unavailable* (<${r.canonicalUrl}|Link>): ${r.summary}`;
            }
            if (r.title) {
                const channelSuffix = r.channelTitle ? ` — _${r.channelTitle}_` : '';
                return `🎬 *<${r.canonicalUrl}|${r.title}>*${channelSuffix}\n${r.summary}`;
            }
            return `🎬 *YouTube Summary* (<${r.canonicalUrl}|Watch>)\n${r.summary}`;
        });

        let formattedText = blocks.join(VIDEO_DIVIDER);
        if (truncatedCount > 0) {
            formattedText += `\n\n_Summarized the first ${toProcess.length} of ${videos.length} YouTube links in this message._`;
        }

        return {
            formattedText,
            results,
            truncatedCount,
        };
    }
}
