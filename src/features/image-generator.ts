import { App } from '@slack/bolt';
import { GoogleAuth } from 'google-auth-library';
import * as fs from 'fs';
import * as http from 'http';
import * as https from 'https';
import fetch from 'node-fetch';
import sharp from 'sharp';
import { config } from '../config';
import { trackImageInvocation } from './usage-db';
import { Part } from '@google/generative-ai';

export type ImageGenerationSource = 'standard' | 'local-fallback';

export interface ImageGenerationResult {
    imageBase64?: string;
    filteredReason?: string;
    source?: ImageGenerationSource;
    model?: string;
    primaryRejectionReason?: string;
    fallbackError?: string;
}

export interface GenerateImageOptions {
    onFallback?: (reason: string) => Promise<void> | void;
}

export interface LocalImageGenConfig {
    enabled: boolean;
    url?: string;
    socketPath?: string;
    timeoutMs?: number;
}

export type PrimaryFetchFn = (
    url: string,
    init?: any
) => Promise<{
    ok: boolean;
    status: number;
    statusText?: string;
    json: () => Promise<any>;
}>;

export function formatImageSourceFooter(result: ImageGenerationResult): string {
    if (result.source === 'local-fallback') {
        const rejectionNote = result.primaryRejectionReason
            ? ` — standard backend rejected: ${result.primaryRejectionReason}`
            : '';
        return `_(Generated via local fallback model: ${result.model || 'local'}${rejectionNote})_`;
    }
    return `_(Generated via standard image backend: ${result.model || 'Gemini'})_`;
}

export class ImageGenerator {
    private app: App;
    private auth: GoogleAuth;
    private localConfig: LocalImageGenConfig;
    private fetchFn: PrimaryFetchFn;

    constructor(
        app: App,
        auth: GoogleAuth,
        localConfig?: LocalImageGenConfig,
        fetchFn?: PrimaryFetchFn
    ) {
        this.app = app;
        this.auth = auth;
        this.localConfig = localConfig ?? config.localImageGen;
        this.fetchFn = fetchFn ?? (fetch as unknown as PrimaryFetchFn);
    }

    public async generateImage(
        prompt: string,
        options?: GenerateImageOptions
    ): Promise<ImageGenerationResult> {
        let primaryResult: ImageGenerationResult;
        const primaryConfigured = Boolean(config.gemini.apiKey || config.vertex.projectId);

        if (!primaryConfigured) {
            primaryResult = {
                filteredReason: 'Standard image backend not configured',
                source: 'standard',
                model: process.env.IMAGE_GEN_MODEL || 'gemini-3.1-flash-image',
            };
        } else {
            primaryResult = await this.generateImagePrimary(prompt);
        }

        if (primaryResult.imageBase64) {
            return primaryResult;
        }

        const hasLocalEndpoint = Boolean(this.localConfig.socketPath || this.localConfig.url);
        if (primaryResult.filteredReason && this.localConfig.enabled && hasLocalEndpoint) {
            console.log(
                `[ImageGenerator] Primary backend rejected prompt ("${primaryResult.filteredReason}"). Shunting to local fallback...`
            );
            if (options?.onFallback) {
                try {
                    await options.onFallback(primaryResult.filteredReason);
                } catch (cbErr) {
                    console.warn('[ImageGenerator] onFallback callback error:', cbErr);
                }
            }

            try {
                const local = await this.generateImageLocal(prompt);
                return {
                    imageBase64: local.imageBase64,
                    source: 'local-fallback',
                    model: local.model,
                    primaryRejectionReason: primaryResult.filteredReason,
                };
            } catch (localErr) {
                const fallbackError = (localErr as Error).message;
                console.warn('[ImageGenerator] Local image fallback failed:', fallbackError);
                return {
                    filteredReason: primaryResult.filteredReason,
                    source: 'standard',
                    model: primaryResult.model,
                    fallbackError,
                };
            }
        }

        return primaryResult;
    }

