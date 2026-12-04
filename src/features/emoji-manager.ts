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

import sharp from 'sharp';

export const EMOJI_CONSTRAINTS = {
    MIN_NAME_LENGTH: 1,
    MAX_NAME_LENGTH: 100,
    NAME_REGEX: /^[a-z0-9_-]+$/,
    FETCH_TIMEOUT_MS: 15_000,
    MAX_DOWNLOAD_BYTES: 2 * 1024 * 1024,
    MIN_DIMENSION_PX: 16,
    MAX_DIMENSION_PX: 2048,
    MAX_ASPECT_RATIO: 1.5,
    MAX_ANIMATED_FRAMES: 50,
    SUPPORTED_INPUT_FORMATS: ['png', 'jpeg', 'gif', 'webp'] as const,
    SLACK_MAX_EMOJI_DIMENSION_PX: 128,
    SLACK_MAX_EMOJI_BYTES: 128 * 1024,
} as const;

export type SupportedInputFormat = (typeof EMOJI_CONSTRAINTS.SUPPORTED_INPUT_FORMATS)[number];
export type SlackEmojiFormat = 'png' | 'jpeg' | 'gif';

export type ParseEmojiArgsResult =
    | { ok: true; name: string; url: string }
    | { ok: false; error: string };

export interface FetchImageOptions {
    timeoutMs?: number;
    maxBytes?: number;
    allowPrivateUrls?: boolean;
    fetchImpl?: typeof fetch;
}

export type FetchImageResult =
    | { ok: true; buffer: Buffer; contentType: string }
    | { ok: false; error: string };

export type PreparedEmojiImageResult =
    | {
          ok: true;
          buffer: Buffer;
          format: SlackEmojiFormat;
          sourceFormat: SupportedInputFormat;
          mimeType: string;
          ext: string;
          width: number;
          height: number;
          isAnimated: boolean;
      }
    | { ok: false; error: string };

export interface EmojiCredentials {
    emojiUserToken?: string;
    emojiCookie?: string;
    workspaceUrl?: string;
    adminToken?: string;
}

export interface UploadCustomEmojiParams extends EmojiCredentials {
    name: string;
    imageBuffer: Buffer;
    mimeType: string;
    ext: string;
    sourceUrl?: string;
    sourceBufferLength?: number;
    sourceFormat?: SupportedInputFormat;
    client: any;
    fetchImpl?: typeof fetch;
    timeoutMs?: number;
}

export type UploadCustomEmojiResult =
    | { ok: true }
    | { ok: false; error: string; slackError?: string };

export const EMOJI_NOT_CONFIGURED_ERROR =
    'Custom emoji creation is not configured on this bot. Set `SLACK_EMOJI_USER_TOKEN` and `SLACK_EMOJI_COOKIE` in `.env` (see README.md for setup instructions).';

const BROWSER_USER_AGENT =
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36';

const REJECTED_CONTENT_TYPE_PREFIXES = ['text/', 'video/', 'audio/'];
const REJECTED_EXACT_CONTENT_TYPES = new Set([
    'application/json',
    'application/xml',
    'application/pdf',
    'application/xhtml+xml',
    'application/javascript',
    'application/x-javascript',
]);

let cachedWorkspaceUrl: string | null = null;

export function clearCachedWorkspaceUrl(): void {
    cachedWorkspaceUrl = null;
}

export function hasEmojiCredentials(creds: EmojiCredentials): boolean {
    return Boolean((creds.emojiUserToken && creds.emojiCookie) || creds.adminToken);
}

function isPrivateIpv4(ip: string): boolean {
    const match = ip.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
    if (!match) return false;
    const octets = match.slice(1).map((n) => parseInt(n, 10));
    if (octets.some((o) => Number.isNaN(o) || o < 0 || o > 255)) return false;

    const [a, b] = octets;
    if (a === 127) return true; // 127.0.0.0/8 loopback
    if (a === 10) return true; // 10.0.0.0/8 private
    if (a === 0) return true; // 0.0.0.0/8
    if (a === 192 && b === 168) return true; // 192.168.0.0/16 private
    if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12 private
    if (a === 169 && b === 254) return true; // 169.254.0.0/16 link-local / cloud metadata
    return false;
}

