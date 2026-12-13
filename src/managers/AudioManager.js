export class AudioManager extends EventTarget {
    constructor() {
        super();
        this.audioContext = null;
        this.mediaStream = null;
        this.workletNode = null;
        this.analyser = null;
        /** @type {'idle' | 'recording' | 'flushing'} */
        this.streamingState = 'idle';
        this.flushId = 0;
        /** @type {{ id: number, resolve: (flushed: boolean) => void } | null} */
        this.pendingFlush = null;
        this.audioQueue = [];
        this.nextStartTime = 0;
    }

    async initialize(micId = 'default') {
        // Cleanup previous session if active
        this.stop();

        try {
            // Create AudioContext. We try to force 16kHz to match Gemini requirements
            // and avoid manual downsampling complexity.
            this.audioContext = new (window.AudioContext || window.webkitAudioContext)({
                sampleRate: 16000,
            });

            await this.audioContext.audioWorklet.addModule('src/utils/audio-processor.js');

            const constraints = {
                audio: {
                    deviceId: micId ? { exact: micId } : undefined,
                    echoCancellation: true,
                    noiseSuppression: true,
                    autoGainControl: true,
                    channelCount: 1,
                    sampleRate: 16000
                }
            };

            this.mediaStream = await navigator.mediaDevices.getUserMedia(constraints);
            const source = this.audioContext.createMediaStreamSource(this.mediaStream);
            
            // Setup Analyser for visualization
            this.analyser = this.audioContext.createAnalyser();
            this.analyser.fftSize = 2048;
            this.analyser.smoothingTimeConstant = 0.8;
            source.connect(this.analyser);

            this.workletNode = new AudioWorkletNode(this.audioContext, 'audio-processor');
            
            this.workletNode.port.onmessage = ({ data }) => {
                this.handleWorkletMessage(data);
            };

            source.connect(this.workletNode);
            // We don't connect worklet to destination to avoid self-hearing (unless desired)
            
            console.log('AudioManager initialized at', this.audioContext.sampleRate, 'Hz');

        } catch (error) {
            console.error('Error initializing AudioManager:', error);
            throw error;
        }
    }

    handleWorkletMessage(data) {
        if (this.streamingState === 'idle') return;

        if (data?.type === 'chunk') {
            this.dispatchEvent(new CustomEvent('audioinput', { detail: data.buffer }));
            return;
        }

        if (data?.type === 'flushed') {
            if (data.buffer) {
                this.dispatchEvent(new CustomEvent('audioinput', { detail: data.buffer }));
            }
            if (this.pendingFlush && data.id === this.pendingFlush.id) {
                this.streamingState = 'idle';
                this.resolvePendingFlush(true);
            }
        }
    }

    /**
     * @param {boolean} flushed
     */
    resolvePendingFlush(flushed) {
        if (!this.pendingFlush) return;
        const { resolve } = this.pendingFlush;
        this.pendingFlush = null;
        resolve(flushed);
    }

    startStreaming() {
        console.log('[AudioManager] startStreaming called. Context state:', this.audioContext?.state);
        if (!this.workletNode || this.streamingState === 'recording') return;

        // Supersede any in-flight stop flush so its caller won't end the resumed stream.
        this.resolvePendingFlush(false);
        this.streamingState = 'recording';
        this.workletNode.port.postMessage({ type: 'start' });

        if (this.audioContext && this.audioContext.state === 'suspended') {
            this.audioContext.resume()
                .then(() => {
                    console.log('[AudioManager] Context resumed');
                    if (this.audioContext && this.audioContext.state !== 'running') {
                         this.dispatchEvent(new CustomEvent('warning', { 
                            detail: { message: 'Audio Context is not running. Check permissions or interact with the page.' } 
                        }));
                    }
                })
                .catch(err => {
                    console.error('[AudioManager] Context resume failed:', err);
                    this.dispatchEvent(new CustomEvent('warning', { 
                        detail: { message: 'Audio autoplay blocked. Click "Connect Gemini" to initialize.' } 
                    }));
                });
        }
    }

    /**
     * Stops streaming and resolves once the worklet flushes any buffered tail audio.
     * Resolves to `false` when already stopped, the audio context isn't running,
     * or a subsequent start/stop supersedes the flush.
     * @returns {Promise<boolean>}
     */
    stopStreaming() {
        console.log('[AudioManager] stopStreaming called');
        if (this.streamingState !== 'recording') {
            return Promise.resolve(false);
        }

        const id = ++this.flushId;
        if (!this.workletNode || this.audioContext?.state !== 'running') {
            this.workletNode?.port.postMessage({ type: 'stop', id });
            this.streamingState = 'idle';
            return Promise.resolve(false);
        }

        this.streamingState = 'flushing';
        const { promise, resolve } = Promise.withResolvers();
        this.pendingFlush = { id, resolve };
        this.workletNode.port.postMessage({ type: 'stop', id });
        return promise;
    }

    /**
     * Play raw PCM audio chunk (16-bit Int, 24kHz usually from Gemini, but let's check spec).
     * Gemini 2.0 Flash Exp usually returns 24kHz.
     * @param {ArrayBuffer} pcmData 
     */
    playAudio(pcmData) {
        if (!this.audioContext) return;

        // Convert Int16 PCM to Float32
        const int16 = new Int16Array(pcmData);
        const float32 = new Float32Array(int16.length);
        for (let i = 0; i < int16.length; i++) {
            float32[i] = int16[i] / 32768.0;
        }

        // Create AudioBuffer
        // Gemini output is often 24kHz.
        const buffer = this.audioContext.createBuffer(1, float32.length, 24000);
        buffer.getChannelData(0).set(float32);

        const source = this.audioContext.createBufferSource();
        source.buffer = buffer;
        source.connect(this.audioContext.destination);

        // Schedule playback
        const currentTime = this.audioContext.currentTime;
        if (this.nextStartTime < currentTime) {
            this.nextStartTime = currentTime;
        }
        
        source.start(this.nextStartTime);
        this.nextStartTime += buffer.duration;
    }

    stop() {
        this.resolvePendingFlush(false);
        this.streamingState = 'idle';
        if (this.workletNode) {
            this.workletNode.port.onmessage = null;
            this.workletNode.disconnect();
            this.workletNode = null;
        }
        if (this.mediaStream) {
            this.mediaStream.getTracks().forEach(track => track.stop());
            this.mediaStream = null;
        }
        if (this.audioContext) {
            this.audioContext.close();
            this.audioContext = null;
        }
    }
}