    private async generateImagePrimary(prompt: string): Promise<ImageGenerationResult> {
        const modelId = process.env.IMAGE_GEN_MODEL || 'gemini-3.1-flash-image';
        const requestBody = {
            contents: [
                {
                    role: 'user',
                    parts: [{ text: prompt }],
                },
            ],
            generationConfig: {
                responseModalities: ['IMAGE'],
            },
        };

        let url: string;
        let headers: Record<string, string>;

        // If Gemini API key is configured, use Google AI Studio endpoint
        if (config.gemini.apiKey) {
            url = `https://generativelanguage.googleapis.com/v1beta/models/${modelId}:generateContent?key=${config.gemini.apiKey}`;
            headers = {
                'Content-Type': 'application/json',
            };
        } else {
            // Vertex AI Endpoint (Gemini image models are deployed under the 'global' location)
            const token = await this.auth.getAccessToken();
            const projectId = config.vertex.projectId || (await this.auth.getProjectId().catch(() => ''));
            const location = process.env.VERTEX_IMAGE_LOCATION || (config.vertex.location === 'us-central1' ? 'global' : config.vertex.location) || 'global';
            const apiEndpoint = location === 'global' ? 'aiplatform.googleapis.com' : `${location}-aiplatform.googleapis.com`;
            url = `https://${apiEndpoint}/v1/projects/${projectId}/locations/${location}/publishers/google/models/${modelId}:generateContent`;
            headers = {
                Authorization: `Bearer ${token}`,
                'Content-Type': 'application/json',
            };
        }

        let response = await this.fetchFn(url, {
            method: 'POST',
            headers,
            body: JSON.stringify(requestBody),
        });

        // If AI Studio call failed and Vertex credentials exist, attempt Vertex AI fallback
        if (!response.ok && config.gemini.apiKey && this.auth) {
            try {
                const token = await this.auth.getAccessToken();
                const projectId = config.vertex.projectId || (await this.auth.getProjectId().catch(() => ''));
                if (token && projectId) {
                    const location = process.env.VERTEX_IMAGE_LOCATION || 'global';
                    const apiEndpoint = location === 'global' ? 'aiplatform.googleapis.com' : `${location}-aiplatform.googleapis.com`;
                    const vertexUrl = `https://${apiEndpoint}/v1/projects/${projectId}/locations/${location}/publishers/google/models/${modelId}:generateContent`;
                    const vertexResponse = await this.fetchFn(vertexUrl, {
                        method: 'POST',
                        headers: {
                            Authorization: `Bearer ${token}`,
                            'Content-Type': 'application/json',
                        },
                        body: JSON.stringify(requestBody),
                    });
                    if (vertexResponse.ok) {
                        response = vertexResponse;
                    }
                }
            } catch (fallbackErr) {
                console.warn('Fallback to Vertex AI image generation failed:', fallbackErr);
            }
        }

        if (!response.ok) {
            const errorBody = (await response.json().catch(() => ({}))) as { error?: { message?: string } };
            console.error('Gemini Image API response error:', response.status, JSON.stringify(errorBody, null, 2));
            const message = errorBody?.error?.message || `Gemini Image API request failed with status ${response.status}`;
            if (response.status === 400 && /safety|blocked|prohibited|policy|no_image|content filter/i.test(message)) {
                return { filteredReason: message, source: 'standard', model: modelId };
            }
            const apiError = new Error(message);
            (apiError as any).apiError = errorBody?.error;
            throw apiError;
        }
        const data = (await response.json()) as {
            candidates?: Array<{
                content?: {
                    parts?: Array<{
                        text?: string;
                        inlineData?: {
                            mimeType?: string;
                            data?: string;
                        };
                    }>;
                };
                finishReason?: string;
                finishMessage?: string;
            }>;
            promptFeedback?: {
                blockReason?: string;
            };
        };

        if (data.promptFeedback?.blockReason) {
            return {
                filteredReason: `Prompt blocked: ${data.promptFeedback.blockReason}`,
                source: 'standard',
                model: modelId,
            };
        }

        const candidate = data.candidates?.[0];
        if (candidate?.finishReason && !['STOP', 'MAX_TOKENS'].includes(candidate.finishReason)) {
            return {
                filteredReason: candidate.finishMessage || `Generation stopped due to ${candidate.finishReason}`,
                source: 'standard',
                model: modelId,
            };
        }

        const imagePart = candidate?.content?.parts?.find(p => p.inlineData?.data);
        if (imagePart?.inlineData?.data) {
            return {
                imageBase64: imagePart.inlineData.data,
                source: 'standard',
                model: modelId,
            };
        }

        if (candidate?.finishMessage) {
            return {
                filteredReason: candidate.finishMessage,
                source: 'standard',
                model: modelId,
            };
        }

        const textPart = candidate?.content?.parts?.find(p => p.text?.trim());
        if (textPart?.text?.trim()) {
            return {
                filteredReason: textPart.text.trim().slice(0, 300),
                source: 'standard',
                model: modelId,
            };
        }

        throw new Error('Invalid response structure from Gemini Image API.');
    }

