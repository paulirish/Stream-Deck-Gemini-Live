import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import vm from 'node:vm';
import { AudioManager } from '../src/managers/AudioManager.js';

const processorSource = readFileSync(
    new URL('../src/utils/audio-processor.js', import.meta.url),
    'utf8'
);

/**
 * Loads audio-processor.js in a minimal AudioWorklet scope bound to `port`.
 * @param {MessagePort} port
 */
function createProcessor(port) {
    /** @type {Map<string, new () => { process(inputs: Float32Array[][]): boolean }>} */
    const registry = new Map();
    class AudioWorkletProcessor {
        constructor() {
            this.port = port;
        }
    }
    vm.runInNewContext(processorSource, {
        AudioWorkletProcessor,
        Float32Array,
        Int16Array,
        registerProcessor: (name, ctor) => registry.set(name, ctor),
    });
    const Processor = registry.get('audio-processor');
    assert.ok(Processor, 'audio-processor was not registered');
    return new Processor();
}

/**
 * Feeds `sampleCount` samples into `processor` in 128-sample Web Audio quanta.
 * @param {{ process(inputs: Float32Array[][]): boolean }} processor
 * @param {number} sampleCount
 * @param {number} value
 */
function feedSamples(processor, sampleCount, value = 0.5) {
    for (let offset = 0; offset < sampleCount; offset += 128) {
        const len = Math.min(128, sampleCount - offset);
        processor.process([[new Float32Array(len).fill(value)]]);
    }
}

async function createHarness(t, { initialState = 'running', autoResume = true } = {}) {
    /** @type {Array<MessagePort>} */
    const openPorts = [];
    /** @type {{ process(inputs: Float32Array[][]): boolean } | null} */
    let processor = null;
    /** @type {Array<any>} */
    const sentToWorklet = [];
    /** @type {Array<() => void>} */
    const workletWaiters = [];

    class FakeAudioWorkletNode {
        constructor() {
            const { port1, port2 } = new MessageChannel();
            openPorts.push(port1, port2);
            const origPost = port1.postMessage.bind(port1);
            port1.postMessage = (msg, ...rest) => {
                sentToWorklet.push(msg);
                return origPost(msg, ...rest);
            };
            processor = createProcessor(port2);
            const origOnMessage = port2.onmessage;
            port2.onmessage = (event) => {
                origOnMessage?.call(port2, event);
                workletWaiters.shift()?.();
            };
            this.port = port1;
        }
        connect() {}
        disconnect() {}
    }

    const waitForWorkletMessage = () => new Promise((resolve) => workletWaiters.push(resolve));

    class FakeAudioContext {
        constructor({ sampleRate }) {
            this.state = initialState;
            this.sampleRate = sampleRate;
            this.audioWorklet = { addModule: async () => {} };
        }
        createMediaStreamSource() { return { connect() {} }; }
        createAnalyser() { return { fftSize: 0, smoothingTimeConstant: 0 }; }
        resume() {
            if (autoResume) this.state = 'running';
            return Promise.resolve();
        }
        close() {
            this.state = 'closed';
            return Promise.resolve();
        }
    }

    const prevWindow = globalThis.window;
    const prevWorkletNode = globalThis.AudioWorkletNode;
    const prevNavigator = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
    globalThis.window = /** @type {any} */ ({
        AudioContext: FakeAudioContext,
    });
    globalThis.AudioWorkletNode = /** @type {any} */ (FakeAudioWorkletNode);
    Object.defineProperty(globalThis, 'navigator', {
        configurable: true,
        value: { mediaDevices: { getUserMedia: async () => ({ getTracks: () => [{ stop() {} }] }) } },
    });

    t.after(() => {
        for (const port of openPorts) port.close();
        globalThis.window = prevWindow;
        globalThis.AudioWorkletNode = prevWorkletNode;
        if (prevNavigator) Object.defineProperty(globalThis, 'navigator', prevNavigator);
    });

    const manager = new AudioManager();
    await manager.initialize();
    assert.ok(processor);

    /** @type {Array<string>} */
    const events = [];
    manager.addEventListener('audioinput', (e) => {
        const samples = new Int16Array(/** @type {CustomEvent<ArrayBuffer>} */ (e).detail).length;
        events.push(`audio:${samples}`);
    });

    const startAndWait = async () => {
        const delivered = waitForWorkletMessage();
        manager.startStreaming();
        await delivered;
    };

    return { manager, processor, events, sentToWorklet, startAndWait, waitForWorkletMessage };
}

