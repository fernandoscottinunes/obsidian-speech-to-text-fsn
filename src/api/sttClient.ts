import { STTSettings, TranslateFn } from '../types';

export function formatHttpError(
    status: number,
    responseText: string,
    t: TranslateFn
): string {
    let extractedMessage = '';
    try {
        const parsed = JSON.parse(responseText);
        if (parsed && typeof parsed === 'object') {
            extractedMessage =
                parsed.error?.message ||
                parsed.message ||
                parsed.detail ||
                (typeof parsed.error === 'string' ? parsed.error : '');
        }
    } catch {
        if (responseText && responseText.length < 150) {
            extractedMessage = responseText.trim();
        }
    }

    if (status === 401 || status === 403) {
        return extractedMessage
            ? `${t('errorAuth', { status: String(status) })} (${extractedMessage})`
            : t('errorAuth', { status: String(status) });
    }
    if (status === 404) {
        return t('errorNotFound');
    }
    if (status === 429) {
        return extractedMessage
            ? `${t('errorRateLimit')} (${extractedMessage})`
            : t('errorRateLimit');
    }
    if (status >= 500) {
        return extractedMessage
            ? `${t('errorServer', { status: String(status) })}: ${extractedMessage}`
            : t('errorServer', { status: String(status) });
    }

    return extractedMessage
        ? `HTTP ${status}: ${extractedMessage}`
        : `HTTP ${status}: ${responseText.slice(0, 150)}`;
}

export function isGeminiInteractionsEndpoint(endpointUrl: string): boolean {
    try {
        const url = new URL(endpointUrl);
        return (
            url.hostname === 'generativelanguage.googleapis.com' &&
            url.pathname.includes('/interactions')
        );
    } catch {
        return false;
    }
}

async function blobToBase64(blob: Blob): Promise<string> {
    const buffer = await blob.arrayBuffer();
    const bytes = new Uint8Array(buffer);
    let binary = '';
    const chunkSize = 0x8000;
    for (let i = 0; i < bytes.length; i += chunkSize) {
        binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
    }
    return btoa(binary);
}

export function extractGeminiTranscript(json: any): string {
    if (!json || typeof json !== 'object') {
        return '';
    }
    if (typeof json.output_text === 'string' && json.output_text) {
        return json.output_text;
    }
    if (Array.isArray(json.outputs)) {
        const texts = json.outputs
            .filter((item: any) => item && typeof item.text === 'string')
            .map((item: any) => item.text);
        if (texts.length > 0) {
            return texts.join('');
        }
    }
    if (Array.isArray(json.steps)) {
        const texts: string[] = [];
        for (const step of json.steps) {
            if (step && typeof step.text === 'string') {
                texts.push(step.text);
            } else if (step && Array.isArray(step.content)) {
                for (const part of step.content) {
                    if (part && typeof part.text === 'string') {
                        texts.push(part.text);
                    }
                }
            }
        }
        if (texts.length > 0) {
            return texts.join('');
        }
    }
    return '';
}

function filterSttModels(models: string[], isGemini: boolean): string[] {
    const pattern = isGemini
        ? /transcribe|whisper|stt/i
        : /whisper|transcribe|stt|audio|speech/i;
    const filtered = models.filter((m) => pattern.test(m));
    return filtered.length > 0 ? filtered : models;
}

