let context: AudioContext | undefined;

export function armCompletionSound() {
  if (!context && typeof AudioContext !== "undefined")
    context = new AudioContext();
  if (context?.state === "suspended") void context.resume().catch(() => {});
}

export async function playCompletionSound() {
  armCompletionSound();
  if (!context) throw new Error("当前宿主未提供音频播放能力。");
  const audio = context;
  await audio.resume();
  const start = audio.currentTime;
  playNote(audio, 660, start);
  playNote(audio, 880, start + 0.13);
}

function playNote(audio: AudioContext, frequency: number, start: number) {
  const stop = start + 0.25;
  const source = audio.createOscillator();
  source.frequency.value = frequency;
  const volume = audio.createGain();
  volume.gain.setValueAtTime(0.001, start);
  volume.gain.exponentialRampToValueAtTime(0.12, start + 0.02);
  volume.gain.exponentialRampToValueAtTime(0.001, stop);
  source.connect(volume).connect(audio.destination);
  source.onended = () => {
    source.disconnect();
    volume.disconnect();
  };
  source.start(start);
  source.stop(stop);
}