test('emits queued full chunk and partial tail before stopStreaming resolves', async (t) => {
    const { manager, processor, events, startAndWait } = await createHarness(t);

    // Pre-press samples must be ignored.
    feedSamples(processor, 512);

    await startAndWait();

    // Queue a full 2048-sample chunk plus a 300-sample partial tail right before stopping.
    feedSamples(processor, 2048 + 300);
    const flushed = await manager.stopStreaming();
    if (flushed) events.push('end');

    assert.equal(flushed, true);
    assert.equal(manager.streamingState, 'idle');
    assert.deepEqual(events, ['audio:2048', 'audio:300', 'end']);
});

test('resolves stopStreaming on empty buffer without leaking post-release audio', async (t) => {
    const { manager, processor, events, startAndWait } = await createHarness(t);

    await startAndWait();

    feedSamples(processor, 2048);
    const flushed = await manager.stopStreaming();
    if (flushed) events.push('end');

    // Feed audio after release and bounce a round-trip to prove nothing gets emitted.
    feedSamples(processor, 4096);
    await new Promise((resolve) => setTimeout(resolve, 10));

    assert.equal(flushed, true);
    assert.equal(manager.streamingState, 'idle');
    assert.deepEqual(events, ['audio:2048', 'end']);
});

test('startStreaming supersedes an in-flight flush without ending the stream', async (t) => {
    const { manager, processor, events, startAndWait, waitForWorkletMessage } = await createHarness(t);

    await startAndWait();
    feedSamples(processor, 300);

    const stopDelivered = waitForWorkletMessage();
    const firstStop = manager.stopStreaming();
    const restartDelivered = waitForWorkletMessage();
    manager.startStreaming();
    assert.equal(await firstStop, false);
    assert.equal(manager.streamingState, 'recording');

    await Promise.all([stopDelivered, restartDelivered]);
    feedSamples(processor, 400);
    const secondStop = await manager.stopStreaming();
    if (secondStop) events.push('end');

    assert.equal(secondStop, true);
    assert.deepEqual(events, ['audio:300', 'audio:400', 'end']);
});

test('rapid stop-start-stop resolves only on the latest flush id', async (t) => {
    const { manager, processor, startAndWait } = await createHarness(t);

    await startAndWait();
    feedSamples(processor, 256);

    const first = manager.stopStreaming();
    manager.startStreaming();
    const second = manager.stopStreaming();

    assert.deepEqual(await Promise.all([first, second]), [false, true]);
    assert.equal(manager.streamingState, 'idle');
});

test('stopStreaming returns false immediately when AudioContext is suspended', async (t) => {
    const { manager, sentToWorklet } = await createHarness(t, {
        initialState: 'suspended',
        autoResume: false,
    });

    manager.startStreaming();
    const flushed = await manager.stopStreaming();

    assert.equal(flushed, false);
    assert.equal(manager.streamingState, 'idle');
    assert.equal(sentToWorklet.at(-1)?.type, 'stop');
});

test('stop() cancels a pending flush cleanly', async (t) => {
    const { manager } = await createHarness(t);

    manager.startStreaming();
    const pending = manager.stopStreaming();
    manager.stop();

    assert.equal(await pending, false);
    assert.equal(manager.streamingState, 'idle');
});