export function isPrivateOrLocalHost(hostname: string): boolean {
    if (!hostname) return true;

    let normalized = hostname.trim().toLowerCase();
    if (normalized.startsWith('[') && normalized.endsWith(']')) {
        normalized = normalized.slice(1, -1);
    }
    normalized = normalized.replace(/\.+$/, '');

    if (!normalized) return true;

    if (
        normalized === 'localhost' ||
        normalized.endsWith('.localhost') ||
        normalized.endsWith('.local') ||
        normalized === '0.0.0.0'
    ) {
        return true;
    }

    if (isPrivateIpv4(normalized)) {
        return true;
    }

    // IPv6 loopback / unspecified / ULA / link-local
    if (
        normalized === '::1' ||
        normalized === '::' ||
        normalized === '0:0:0:0:0:0:0:1' ||
        normalized === '0:0:0:0:0:0:0:0' ||
        /^f[cd][0-9a-f]{2}:/.test(normalized) ||
        /^fe[89ab][0-9a-f]:/.test(normalized)
    ) {
        return true;
    }

    // IPv4-mapped IPv6 in dotted form (e.g. ::ffff:127.0.0.1)
    const mappedDotted = normalized.match(/^::ffff:(\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3})$/);
    if (mappedDotted && isPrivateIpv4(mappedDotted[1])) {
        return true;
    }

    // IPv4-mapped IPv6 in normalized hex form (e.g. ::ffff:7f00:1 for 127.0.0.1)
    const mappedHex = normalized.match(/^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/);
    if (mappedHex) {
        const hi = parseInt(mappedHex[1], 16);
        const lo = parseInt(mappedHex[2], 16);
        const ipv4 = `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`;
        if (isPrivateIpv4(ipv4)) {
            return true;
        }
    }

    return false;
}

export function parseEmojiCommandArgs(
    rawArgs: string,
    options?: { allowPrivateUrls?: boolean }
): ParseEmojiArgsResult {
    const trimmed = (rawArgs || '').trim();
    if (!trimmed) {
        return { ok: false, error: 'Usage: `!emoji <name> <url>`' };
    }

    const tokens = trimmed.split(/\s+/);
    if (tokens.length !== 2) {
        return { ok: false, error: 'Usage: `!emoji <name> <url>`' };
    }

    const [rawName, rawUrl] = tokens;
    const name = rawName.replace(/^:+|:+$/g, '').toLowerCase();

    if (
        name.length < EMOJI_CONSTRAINTS.MIN_NAME_LENGTH ||
        name.length > EMOJI_CONSTRAINTS.MAX_NAME_LENGTH
    ) {
        return {
            ok: false,
            error: `Invalid emoji name. Emoji names must be between ${EMOJI_CONSTRAINTS.MIN_NAME_LENGTH} and ${EMOJI_CONSTRAINTS.MAX_NAME_LENGTH} characters using only lowercase letters (\`a-z\`), numbers (\`0-9\`), underscores (\`_\`), and hyphens (\`-\`).`,
        };
    }

    if (!EMOJI_CONSTRAINTS.NAME_REGEX.test(name)) {
        return {
            ok: false,
            error: `Invalid emoji name \`${rawName}\`. Emoji names may only contain lowercase letters (\`a-z\`), numbers (\`0-9\`), underscores (\`_\`), and hyphens (\`-\`).`,
        };
    }

    // Unwrap Slack's <url> or <url|label> link formatting
    let url = rawUrl;
    const slackLinkMatch = rawUrl.match(/^<([^>|]+)(?:\|[^>]+)?>$/);
    if (slackLinkMatch && slackLinkMatch[1]) {
        url = slackLinkMatch[1];
    }

    let parsedUrl: URL;
    try {
        parsedUrl = new URL(url);
    } catch {
        return {
            ok: false,
            error: `Invalid image URL \`${url}\`. Please provide a valid \`http://\` or \`https://\` URL.`,
        };
    }

    if (parsedUrl.protocol !== 'http:' && parsedUrl.protocol !== 'https:') {
        return {
            ok: false,
            error: `Unsupported URL protocol \`${parsedUrl.protocol}\`. Only \`http://\` and \`https://\` URLs are allowed.`,
        };
    }

    if (!options?.allowPrivateUrls && isPrivateOrLocalHost(parsedUrl.hostname)) {
        return {
            ok: false,
            error: 'Private or local network URLs are not allowed for `!emoji`.',
        };
    }

    return { ok: true, name, url };
}

