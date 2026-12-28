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

import fetch, { Response } from 'node-fetch';

export const WIKIPEDIA_SUMMARY_BASE_URL = 'https://en.wikipedia.org/api/rest_v1/page/summary';
export const WIKIPEDIA_ACTION_API_URL = 'https://en.wikipedia.org/w/api.php';
export const DEFAULT_WIKIPEDIA_USER_AGENT = 'GemBot/1.0 (https://github.com/carmex/GemBot; carmex@gmail.com)';
export const DEFAULT_TIMEOUT_MS = 8000;
export const MAX_BLURB_LENGTH = 1500;

export interface WikipediaArticle {
    title: string;
    url: string;
    extract: string;
    description?: string;
    type?: string; // e.g. 'standard' | 'disambiguation' | 'no-extract'
}

export type WikipediaLookupResult =
    | { status: 'found'; article: WikipediaArticle }
    | { status: 'not_found'; searchTerm: string }
    | { status: 'error'; searchTerm: string; fallbackUrl: string; errorMessage: string };

export interface WikipediaFetchOptions {
    userAgent?: string;
    timeoutMs?: number;
    fetchFn?: typeof fetch;
}

interface ResolvedFetchOptions {
    userAgent: string;
    timeoutMs: number;
    fetchFn: typeof fetch;
}

interface WikipediaSummaryApiResponse {
    type?: string;
    title?: string;
    description?: string;
    extract?: string;
    content_urls?: {
        desktop?: {
            page?: string;
        };
    };
}

interface WikipediaSearchApiResponse {
    query?: {
        search?: Array<{
            title?: string;
        }>;
    };
}

/**
 * Builds a canonical English Wikipedia article URL from a title or search term.
 */
export function buildWikipediaUrl(title: string): string {
    const normalized = title.trim().replace(/\s+/g, '_');
    return `https://en.wikipedia.org/wiki/${encodeURIComponent(normalized)}`;
}

/**
 * Escapes characters with special meaning in Slack mrkdwn.
 */
export function escapeSlackText(text: string): string {
    return text
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;');
}

/**
 * Normalizes line breaks and cleanly truncates long blurbs to fit within maxLength.
 */
export function truncateBlurb(text: string, maxLength: number = MAX_BLURB_LENGTH): string {
    const normalized = text
        .replace(/\r\n/g, '\n')
        .replace(/\n{3,}/g, '\n\n')
        .trim();

    if (normalized.length <= maxLength) {
        return normalized;
    }

    if (maxLength <= 1) {
        return '…'.slice(0, Math.max(0, maxLength));
    }

    const slice = normalized.slice(0, maxLength - 1);
    const minSentenceLength = Math.floor(maxLength * 0.6);

    const lastSentenceEnd = Math.max(
        slice.lastIndexOf('. '),
        slice.lastIndexOf('! '),
        slice.lastIndexOf('? '),
        slice.lastIndexOf('.\n'),
        slice.lastIndexOf('!\n'),
        slice.lastIndexOf('?\n')
    );

    if (lastSentenceEnd !== -1 && lastSentenceEnd + 1 >= minSentenceLength) {
        const sentenceText = slice.slice(0, lastSentenceEnd + 1).trimEnd();
        return `${sentenceText} …`;
    }

    let truncated: string;
    if (/\s/.test(normalized.charAt(maxLength - 1))) {
        truncated = slice;
    } else {
        const lastWhitespace = Math.max(
            slice.lastIndexOf(' '),
            slice.lastIndexOf('\n'),
            slice.lastIndexOf('\t')
        );
        truncated = lastWhitespace > 0 ? slice.slice(0, lastWhitespace) : slice;
    }

    truncated = truncated.replace(/[\s,;:\-–—]+$/, '');
    return `${truncated}…`;
}

async function fetchWithTimeout(
    url: string,
    userAgent: string,
    timeoutMs: number,
    fetchFn: typeof fetch
): Promise<Response> {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), timeoutMs);
    try {
        return await fetchFn(url, {
            headers: {
                'User-Agent': userAgent,
                'Accept': 'application/json',
            },
            signal: controller.signal,
        });
    } finally {
        clearTimeout(timeout);
    }
}

