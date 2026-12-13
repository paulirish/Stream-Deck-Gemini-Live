class AudioProcessor extends AudioWorkletProcessor {
    constructor() {
        super();
        this.bufferSize = 2048; // Send chunks of this size (128ms at 16kHz)
        this.buffer = new Float32Array(this.bufferSize);
        this.bufferIndex = 0;
        this.isRecording = false;

        this.port.onmessage = ({ data }) => {
            if (data?.type === 'start') {
                this.bufferIndex = 0;
                this.isRecording = true;
            } else if (data?.type === 'stop') {
                this.isRecording = false;
                const buffer = this.drainBuffer();
                this.port.postMessage(
                    { type: 'flushed', id: data.id, buffer },
                    buffer ? [buffer] : []
                );
            }
        };
    }

    process(inputs) {
        if (!this.isRecording) return true;

        const channelData = inputs[0]?.[0]; // Mono
        if (!channelData) return true;

        // Expects a 16kHz AudioContext (requested by AudioManager).
        for (let i = 0; i < channelData.length; i++) {
            this.buffer[this.bufferIndex++] = channelData[i];

            if (this.bufferIndex >= this.bufferSize) {
                const buffer = this.drainBuffer();
                if (buffer) {
                    this.port.postMessage({ type: 'chunk', buffer }, [buffer]);
                }
            }
        }

        return true;
    }

    /**
     * Converts buffered Float32 samples into 16-bit PCM and resets the cursor.
     * @returns {ArrayBuffer | null}
     */
    drainBuffer() {
        if (this.bufferIndex === 0) return null;

        const pcmData = new Int16Array(this.bufferIndex);
        for (let i = 0; i < this.bufferIndex; i++) {
            const s = Math.max(-1, Math.min(1, this.buffer[i]));
            pcmData[i] = s < 0 ? s * 0x8000 : s * 0x7FFF;
        }

        this.bufferIndex = 0;
        return pcmData.buffer;
    }
}

registerProcessor('audio-processor', AudioProcessor);
