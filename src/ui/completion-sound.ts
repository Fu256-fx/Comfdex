import { normalizeCompletionSoundVolume } from "../core/config";

let context: AudioContext | undefined;

export function armCompletionSound() {
  if (!context && typeof AudioContext !== "undefined")
    context = new AudioContext();
  if (context?.state === "suspended") void context.resume().catch(() => {});
}

export async function playCompletionSound(percent?: number) {
  const level = normalizeCompletionSoundVolume(percent) / 100;
  if (level === 0) return;
  armCompletionSound();
  if (!context) throw new Error("当前宿主未提供音频播放能力。");
  const audio = context;
  await audio.resume();
  const start = audio.currentTime;
  playNote(audio, 660, start, level);
  playNote(audio, 880, start + 0.13, level);
}

function playNote(
  audio: AudioContext,
  frequency: number,
  start: number,
  level: number,
) {
  const stop = start + 0.25;
  const source = audio.createOscillator();
  source.frequency.value = frequency;
  const volume = audio.createGain();
  volume.gain.setValueAtTime(0.001 * level, start);
  volume.gain.exponentialRampToValueAtTime(0.12 * level, start + 0.02);
  volume.gain.exponentialRampToValueAtTime(0.001 * level, stop);
  source.connect(volume).connect(audio.destination);
  source.onended = () => {
    source.disconnect();
    volume.disconnect();
  };
  source.start(start);
  source.stop(stop);
}
