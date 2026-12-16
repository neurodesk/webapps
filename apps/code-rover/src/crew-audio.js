import { action, group } from './study-tools.js';
// Synthesised locally. A click is always required in this tab.
let synth,
  effects = false,
  tune = false,
  beat = 0,
  timer;
function tone(pitch, delay = 0, length = 0.14, volume = 0.035) {
  if (!synth || document.hidden || synth.state === 'closed') return;
  const start = synth.currentTime + delay,
    voice = synth.createOscillator(),
    gain = synth.createGain();
  voice.type = 'triangle';
  voice.frequency.value = pitch;
  gain.gain.setValueAtTime(0.0001, start);
  gain.gain.exponentialRampToValueAtTime(volume, start + 0.012);
  gain.gain.exponentialRampToValueAtTime(0.0001, start + length);
  voice.connect(gain);
  gain.connect(synth.destination);
  voice.start(start);
  voice.stop(start + length + 0.01);
}
function music() {
  if (empty()) return;
  const bass = [146.83, 110, 130.81, 98][Math.floor(beat / 8) % 4];
  tone(bass * [2, 3, 4, 3, 5, 4, 3, 4][beat % 8], 0, 0.32, 0.016);
  if (beat % 4 === 0) tone(bass, 0, 0.78, 0.023);
  beat++;
}
function empty() {
  return !tune || document.hidden;
}
export function cue(win = true) {
  if (!effects) return;
  (win ? [392, 494, 587, 784] : [330, 294]).forEach((v, i) => tone(v, i * 0.085));
}
function stopMusic() {
  clearInterval(timer);
  timer = null;
  tune = false;
}
export function soundDeck() {
  const controls = group();
  if (!window.AudioContext) return controls;
  for (const name of ['Effects', 'Music']) {
    const on = () => (name === 'Effects' ? effects : tune);
    const paint = () => {
      b.textContent = name + (on() ? ' on' : ' off');
      b.setAttribute('aria-pressed', String(on()));
    };
    const b = action('rover' + name, '', async () => {
      try {
        synth ??= new AudioContext();
        await synth.resume();
        if (name === 'Effects') {
          effects = !effects;
          cue();
        } else if (tune) stopMusic();
        else {
          tune = true;
          music();
          timer = setInterval(music, 350);
        }
        paint();
      } catch {
        b.textContent = 'Sound unavailable';
        b.disabled = true;
      }
    });
    paint();
    controls.append(b);
  }
  return controls;
}
globalThis.addEventListener?.('pagehide', stopMusic);