async function fetchSummaryByTitle(
    title: string,
    opts: ResolvedFetchOptions
): Promise<WikipediaArticle | null> {
    const slug = title.trim().replace(/\s+/g, '_');
    const url = `${WIKIPEDIA_SUMMARY_BASE_URL}/${encodeURIComponent(slug)}`;
    const response = await fetchWithTimeout(url, opts.userAgent, opts.timeoutMs, opts.fetchFn);

    if (response.status === 404) {
        return null;
    }

    if (!response.ok) {
        throw new Error(`Wikipedia summary API error: HTTP ${response.status}`);
    }

    const data = (await response.json()) as WikipediaSummaryApiResponse;
    const canonicalTitle = (data.title || title).trim();
    const canonicalUrl = data.content_urls?.desktop?.page || buildWikipediaUrl(canonicalTitle);
    const blurb = (data.extract || '').trim() || (data.description || '').trim();

    return {
        title: canonicalTitle,
        url: canonicalUrl,
        extract: blurb,
        description: data.description?.trim() || undefined,
        type: data.type,
    };
}

async function searchTopWikipediaTitle(
    searchTerm: string,
    opts: ResolvedFetchOptions
): Promise<string | null> {
    const url = `${WIKIPEDIA_ACTION_API_URL}?action=query&list=search&srsearch=${encodeURIComponent(searchTerm)}&srlimit=1&utf8=1&format=json`;
    const response = await fetchWithTimeout(url, opts.userAgent, opts.timeoutMs, opts.fetchFn);

    if (!response.ok) {
        throw new Error(`Wikipedia search API error: HTTP ${response.status}`);
    }

    const data = (await response.json()) as WikipediaSearchApiResponse;
    return data.query?.search?.[0]?.title?.trim() || null;
}

/**
 * Fetches a Wikipedia article summary by direct title lookup, falling back to
 * MediaWiki CirrusSearch on HTTP 404.
 */
export async function fetchWikipediaSummary(
    searchTerm: string,
    options?: WikipediaFetchOptions
): Promise<WikipediaLookupResult> {
    const trimmed = searchTerm.trim();
    if (!trimmed) {
        return { status: 'not_found', searchTerm: '' };
    }

    const resolvedOpts: ResolvedFetchOptions = {
        userAgent: options?.userAgent || DEFAULT_WIKIPEDIA_USER_AGENT,
        timeoutMs: options?.timeoutMs ?? DEFAULT_TIMEOUT_MS,
        fetchFn: options?.fetchFn || fetch,
    };

    try {
        // Attempt 1: Direct summary lookup
        const directArticle = await fetchSummaryByTitle(trimmed, resolvedOpts);
        if (directArticle) {
            return { status: 'found', article: directArticle };
        }

        // Attempt 2: MediaWiki search fallback on HTTP 404
        const matchedTitle = await searchTopWikipediaTitle(trimmed, resolvedOpts);
        if (!matchedTitle) {
            return { status: 'not_found', searchTerm: trimmed };
        }

        const matchedSlug = matchedTitle.replace(/\s+/g, '_');
        const originalSlug = trimmed.replace(/\s+/g, '_');
        if (matchedSlug === originalSlug) {
            return { status: 'not_found', searchTerm: trimmed };
        }

        const fallbackArticle = await fetchSummaryByTitle(matchedTitle, resolvedOpts);
        if (fallbackArticle) {
            return { status: 'found', article: fallbackArticle };
        }

        return { status: 'not_found', searchTerm: trimmed };
    } catch (err) {
        console.warn(`[Wikipedia] Failed to fetch summary for "${trimmed}":`, err);
        const errorMessage = err instanceof Error ? err.message : String(err);
        return {
            status: 'error',
            searchTerm: trimmed,
            fallbackUrl: buildWikipediaUrl(trimmed),
            errorMessage,
        };
    }
}

/**
 * Formats a Wikipedia lookup result into Slack mrkdwn.
 */
export function formatWikipediaMessage(result: WikipediaLookupResult): string {
    if (result.status === 'found') {
        const escapedTitle = escapeSlackText(result.article.title);
        const disambigSuffix = result.article.type === 'disambiguation' ? ' _(Disambiguation)_' : '';
        const blurb = result.article.extract
            ? escapeSlackText(truncateBlurb(result.article.extract))
            : '';

        if (blurb) {
            return `*${escapedTitle}*${disambigSuffix}\n${blurb}\n\n${result.article.url}`;
        }

        return `*${escapedTitle}*${disambigSuffix}\n${result.article.url}`;
    }

    if (result.status === 'not_found') {
        return `No Wikipedia article found for "${escapeSlackText(result.searchTerm)}".`;
    }

    return `Wikipedia entry for "${escapeSlackText(result.searchTerm)}": ${result.fallbackUrl}`;
}
