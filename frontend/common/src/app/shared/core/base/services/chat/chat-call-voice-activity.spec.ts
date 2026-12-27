import { afterEach, describe, expect, it, vi } from 'vitest';
import { ChatCallVoiceActivity } from './chat-call-voice-activity';

function input(hasAudio = true): MediaStream {
  return { getAudioTracks: () => hasAudio ? [{}] : [] } as unknown as MediaStream;
}

function setup() {
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
  let elapsed = 0, amplitude = 0.1, frequency = 128, enabled = true;
  vi.spyOn(performance, 'now').mockImplementation(() => elapsed);
  const speakers = vi.fn(), levels = vi.fn();
  const analyser = {
    frequencyBinCount: 1024, disconnect: vi.fn(),
    getFloatTimeDomainData: vi.fn((samples: Float32Array) => samples.fill(amplitude)),
    getByteFrequencyData: vi.fn((samples: Uint8Array) => samples.fill(frequency))
  };
  const source = { connect: vi.fn(), disconnect: vi.fn() };
  const context = {
    state: 'running', sampleRate: 48_000, resume: vi.fn().mockResolvedValue(undefined), close: vi.fn().mockResolvedValue(undefined),
    createMediaStreamSource: vi.fn(() => source), createAnalyser: vi.fn(() => analyser)
  };
  vi.stubGlobal('AudioContext', class { constructor() { return context; } });
  const voice = new ChatCallVoiceActivity(speakers, levels);
  const sample = (time: number, strength = 0.1, peak = 128) => {
    elapsed = time;
    amplitude = strength;
    frequency = peak;
    vi.advanceTimersByTime(100);
  };
  return { voice, speakers, levels, source, analyser, context, sample, watch: () => voice.watch('self', input(), () => enabled),
    disable: () => { enabled = false; } };
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe('Call voice activity', () => {
  it('only monitors audio, never connects output, and keeps one sampler per participant', () => {
    const { voice, source, context, analyser, watch, sample } = setup();
    voice.watch('video', input(false), () => true);
    expect(context.createMediaStreamSource).not.toHaveBeenCalled();
    watch();
    watch();
    expect(context.createMediaStreamSource).toHaveBeenCalledOnce();
    expect(source.connect).toHaveBeenCalledExactlyOnceWith(analyser);
    expect(context.resume).toHaveBeenCalledOnce();
    sample(100);
    voice.remove('self');
    expect(analyser.disconnect).toHaveBeenCalledOnce();
    expect(source.disconnect).toHaveBeenCalledOnce();
    sample(200);
    expect(analyser.getFloatTimeDomainData).toHaveBeenCalledOnce();
    voice.destroy();
    expect(context.close).toHaveBeenCalledOnce();
  });

  it('quantizes 48 bands, suppresses duplicate updates and tolerates short pauses until the 350ms boundary', () => {
    const { voice, speakers, levels, watch, sample } = setup();
    watch();
    sample(100);
    expect(speakers).toHaveBeenCalledExactlyOnceWith(new Set(['self']));
    expect(levels).toHaveBeenCalledExactlyOnceWith({ self: Array(48).fill(0.5) });
    sample(200, 0.01, 129);
    expect(levels).toHaveBeenCalledOnce();
    sample(449, 0, 255);
    expect(levels).toHaveBeenLastCalledWith({ self: Array(48).fill(1) });
    expect(speakers).toHaveBeenCalledOnce();
    sample(450, 0);
    expect(levels).toHaveBeenLastCalledWith({});
    expect(speakers).toHaveBeenLastCalledWith(new Set());
    voice.destroy();
  });

  it.each(['mute', 'suspend'])('clears activity immediately on %s and disposes a live analyser', reason => {
    const { voice, context, source, analyser, speakers, levels, watch, sample, disable } = setup();
    watch();
    sample(100);
    if (reason === 'mute') disable();
    else context.state = 'suspended';
    sample(200);
    expect(analyser.getFloatTimeDomainData).toHaveBeenCalledOnce();
    expect(speakers).toHaveBeenLastCalledWith(new Set());
    expect(levels).toHaveBeenLastCalledWith({});
    voice.destroy();
    expect(source.disconnect).toHaveBeenCalledOnce();
    expect(analyser.disconnect).toHaveBeenCalledOnce();
    expect(context.close).toHaveBeenCalledOnce();
  });

  it('allows calls without an available audio context', () => {
    vi.stubGlobal('AudioContext', class { constructor() { throw new Error('Audio unavailable'); } });
    const speakers = vi.fn(), levels = vi.fn();
    const voice = new ChatCallVoiceActivity(speakers, levels);
    voice.watch('self', input(), () => true);
    voice.resume();
    expect(speakers).not.toHaveBeenCalled();
    voice.destroy();
    expect(speakers).toHaveBeenCalledExactlyOnceWith(new Set());
    expect(levels).toHaveBeenCalledExactlyOnceWith({});
  });
});
