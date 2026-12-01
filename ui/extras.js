const THUMB_EVERY_MS = 5_000;
const THUMB_WIDTH = 320;
const THUMB_MAX_CHARS = 45_000;
const WATCH_EVERY_MS = 2_000;

let pokeCtx = null;

export function playPoke() {
  try {
    pokeCtx ??= new AudioContext();
    const ctx = pokeCtx;
    ctx.resume();
    const t0 = ctx.currentTime;
    const gain = ctx.createGain();
    gain.connect(ctx.destination);
    gain.gain.setValueAtTime(0.0001, t0);
    gain.gain.exponentialRampToValueAtTime(0.25, t0 + 0.02);
    gain.gain.setValueAtTime(0.25, t0 + 0.42);
    gain.gain.exponentialRampToValueAtTime(0.0001, t0 + 0.55);
    const osc = ctx.createOscillator();
    osc.type = 'square';
    osc.frequency.setValueAtTime(140, t0);
    const lfo = ctx.createOscillator();
    const depth = ctx.createGain();
    lfo.frequency.value = 28;
    depth.gain.value = 60;
    lfo.connect(depth).connect(osc.frequency);
    osc.connect(gain);
    osc.start(t0);
    lfo.start(t0);
    osc.stop(t0 + 0.56);
    lfo.stop(t0 + 0.56);
  } catch {}
}

export function shakeScreen() {
  const el = document.body;
  el.classList.remove('poked');
  void el.offsetWidth;
  el.classList.add('poked');
  setTimeout(() => el.classList.remove('poked'), 700);
}

export function startThumbs(getVideo, publish) {
  const canvas = document.createElement('canvas');
  const ctx = canvas.getContext('2d');
  const capture = () => {
    const video = getVideo();
    if (!video?.videoWidth || !ctx) return;
    canvas.width = THUMB_WIDTH;
    canvas.height = Math.round((THUMB_WIDTH * video.videoHeight) / video.videoWidth);
    ctx.drawImage(video, 0, 0, canvas.width, canvas.height);
    for (let q = 0.6; q > 0.15; q -= 0.15) {
      const data = canvas.toDataURL('image/jpeg', q);
      if (data.length <= THUMB_MAX_CHARS) return publish(data);
    }
  };
  const first = setTimeout(capture, 1_200);
  const timer = setInterval(capture, THUMB_EVERY_MS);
  return () => {
    clearTimeout(first);
    clearInterval(timer);
  };
}

export function trackWatching(probe, onChange) {
  let current = true;
  const check = async () => {
    let next = document.visibilityState === 'visible';
    if (next && probe) {
      try {
        next = await probe();
      } catch {}
    }
    if (next === current) return;
    current = next;
    onChange(next);
  };
  document.addEventListener('visibilitychange', check);
  setInterval(check, WATCH_EVERY_MS);
  return () => current;
}