function formatBytes(bytes: number): string {
    if (bytes >= 1024 * 1024) {
        return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
    }
    return `${(bytes / 1024).toFixed(1)} KB`;
}

function isRejectedContentType(contentType: string): boolean {
    if (!contentType) return false;
    const mediaType = contentType.split(';')[0].trim().toLowerCase();
    if (!mediaType) return false;
    if (REJECTED_EXACT_CONTENT_TYPES.has(mediaType)) {
        return true;
    }
    return REJECTED_CONTENT_TYPE_PREFIXES.some((prefix) => mediaType.startsWith(prefix));
}

export async function fetchImageBuffer(
    url: string,
    options?: FetchImageOptions
): Promise<FetchImageResult> {
    const timeoutMs = options?.timeoutMs ?? EMOJI_CONSTRAINTS.FETCH_TIMEOUT_MS;
    const maxBytes = options?.maxBytes ?? EMOJI_CONSTRAINTS.MAX_DOWNLOAD_BYTES;
    const allowPrivateUrls = options?.allowPrivateUrls ?? false;
    const fetchImpl = options?.fetchImpl ?? globalThis.fetch;

    let parsedUrl: URL;
    try {
        parsedUrl = new URL(url);
    } catch {
        return { ok: false, error: `Failed to fetch image from URL: Invalid URL \`${url}\`.` };
    }

    if (parsedUrl.protocol !== 'http:' && parsedUrl.protocol !== 'https:') {
        return {
            ok: false,
            error: `Failed to fetch image from URL: Unsupported protocol \`${parsedUrl.protocol}\`.`,
        };
    }

    if (!allowPrivateUrls && isPrivateOrLocalHost(parsedUrl.hostname)) {
        return {
            ok: false,
            error: 'Failed to fetch image from URL: Private or local network URLs are not allowed.',
        };
    }

    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), timeoutMs);

    try {
        const response = await fetchImpl(url, {
            headers: {
                'User-Agent': BROWSER_USER_AGENT,
                Accept: 'image/png,image/gif,image/jpeg,image/webp,image/*;q=0.8,*/*;q=0.5',
            },
            signal: controller.signal,
            redirect: 'follow',
        });

        // Guard against redirects to private/local hosts
        if (!allowPrivateUrls && response.url) {
            try {
                const finalUrl = new URL(response.url);
                if (isPrivateOrLocalHost(finalUrl.hostname)) {
                    await response.body?.cancel().catch(() => {});
                    return {
                        ok: false,
                        error: 'Failed to fetch image from URL: Redirect to a private or local network address is not allowed.',
                    };
                }
            } catch {
                // Ignore malformed response.url from custom mocks
            }
        }

        if (!response.ok) {
            await response.body?.cancel().catch(() => {});
            const statusPart = response.statusText
                ? `HTTP ${response.status} ${response.statusText}`
                : `HTTP ${response.status}`;
            return {
                ok: false,
                error: `Failed to fetch image from URL: ${statusPart}.`,
            };
        }

        const contentType = response.headers.get('content-type') || '';
        if (isRejectedContentType(contentType)) {
            await response.body?.cancel().catch(() => {});
            return {
                ok: false,
                error: `Failed to fetch image from URL: Expected an image, but received Content-Type \`${contentType}\`.`,
            };
        }

        const contentLengthHeader = response.headers.get('content-length');
        if (contentLengthHeader) {
            const declaredLength = parseInt(contentLengthHeader, 10);
            if (Number.isFinite(declaredLength) && declaredLength > maxBytes) {
                await response.body?.cancel().catch(() => {});
                return {
                    ok: false,
                    error: `Image file is too large (${formatBytes(declaredLength)}). Maximum allowed input size is ${formatBytes(maxBytes)}.`,
                };
            }
        }

        let buffer: Buffer;
        if (response.body && typeof response.body.getReader === 'function') {
            const reader = response.body.getReader();
            const chunks: Uint8Array[] = [];
            let totalBytes = 0;

            try {
                while (true) {
                    const { done, value } = await reader.read();
                    if (done) break;
                    if (value) {
                        totalBytes += value.byteLength;
                        if (totalBytes > maxBytes) {
                            await reader.cancel().catch(() => {});
                            return {
                                ok: false,
                                error: `Image file exceeds the maximum allowed input size of ${formatBytes(maxBytes)}.`,
                            };
                        }
                        chunks.push(value);
                    }
                }
            } finally {
                reader.releaseLock();
            }

            buffer = Buffer.concat(chunks.map((c) => Buffer.from(c)));
        } else {
            const arrayBuffer = await response.arrayBuffer();
            if (arrayBuffer.byteLength > maxBytes) {
                return {
                    ok: false,
                    error: `Image file is too large (${formatBytes(arrayBuffer.byteLength)}). Maximum allowed input size is ${formatBytes(maxBytes)}.`,
                };
            }
            buffer = Buffer.from(arrayBuffer);
        }

        if (buffer.length === 0) {
            return {
                ok: false,
                error: 'Failed to fetch image from URL: Response body was empty.',
            };
        }

        return { ok: true, buffer, contentType };
    } catch (error: any) {
        if (error?.name === 'AbortError') {
            const timeoutSec = Math.max(1, Math.round(timeoutMs / 1000));
            return {
                ok: false,
                error: `Failed to fetch image from URL: Request timed out after ${timeoutSec} seconds.`,
            };
        }
        const message = error instanceof Error ? error.message : String(error);
        return {
            ok: false,
            error: `Failed to fetch image from URL: ${message}`,
        };
    } finally {
        clearTimeout(timeoutId);
    }
}

