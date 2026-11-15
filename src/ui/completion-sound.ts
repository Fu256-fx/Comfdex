let context: AudioContext | undefined;
let buffer: Promise<AudioBuffer> | undefined;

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
  if (!buffer) {
    const bytes = Uint8Array.from(atob(soundData.split(",")[1]), (value) =>
      value.charCodeAt(0),
    );
    buffer = audio.decodeAudioData(bytes.buffer).catch((error) => {
      buffer = undefined;
      throw error;
    });
  }
  const source = audio.createBufferSource();
  source.buffer = await buffer;
  const volume = audio.createGain();
  volume.gain.value = 0.4;
  source.connect(volume).connect(audio.destination);
  source.onended = () => {
    source.disconnect();
    volume.disconnect();
  };
  source.start();
}
import soundData from "../../assets/codex-notification.wav";