    private async generateImageLocal(prompt: string): Promise<{ imageBase64: string; model: string }> {
        const timeoutMs = this.localConfig.timeoutMs ?? 180000;
        const payload = JSON.stringify({ prompt });

        const socketPath = this.localConfig.socketPath?.trim();
        const rawUrl = this.localConfig.url?.trim();
        const useSocket = Boolean(socketPath && (fs.existsSync(socketPath) || !rawUrl));

        return new Promise((resolve, reject) => {
            const headers: Record<string, string | number> = {
                'Content-Type': 'application/json',
                'Content-Length': Buffer.byteLength(payload),
            };

            const handleResponse = (res: http.IncomingMessage) => {
                const chunks: Buffer[] = [];
                res.on('data', (chunk: Buffer) => chunks.push(chunk));
                res.on('end', () => {
                    const bodyText = Buffer.concat(chunks).toString('utf8');
                    const statusCode = res.statusCode ?? 0;

                    if (statusCode < 200 || statusCode >= 300) {
                        let detail = bodyText;
                        try {
                            const parsed = JSON.parse(bodyText) as { detail?: string; error?: string };
                            detail = parsed.detail || parsed.error || bodyText;
                        } catch {
                            // Keep raw text if not JSON
                        }
                        reject(new Error(`Local image server returned HTTP ${statusCode}: ${detail || 'Unknown error'}`));
                        return;
                    }

                    try {
                        const parsed = JSON.parse(bodyText) as { image_base64?: string; model?: string };
                        if (!parsed.image_base64) {
                            reject(new Error('Local image server response missing image_base64'));
                            return;
                        }
                        resolve({
                            imageBase64: parsed.image_base64,
                            model: parsed.model || 'local-sdxl',
                        });
                    } catch (parseErr) {
                        reject(new Error(`Invalid JSON from local image server: ${(parseErr as Error).message}`));
                    }
                });
            };

            let req: http.ClientRequest;
            if (useSocket && socketPath) {
                req = http.request(
                    {
                        socketPath,
                        path: '/generate',
                        method: 'POST',
                        headers,
                    },
                    handleResponse
                );
            } else if (rawUrl) {
                const parsedUrl = new URL('/generate', rawUrl.endsWith('/') ? rawUrl : `${rawUrl}/`);
                const transport = parsedUrl.protocol === 'https:' ? https : http;
                req = transport.request(
                    parsedUrl,
                    {
                        method: 'POST',
                        headers,
                    },
                    handleResponse
                );
            } else {
                reject(new Error('No local image server socketPath or url configured'));
                return;
            }

            req.setTimeout(timeoutMs, () => {
                req.destroy(new Error(`Local image server timed out after ${timeoutMs}ms`));
            });
            req.on('error', (err) => {
                reject(err);
            });
            req.write(payload);
            req.end();
        });
    }

    public async generateAndUploadImage(prompt: string, channelId: string) {
        if (!this.app) {
            console.error('[Tool] Slack app instance is not available for image upload.');
            return;
        }

        const imageData = await this.generateImage(prompt);

        if (imageData.imageBase64) {
            await this.app.client.files.uploadV2({
                channel_id: channelId,
                initial_comment: `Here is the image I generated for you, based on the prompt: "_${prompt}_"\n${formatImageSourceFooter(imageData)}`,
                file: Buffer.from(imageData.imageBase64, 'base64'),
                filename: 'gembot-generated-image.png',
            });
            if (imageData.source !== 'local-fallback') {
                await trackImageInvocation('llm-generated');
            }
        } else if (imageData.filteredReason) {
            const fallbackNote = imageData.fallbackError
                ? `\n_(Local fallback also failed: ${imageData.fallbackError})_`
                : '';
            await this.app.client.chat.postMessage({
                channel: channelId,
                text: `I tried to generate an image, but my safety filters were triggered. The reason was: *${imageData.filteredReason}*${fallbackNote}`,
            });
        } else {
            await this.app.client.chat.postMessage({
                channel: channelId,
                text: 'I tried to generate an image, but an unknown error occurred.',
            });
        }
    }

    public async processImageFromUrl(url: string): Promise<Part> {
        const isSlackUrl = url.includes('files.slack.com') || url.includes('.slack.com/files');
        const headers: Record<string, string> = {
            'User-Agent': 'GemBot/1.0',
        };
        if (isSlackUrl && config.slack.botToken) {
            headers['Authorization'] = `Bearer ${config.slack.botToken}`;
        }

        const controller = new AbortController();
        const timeout = setTimeout(() => controller.abort(), 10000);

        try {
            const response = await fetch(url, {
                headers,
                signal: controller.signal,
            });

            if (!response.ok) {
                throw new Error(`Failed to fetch image: ${response.statusText || response.status}`);
            }

            const contentLength = response.headers.get('content-length');
            if (contentLength && parseInt(contentLength, 10) > 10 * 1024 * 1024) {
                throw new Error(`Image size exceeds max download limit of 10MB (${contentLength} bytes)`);
            }

            const arrayBuffer = await response.arrayBuffer();
            if (arrayBuffer.byteLength > 10 * 1024 * 1024) {
                throw new Error(`Image buffer size exceeds max download limit of 10MB (${arrayBuffer.byteLength} bytes)`);
            }

            const processedBuffer = await sharp(Buffer.from(arrayBuffer))
                .resize(320, 240, {
                    fit: 'inside',
                    withoutEnlargement: true,
                })
                .jpeg({ quality: 80 })
                .toBuffer();

            const base64 = processedBuffer.toString('base64');

            return { inlineData: { mimeType: 'image/jpeg', data: base64 } };
        } finally {
            clearTimeout(timeout);
        }
    }

    public async processImagePublic(fileUrl: string, mimeType?: string): Promise<Part> {
        return this.processImageFromUrl(fileUrl);
    }
}