function getFormatInfo(format: SlackEmojiFormat): { mimeType: string; ext: string } {
    switch (format) {
        case 'png':
            return { mimeType: 'image/png', ext: 'png' };
        case 'jpeg':
            return { mimeType: 'image/jpeg', ext: 'jpg' };
        case 'gif':
            return { mimeType: 'image/gif', ext: 'gif' };
    }
}

export async function validateAndPrepareEmojiImage(
    buffer: Buffer
): Promise<PreparedEmojiImageResult> {
    if (!buffer || buffer.length === 0) {
        return { ok: false, error: 'The fetched file is not a valid image.' };
    }

    let metadata: sharp.Metadata;
    try {
        metadata = await sharp(buffer, { animated: true }).metadata();
    } catch {
        return { ok: false, error: 'The fetched file is not a valid image.' };
    }

    const rawFormat = metadata.format;
    if (
        !rawFormat ||
        !(EMOJI_CONSTRAINTS.SUPPORTED_INPUT_FORMATS as readonly string[]).includes(rawFormat)
    ) {
        return {
            ok: false,
            error: `Unsupported image format (${rawFormat ?? 'unknown'}). Supported formats are PNG, JPEG, GIF, and WebP.`,
        };
    }

    const sourceFormat = rawFormat as SupportedInputFormat;
    const pages = metadata.pages ?? 1;
    const isAnimated = pages > 1;
    const width = metadata.width ?? 0;
    const frameHeight =
        isAnimated && metadata.pageHeight ? metadata.pageHeight : (metadata.height ?? 0);

    if (width <= 0 || frameHeight <= 0) {
        return { ok: false, error: 'The fetched file is not a valid image.' };
    }

    if (isAnimated && pages > EMOJI_CONSTRAINTS.MAX_ANIMATED_FRAMES) {
        return {
            ok: false,
            error: `Animated image has ${pages} frames, which exceeds Slack's maximum of ${EMOJI_CONSTRAINTS.MAX_ANIMATED_FRAMES} frames for custom emojis.`,
        };
    }

    if (
        width < EMOJI_CONSTRAINTS.MIN_DIMENSION_PX ||
        frameHeight < EMOJI_CONSTRAINTS.MIN_DIMENSION_PX
    ) {
        return {
            ok: false,
            error: `Image dimensions (${width}×${frameHeight}px) are too small for an emoji (minimum ${EMOJI_CONSTRAINTS.MIN_DIMENSION_PX}×${EMOJI_CONSTRAINTS.MIN_DIMENSION_PX}px).`,
        };
    }

    if (
        width > EMOJI_CONSTRAINTS.MAX_DIMENSION_PX ||
        frameHeight > EMOJI_CONSTRAINTS.MAX_DIMENSION_PX
    ) {
        return {
            ok: false,
            error: `Image dimensions (${width}×${frameHeight}px) are too large for an emoji (maximum ${EMOJI_CONSTRAINTS.MAX_DIMENSION_PX}×${EMOJI_CONSTRAINTS.MAX_DIMENSION_PX}px).`,
        };
    }

    const aspectRatio = Math.max(width / frameHeight, frameHeight / width);
    if (aspectRatio > EMOJI_CONSTRAINTS.MAX_ASPECT_RATIO) {
        return {
            ok: false,
            error: `Image aspect ratio (${aspectRatio.toFixed(2)}:1, ${width}×${frameHeight}px) is too wide/tall for an emoji. Please use a more square image (maximum ${EMOJI_CONSTRAINTS.MAX_ASPECT_RATIO}:1 aspect ratio).`,
        };
    }

    const maxDim = EMOJI_CONSTRAINTS.SLACK_MAX_EMOJI_DIMENSION_PX;
    const maxBytes = EMOJI_CONSTRAINTS.SLACK_MAX_EMOJI_BYTES;

    // Keep already-compliant Slack-native images untouched
    if (
        (sourceFormat === 'png' || sourceFormat === 'jpeg' || sourceFormat === 'gif') &&
        width <= maxDim &&
        frameHeight <= maxDim &&
        buffer.length <= maxBytes
    ) {
        const { mimeType, ext } = getFormatInfo(sourceFormat);
        return {
            ok: true,
            buffer,
            format: sourceFormat,
            sourceFormat,
            mimeType,
            ext,
            width,
            height: frameHeight,
            isAnimated,
        };
    }

    let outputBuffer: Buffer;
    let outputFormat: SlackEmojiFormat;

    try {
        if (isAnimated) {
            outputFormat = 'gif';
            const attempts: Array<{ size: number; colours?: number }> = [
                { size: maxDim },
                { size: maxDim, colours: 128 },
                { size: maxDim, colours: 64 },
                { size: 96, colours: 64 },
            ];

            outputBuffer = buffer;
            for (const attempt of attempts) {
                const gifOptions: sharp.GifOptions = { effort: 7 };
                if (attempt.colours) {
                    gifOptions.colours = attempt.colours;
                }
                outputBuffer = await sharp(buffer, { animated: true })
                    .resize(attempt.size, attempt.size, {
                        fit: 'inside',
                        withoutEnlargement: true,
                    })
                    .gif(gifOptions)
                    .toBuffer();

                if (outputBuffer.length <= maxBytes) {
                    break;
                }
            }
        } else {
            const hasAlpha = Boolean(metadata.hasAlpha);
            const preferPng = hasAlpha || sourceFormat === 'png' || sourceFormat === 'webp' || sourceFormat === 'gif';

            if (preferPng) {
                outputFormat = 'png';
                outputBuffer = await sharp(buffer)
                    .resize(maxDim, maxDim, { fit: 'inside', withoutEnlargement: true })
                    .png({ compressionLevel: 9 })
                    .toBuffer();

                if (outputBuffer.length > maxBytes) {
                    outputBuffer = await sharp(buffer)
                        .resize(maxDim, maxDim, { fit: 'inside', withoutEnlargement: true })
                        .png({ palette: true, quality: 80, compressionLevel: 9 })
                        .toBuffer();
                }

                if (outputBuffer.length > maxBytes && !hasAlpha) {
                    outputFormat = 'jpeg';
                    for (const quality of [85, 70]) {
                        outputBuffer = await sharp(buffer)
                            .resize(maxDim, maxDim, { fit: 'inside', withoutEnlargement: true })
                            .jpeg({ quality })
                            .toBuffer();
                        if (outputBuffer.length <= maxBytes) {
                            break;
                        }
                    }
                }
            } else {
                outputFormat = 'jpeg';
                outputBuffer = buffer;
                for (const quality of [85, 70]) {
                    outputBuffer = await sharp(buffer)
                        .resize(maxDim, maxDim, { fit: 'inside', withoutEnlargement: true })
                        .jpeg({ quality })
                        .toBuffer();
                    if (outputBuffer.length <= maxBytes) {
                        break;
                    }
                }
            }
        }
    } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        return {
            ok: false,
            error: `Failed to process image for Slack emoji upload: ${message}`,
        };
    }

    if (outputBuffer.length > maxBytes) {
        return {
            ok: false,
            error: `Image could not be optimized under Slack's 128 KB custom emoji limit (final size: ${(outputBuffer.length / 1024).toFixed(1)} KB). Please use a smaller or simpler image.`,
        };
    }

    let outWidth = width;
    let outHeight = frameHeight;
    try {
        const outMeta = await sharp(outputBuffer, { animated: isAnimated }).metadata();
        outWidth = outMeta.width ?? width;
        outHeight =
            isAnimated && outMeta.pageHeight
                ? outMeta.pageHeight
                : (outMeta.height ?? frameHeight);
    } catch {
        // Fallback to original dimensions if re-inspection fails
    }

    const { mimeType, ext } = getFormatInfo(outputFormat);
    return {
        ok: true,
        buffer: outputBuffer,
        format: outputFormat,
        sourceFormat,
        mimeType,
        ext,
        width: outWidth,
        height: outHeight,
        isAnimated,
    };
}

