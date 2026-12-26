import { createFilmProject, createFilmShot, filmTimeline, type FilmProject } from '@aiao-media/domain/film';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fakeAudio, soundFile, uuid } from './film-fixture';
import { filmSoundIds, FilmSounds, type FilmSoundPort } from './film-sound';

const project: FilmProject = {
  ...createFilmProject(uuid(0), [createFilmShot(uuid(1), uuid(2))]),
  music: { jobId: uuid(3) }
};

describe('成片用到的声音', () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('只要会播放的：没有文案、没用配音的不算', () => {
    const speaker = { providerInstanceId: uuid(9), modelId: 'm', language: 'zh-CN', voiceId: 'v', speed: 1 };
    const voice = { jobId: uuid(4), text: '甲', speaker, durationMs: 1000 };
    const voiced = { ...project, shots: [{ ...project.shots[0], text: '甲', voice }] };
    const ids = (item: FilmProject) => filmSoundIds(item, filmTimeline(item));
    expect(ids(voiced)).toEqual([uuid(4), uuid(3)]);
    expect(ids({ ...voiced, narration: false })).toEqual([uuid(3)]);
    expect(ids({ ...voiced, music: null, shots: [{ ...voiced.shots[0], text: '' }] })).toEqual([]);
  });

  describe('读取和播放', () => {
    let audio: ReturnType<typeof fakeAudio>;
    const port = { assetBlob: vi.fn<FilmSoundPort['assetBlob']>(async () => soundFile()) };
    beforeEach(() => {
      audio = fakeAudio();
      port.assetBlob.mockClear();
    });
    const rig = () => new FilmSounds(port, audio.create);

    it('读过的不再读，不用的丢掉；一打开就让浏览器准备出声', async () => {
      const sounds = rig();
      const first = sounds.prepare([uuid(1), uuid(2)]);
      expect(audio.contexts[0].resume).toHaveBeenCalledOnce();
      expect(await first).toBe(true);
      await sounds.prepare([uuid(2)]);
      expect(port.assetBlob.mock.calls.map(([, id]) => id)).toEqual([uuid(1), uuid(2)]);
      await sounds.prepare([uuid(1), uuid(2)]);
      expect(port.assetBlob).toHaveBeenCalledTimes(3);
      expect(audio.contexts).toHaveLength(1);
    });

    it('读不出来的记下来，别的照常放', async () => {
      port.assetBlob.mockRejectedValueOnce(new Error('gone'));
      const sounds = rig();
      expect(await sounds.prepare([uuid(1), uuid(2)])).toBe(true);
      expect([...sounds.missing()]).toEqual([uuid(1)]);
      await sounds.prepare([uuid(1), uuid(2)]);
      expect(sounds.missing().size).toBe(0);
      port.assetBlob.mockRejectedValueOnce(new Error('gone'));
      await sounds.prepare([uuid(3)]);
      sounds.release();
      expect(sounds.missing().size).toBe(0);
    });

    it('位置按实际听到的算，扣掉输出的延迟；停下以后不再出声', async () => {
      const sounds = rig();
      await sounds.prepare([uuid(3)]);
      const [context] = audio.contexts;
      context.currentTime = 10;
      context.outputLatency = 0.2;
      sounds.play(project, filmTimeline(project), 1000);
      expect(sounds.playing).toBe(true);
      context.currentTime = 11.5;
      expect(sounds.position()).toBeCloseTo(2300);
      sounds.stop();
      expect(sounds.playing).toBe(false);
      expect(audio.sources.every(source => source.stopped)).toBe(true);
    });

    it('浏览器一直不肯出声时说不行，不一直等', async () => {
      vi.useFakeTimers();
      audio.refuse();
      const result = rig().prepare([uuid(3)]);
      await vi.advanceTimersByTimeAsync(3000);
      expect(await result).toBe(false);
    });

    it('浏览器直接说打不开声音时也算不行，不一直停在准备', async () => {
      const context = audio.create();
      vi.mocked(context.resume).mockRejectedValue(
        new DOMException('Failed to start the audio device', 'InvalidStateError')
      );
      const sounds = new FilmSounds(port, () => context);
      expect(await sounds.prepare([uuid(3)])).toBe(false);
    });

    it('离开以后关掉，读到一半的不留下；再放时重新打开', async () => {
      const sounds = rig();
      const reading = sounds.prepare([uuid(1)]);
      sounds.release();
      expect(await reading).toBe(false);
      expect(audio.contexts[0].close).toHaveBeenCalledOnce();
      expect(await sounds.prepare([uuid(1)])).toBe(true);
      expect(audio.contexts).toHaveLength(2);
    });
  });
});
