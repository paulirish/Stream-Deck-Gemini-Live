/**
 * Manages the connection to the Gemini Multimodal Live API using @google/genai SDK.
 */

/** @typedef {import("https://esm.run/@google/genai").GoogleGenAI} GoogleGenAI */
/** @typedef {import("https://esm.run/@google/genai").GenerativeModel} GenerativeModel */
/** @typedef {import("https://esm.run/@google/genai").ChatSession} ChatSession */
/** @typedef {import("https://esm.run/@google/genai").BidiGenerateContentResponse} BidiGenerateContentResponse */
/** @typedef {import("https://esm.run/@google/genai").ConnectLiveSessionRequest} ConnectLiveSessionRequest */
/** @typedef {import("https://esm.run/@google/genai").LiveSessionCallbacks} LiveSessionCallbacks */
/** @typedef {import("https://esm.run/@google/genai").RealtimeInput} RealtimeInput */

import { GoogleGenAI } from "https://esm.run/@google/genai";

// Live API (BidiGenerateContent) is only served on v1beta; @google/genai v3 defaults to v1.
const API_VERSION = 'v1beta';

export class GeminiClient extends EventTarget {
    constructor() {
        super();
        this.client = null;
        this.session = null;
        this.isConnected = false;
        this.model = 'gemini-4-live';
    }


    /**
     * Fetch available models from the Gemini API. there's basically 3 unique models available rn.
     * 
     * Also hypothetically `https://generativelanguage.googleapis.com/$discovery/rest?version=v1beta&key=${apiKey}` was useful to us but it seems to exclude the bidi methods..
     * oh!
     * `https://generativelanguage.googleapis.com/$discovery/rest?version=v1alpha&key=${apiKey}`  is our buddy. figured out cuz the direct WS url was v1alpha:  `wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1alpha.GenerativeService.BidiGenerateContent`;
     * 
     * @param {string} apiKey 
     * @returns {Promise<Array<{name: string, displayName: string}>>}
     */
    static async fetchModels(apiKey) {
        try {
            const response = await fetch(`https://generativelanguage.googleapis.com/v1beta/models?key=${apiKey}&pageSize=200`);
            if (!response.ok) throw new Error(`Failed to fetch models: ${response.statusText}`);
            const data = await response.json();
            const models =  data.models.filter(model => model.supportedGenerationMethods?.includes('bidiGenerateContent') && !model.name.includes('image') && !model.name.includes('preview-09-2025'));
            return models || [];
        } catch (error) {
            console.error('Error fetching models:', error);
            return [];
        }
    }

    /**
     * Connect to the Gemini API.
     * @param {string} apiKey 
     * @param {object} config Optional configuration (system instructions, voice, model)
     */
    async connect(apiKey, config = {}) {
        this.client = new GoogleGenAI({
            apiKey,
            httpOptions: { apiVersion: API_VERSION }
        });
        
        if (config.model) {
            this.model = config.model;
        }

        const sessionConfig = {
            responseModalities: ["AUDIO"],
            speechConfig: {
                voiceConfig: {
                    prebuiltVoiceConfig: {
                        voiceName: config.voiceName || 'Puck'
                    }
                }
            },
            // Enable transcription with an empty object.
             inputAudioTranscription: { }, 
             outputAudioTranscription: {  } 
        };

        if (config.systemInstruction) {
            sessionConfig.systemInstruction = config.systemInstruction;
        }

        try {
            this.session = await this.client.live.connect({
                model: this.model,
                config: sessionConfig,
                callbacks: {
                    onopen: () => {
                        console.debug('Session Opened');
                        this.isConnected = true;
                    },
                    onmessage: (message) => {
                        this.handleMessage(message);
                    },
                    onerror: (e) => {
                        console.error('Session Error:', e);
                        this.dispatchEvent(new CustomEvent('error', { detail: e }));
                    },
                    onclose: (e) => {
                        console.log('Session Closed:', e.code, e.reason, e);
                        this.isConnected = false;
                        this.dispatchEvent(new CustomEvent('close', {
                            detail: { code: e.code, reason: e.reason }
                        }));
                    }
                }
            });
            // The connect promise resolves when the session is established
            this.isConnected = true;
        } catch (error) {
            const diagnosed = await this.diagnoseHandshakeError(apiKey, error);
            console.error('Connection failed:', diagnosed);
            this.isConnected = false;
            throw diagnosed;
        }
    }