export async function resolveWorkspaceBaseUrl(
    client: any,
    configuredUrl?: string
): Promise<string> {
    if (configuredUrl && configuredUrl.trim()) {
        return configuredUrl.trim().replace(/\/+$/, '');
    }

    if (cachedWorkspaceUrl) {
        return cachedWorkspaceUrl;
    }

    if (!client?.auth?.test) {
        throw new Error(
            'Unable to resolve Slack workspace URL automatically. Set `SLACK_WORKSPACE_URL` in `.env`.'
        );
    }

    const authResponse = await client.auth.test();
    const rawUrl = authResponse?.url;
    if (!rawUrl || typeof rawUrl !== 'string') {
        throw new Error(
            'Slack `auth.test` did not return a workspace URL. Set `SLACK_WORKSPACE_URL` in `.env`.'
        );
    }

    cachedWorkspaceUrl = rawUrl.trim().replace(/\/+$/, '');
    return cachedWorkspaceUrl;
}

export function normalizeCookieHeader(rawCookie: string): string {
    let trimmed = (rawCookie || '').trim();
    if (
        (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
        (trimmed.startsWith("'") && trimmed.endsWith("'"))
    ) {
        trimmed = trimmed.slice(1, -1).trim();
    }

    // If caller supplied a full Cookie header containing multiple cookies including d=, keep as-is
    if (trimmed.includes(';') && /(?:^|;\s*)d=/.test(trimmed)) {
        return trimmed;
    }

    let value = trimmed.startsWith('d=') ? trimmed.slice(2).trim() : trimmed;
    if (/[+/=]/.test(value) && !value.includes('%')) {
        value = encodeURIComponent(value);
    }

    return `d=${value}`;
}

export function mapSlackEmojiError(errorCode: string, emojiName: string): string {
    switch (errorCode) {
        case 'error_name_taken':
        case 'error_name_taken_i18n':
            return `An emoji named \`:${emojiName}:\` already exists in this workspace.`;
        case 'error_bad_name_i18n':
        case 'error_missing_name':
            return `Slack rejected the emoji name \`:${emojiName}:\`. Try lowercase letters, numbers, hyphens, or underscores.`;
        case 'error_too_big':
            return 'Slack rejected the image because it exceeds the 128 KB custom emoji size limit.';
        case 'error_bad_format':
            return 'Slack rejected the image format. Please use a PNG, JPEG, or GIF image.';
        case 'emoji_limit_reached':
            return 'This workspace has reached its custom emoji limit.';
        case 'invalid_auth':
        case 'not_authed':
        case 'token_revoked':
        case 'account_inactive':
            return `Slack authentication failed (\`${errorCode}\`). The configured \`SLACK_EMOJI_USER_TOKEN\` / \`SLACK_EMOJI_COOKIE\` session may have expired — see README.md for the 60-second refresh steps.`;
        case 'not_an_enterprise':
            return 'Slack rejected `admin.emoji.add` because this workspace is not on Enterprise Grid. Configure `SLACK_EMOJI_USER_TOKEN` and `SLACK_EMOJI_COOKIE` instead.';
        case 'not_allowed_token_type':
            return 'The configured Slack token type is not allowed to add custom emojis.';
        default:
            return `Slack failed to add emoji \`:${emojiName}:\` (\`${errorCode}\`).`;
    }
}

export async function uploadCustomEmojiToSlack(
    params: UploadCustomEmojiParams
): Promise<UploadCustomEmojiResult> {
    const {
        name,
        imageBuffer,
        mimeType,
        ext,
        sourceUrl,
        sourceBufferLength,
        sourceFormat,
        client,
        emojiUserToken,
        emojiCookie,
        workspaceUrl,
        adminToken,
        fetchImpl = globalThis.fetch,
        timeoutMs = EMOJI_CONSTRAINTS.FETCH_TIMEOUT_MS,
    } = params;

    // Mode 1: Standard Workspaces (Free / Pro / Business+) via emoji.add
    if (emojiUserToken && emojiCookie) {
        let baseUrl: string;
        try {
            baseUrl = await resolveWorkspaceBaseUrl(client, workspaceUrl);
        } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            return { ok: false, error: message };
        }

        const endpoint = `${baseUrl}/api/emoji.add`;
        const formData = new FormData();
        formData.append('token', emojiUserToken);
        formData.append('name', name);
        formData.append('mode', 'data');
        formData.append(
            'image',
            new Blob([new Uint8Array(imageBuffer)], { type: mimeType }),
            `${name}.${ext}`
        );

        const controller = new AbortController();
        const timeoutId = setTimeout(() => controller.abort(), timeoutMs);

        try {
            const response = await fetchImpl(endpoint, {
                method: 'POST',
                headers: {
                    Authorization: `Bearer ${emojiUserToken}`,
                    Cookie: normalizeCookieHeader(emojiCookie),
                },
                body: formData,
                signal: controller.signal,
            });

            let data: { ok?: boolean; error?: string } | null = null;
            try {
                data = (await response.json()) as { ok?: boolean; error?: string };
            } catch {
                data = null;
            }

            if (data && data.ok === true) {
                return { ok: true };
            }

            if (data && typeof data.error === 'string' && data.error.length > 0) {
                return {
                    ok: false,
                    error: mapSlackEmojiError(data.error, name),
                    slackError: data.error,
                };
            }

            if (!response.ok) {
                return {
                    ok: false,
                    error: `Slack failed to add emoji \`:${name}:\` (HTTP ${response.status}).`,
                };
            }

            return {
                ok: false,
                error: `Slack failed to add emoji \`:${name}:\` (\`unknown_error\`).`,
                slackError: 'unknown_error',
            };
        } catch (error: any) {
            if (error?.name === 'AbortError') {
                return {
                    ok: false,
                    error: `Slack upload timed out while adding emoji \`:${name}:\`.`,
                };
            }
            const message = error instanceof Error ? error.message : String(error);
            return {
                ok: false,
                error: `Failed to communicate with Slack while adding emoji \`:${name}:\`: ${message}`,
            };
        } finally {
            clearTimeout(timeoutId);
        }
    }

    // Mode 2: Enterprise Grid Workspaces via admin.emoji.add
    if (adminToken) {
        if (!sourceUrl) {
            return {
                ok: false,
                error: 'Cannot upload emoji via Enterprise Grid `admin.emoji.add`: source image URL is missing.',
            };
        }

        const isNativeFormat =
            sourceFormat === 'png' || sourceFormat === 'jpeg' || sourceFormat === 'gif';
        const fitsDirectLimit =
            typeof sourceBufferLength === 'number' &&
            sourceBufferLength <= EMOJI_CONSTRAINTS.SLACK_MAX_EMOJI_BYTES;

        if (!isNativeFormat || !fitsDirectLimit) {
            return {
                ok: false,
                error: 'Enterprise Grid `admin.emoji.add` requires the source URL to be a PNG, JPEG, or GIF already under 128 KB. Provide a smaller PNG/JPEG/GIF URL, or configure `SLACK_EMOJI_USER_TOKEN` and `SLACK_EMOJI_COOKIE` for automatic resizing and conversion.',
            };
        }

        try {
            const res = await client.admin.emoji.add({
                token: adminToken,
                name,
                url: sourceUrl,
            });

            if (res?.ok) {
                return { ok: true };
            }

            const errCode = res?.error || 'unknown_error';
            return {
                ok: false,
                error: mapSlackEmojiError(errCode, name),
                slackError: errCode,
            };
        } catch (error: any) {
            const errCode =
                error?.data?.error ||
                (error instanceof Error ? error.message : String(error));
            return {
                ok: false,
                error: mapSlackEmojiError(errCode, name),
                slackError: error?.data?.error,
            };
        }
    }

    return {
        ok: false,
        error: EMOJI_NOT_CONFIGURED_ERROR,
    };
}
