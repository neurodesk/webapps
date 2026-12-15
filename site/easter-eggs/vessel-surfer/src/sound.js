// Short cues generated locally, after a gesture. The race never waits on
// audio hardware and all cues have visual equivalents.
const tones = {
  select: [660],
  start: [392, 523, 784],
  ring: [988, 1319],
  bump: [156, 98],
  boost: [330, 494, 659],
  finish: [523, 659, 784, 1047, 1319],
};

export function soundEffects(button, storage) {
  let context;
  const key = "vessel-surfer.sound.v1";
  let enabled = storage?.getItem(key) !== "off";
  function sync() {
    button.setAttribute("aria-pressed", String(enabled));
    button.title = enabled ? "Mute sounds" : "Enable sounds";
    button.querySelector("use").setAttribute("href", "icons.svg#" + (enabled ? "sound" : "muted"));
  }
  function play(effect) {
    if (!enabled || !window.AudioContext) return;
    try {
      context ??= new AudioContext();
      if (context.state === "suspended") context.resume().catch(() => {});
      tones[effect].forEach((frequency, i) => {
        const start = context.currentTime + i * 0.075;
        const wave = context.createOscillator();
        const level = context.createGain();
        wave.type = effect === "bump" ? "triangle" : "sine";
        wave.frequency.value = frequency;
        level.gain.setValueAtTime(0, start);
        level.gain.linearRampToValueAtTime(0.072, start + 0.01);
        level.gain.exponentialRampToValueAtTime(0.0001, start + 0.3);
        wave.connect(level).connect(context.destination);
        wave.start(start);
        wave.stop(start + 0.31);
      });
    } catch {
      enabled = false;
      sync();
    }
  }
  sync();
  button.hidden = !window.AudioContext;
  button.onclick = () => {
    enabled = !enabled;
    sync();
    if (enabled) play("select");
    else context?.suspend().catch(() => {});
    try {
      storage?.setItem(key, enabled ? "on" : "off");
    } catch {
      // The setting still applies to this tab.
    }
  };
  return play;
}