    /**
     * Browsers omit HTTP status/body from WebSocket handshake failures, so query
     * the model metadata endpoint to surface auth or model errors clearly.
     * @param {string} apiKey
     * @param {Error} error
     * @returns {Promise<Error>}
     */
    async diagnoseHandshakeError(apiKey, error) {
        if (!error?.message?.includes('WebSocket error')) return error;
        try {
            const url = `https://generativelanguage.googleapis.com/${API_VERSION}/models/${encodeURIComponent(this.model)}?key=${encodeURIComponent(apiKey)}`;
            const response = await fetch(url);
            if (!response.ok) {
                const body = await response.json().catch(() => null);
                const message = body?.error?.message || response.statusText;
                return new Error(`HTTP ${response.status}: ${message}`);
            }
        } catch {
            // Fall through to the original WebSocket error if the probe itself fails.
        }
        return error;
    }

    /**
     * Send PCM audio data.
     * @param {ArrayBuffer} pcmData 16-bit PCM, 16kHz, Mono
     */
    sendAudio(pcmData) {
        if (!this.isConnected || !this.session) return;

        // Convert ArrayBuffer to Base64
        const base64Audio = this.arrayBufferToBase64(pcmData);

        this.session.sendRealtimeInput({
            audio: {
                data: base64Audio,
                mimeType: "audio/pcm;rate=16000"
            }
        });
    }

    /**
     * Signal that microphone audio streaming has paused so server-side VAD
     * flushes cached audio and finalizes the current turn.
     */
    endAudioStream() {
        if (!this.isConnected || !this.session) return;
        this.session.sendRealtimeInput({ audioStreamEnd: true });
    }

    send(data) {
        // Fallback for direct send if needed, but session.sendRealtimeInput should be used.
        // This method might be called by legacy code if any.
        console.warn('send() called but using SDK session. Use sendAudio() instead.');
    }

    handleMessage(message) {
        // Handle Server Content (Audio & Transcription)
        // message.serverContent contains the data
        
        const serverContent = message.serverContent;
        
        if (serverContent) {
            if (serverContent.modelTurn) {
                const parts = serverContent.modelTurn.parts;
                for (const part of parts) {
                    if (part.inlineData && part.inlineData.mimeType.startsWith('audio/pcm')) {
                        // Decode Base64 audio
                        const pcmData = this.base64ToArrayBuffer(part.inlineData.data);
                        this.dispatchEvent(new CustomEvent('audiooutput', { detail: pcmData }));
                    }
                    if (part.text) {
                        // If we are getting explicit outputTranscription, this text might be "thoughts".
                        // We will emit it as 'thought' or 'transcription' depending on what we find.
                        // For now, let's keep it as transcription but maybe log it differently?
                        // Or if we find outputTranscription, we can ignore this?
                        // Let's emit it as 'thought' to be safe if the user suspects it's thoughts.
                         this.dispatchEvent(new CustomEvent('transcription', { 
                             detail: { role: 'model_thought', text: part.text } 
                         }));
                    }
                }
            }
            
            if (serverContent.turnComplete) {
                this.dispatchEvent(new Event('turncomplete'));
            }
        }
        
        // Handle explicit transcription fields if present (based on user hint)
        // These fields are likely available when inputAudioTranscription/outputAudioTranscription configs are set.
        
        if (serverContent) {
            if (serverContent.inputTranscription) {
                 this.dispatchEvent(new CustomEvent('transcription', { 
                     detail: { role: 'user', text: serverContent.inputTranscription.text } 
                 }));
            }
            
            if (serverContent.outputTranscription) {
                 this.dispatchEvent(new CustomEvent('transcription', { 
                     detail: { role: 'model', text: serverContent.outputTranscription.text } 
                 }));
            }
        }
        
        // Handle tool calls/responses if any?

        // Handle Usage Metadata
        // It might be on the message object directly in some SDK versions
        if (message.usageMetadata) {
            this.dispatchEvent(new CustomEvent('usage', { detail: message.usageMetadata }));
        }

        // console.log('Server Content:', serverContent);
    }

    disconnect() {
        if (this.session) {
            this.session.close();
            this.session = null;
            this.isConnected = false;
        }
    }

    // Utils
    arrayBufferToBase64(buffer) {
        let binary = '';
        const bytes = new Uint8Array(buffer);
        const len = bytes.byteLength;
        for (let i = 0; i < len; i++) {
            binary += String.fromCharCode(bytes[i]);
        }
        return window.btoa(binary);
    }

    base64ToArrayBuffer(base64) {
        const binaryString = window.atob(base64);
        const len = binaryString.length;
        const bytes = new Uint8Array(len);
        for (let i = 0; i < len; i++) {
            bytes[i] = binaryString.charCodeAt(i);
        }
        return bytes.buffer;
    }
}