export async function fetchAvailableModels(settings: STTSettings): Promise<string[]> {
    if (settings.localWhisperManaged) {
        return [];
    }

    const endpoint = settings.connectionMode === 'websocket' ? settings.wsEndpointUrl : settings.endpointUrl;
    if (!endpoint) {
        return [];
    }

    let urlObj: URL;
    try {
        urlObj = new URL(endpoint);
    } catch {
        return [];
    }

    // whisper.cpp local server (/inference) uses a single fixed model loaded at startup
    if (urlObj.pathname.endsWith('/inference')) {
        return [];
    }

    // Deepgram (WebSocket): static list of common models
    if (urlObj.hostname.includes('deepgram.com')) {
        return ['nova-3', 'nova-2', 'nova', 'enhanced', 'base'];
    }

    // Google Gemini
    if (urlObj.hostname === 'generativelanguage.googleapis.com') {
        const headers: Record<string, string> = {};
        if (settings.apiKey) {
            headers['x-goog-api-key'] = settings.apiKey;
        }
        const response = await fetch('https://generativelanguage.googleapis.com/v1beta/models', {
            method: 'GET',
            headers,
        });
        if (!response.ok) {
            const text = await response.text();
            throw new Error(`HTTP ${response.status}: ${text.slice(0, 150)}`);
        }
        const json = await response.json();
        const models: string[] = Array.isArray(json?.models)
            ? json.models
                  .map((m: any) => (typeof m?.name === 'string' ? m.name.replace(/^models\//, '') : ''))
                  .filter(Boolean)
            : [];
        return filterSttModels(Array.from(new Set(models)).sort(), true);
    }

    // OpenAI / Groq / Whisper Local (OpenAI-compatible /models)
    const modelsUrl = urlObj.hostname.includes('groq.com')
        ? 'https://api.groq.com/openai/v1/models'
        : `${urlObj.origin}/v1/models`;

    const headers: Record<string, string> = {};
    if (settings.apiKey) {
        headers['Authorization'] = `Bearer ${settings.apiKey}`;
    }

    const response = await fetch(modelsUrl, {
        method: 'GET',
        headers,
    });
    if (!response.ok) {
        const text = await response.text();
        throw new Error(`HTTP ${response.status}: ${text.slice(0, 150)}`);
    }
    const json = await response.json();
    const models: string[] = Array.isArray(json?.data)
        ? json.data
              .map((m: any) => (typeof m?.id === 'string' ? m.id : ''))
              .filter(Boolean)
        : [];
    return filterSttModels(Array.from(new Set(models)).sort(), false);
}

export async function sendChunk(
    settings: STTSettings,
    blob: Blob,
    mimeTypeUsed: string,
    t: TranslateFn,
    registerController?: (controller: AbortController) => void,
    unregisterController?: (controller: AbortController) => void
): Promise<string | null> {
    if (!settings.endpointUrl) {
        throw new Error(t('sendChunkError'));
    }

    const controller = new AbortController();
    registerController?.(controller);

    let timeoutId: ReturnType<typeof setTimeout> | null = null;
    let isTimedOut = false;
    const timeoutMs = settings.requestTimeoutMs ?? 15000;

    if (timeoutMs > 0) {
        timeoutId = setTimeout(() => {
            isTimedOut = true;
            controller.abort();
        }, timeoutMs);
    }

    try {
        const isGemini = isGeminiInteractionsEndpoint(settings.endpointUrl);
        const headers: Record<string, string> = {};
        let body: BodyInit;

        if (isGemini) {
            headers['Content-Type'] = 'application/json';
            if (settings.apiKey) {
                headers['x-goog-api-key'] = settings.apiKey;
            }
            const base64Audio = await blobToBase64(blob);
            const payload: Record<string, any> = {
                model: settings.model || 'gemini-3.5-transcribe',
                input: [
                    {
                        type: 'audio',
                        data: base64Audio,
                        mime_type: mimeTypeUsed || blob.type || 'audio/wav',
                    },
                ],
            };
            if (settings.language) {
                payload.generation_config = {
                    transcription_config: {
                        language_codes: [settings.language],
                    },
                };
            }
            body = JSON.stringify(payload);
        } else {
            if (!settings.useFormData) {
                headers['Content-Type'] = mimeTypeUsed;
            }
            if (settings.apiKey) {
                headers['Authorization'] = `Bearer ${settings.apiKey}`;
            }

            body = settings.useFormData
                ? (() => {
                      const form = new FormData();
                      form.append(settings.fileField || 'file', blob, 'audio.wav');
                      if (settings.model) {
                          form.append('model', settings.model);
                      }
                      if (settings.language) {
                          form.append('language', settings.language);
                      }
                      return form;
                  })()
                : blob;
        }

        const response = await fetch(settings.endpointUrl, {
            method: 'POST',
            headers,
            body,
            signal: controller.signal,
        });

        if (!response.ok) {
            const text = await response.text();
            throw new Error(formatHttpError(response.status, text, t));
        }

        const contentType = response.headers.get('Content-Type') || '';
        if (contentType.includes('application/json')) {
            const json = await response.json();
            if (isGemini) {
                return extractGeminiTranscript(json);
            }
            const field = settings.textField || 'text';
            const hasField = json && typeof json === 'object' && field in json;
            const hasFallback = json && typeof json === 'object' && 'transcript' in json;

            if (!hasField && !hasFallback) {
                const keys = Object.keys(json || {}).join(', ') || 'nenhuma chave';
                console.warn(
                    `Speech-to-Text: Campo "${field}" não encontrado no JSON retornado. Chaves disponíveis: ${keys}`
                );
            }

            const result = (json as any)[field] ?? (json as any).transcript ?? '';
            return typeof result === 'string' ? result : JSON.stringify(result);
        }

        return await response.text();
    } catch (error: any) {
        if (isTimedOut) {
            throw new Error(t('timeoutError', { ms: String(timeoutMs) }));
        }
        throw error;
    } finally {
        if (timeoutId !== null) {
            clearTimeout(timeoutId);
        }
        unregisterController?.(controller);
    }
}
