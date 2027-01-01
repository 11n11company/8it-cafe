const PREF_ENABLED_KEY = '8it_waiter_sound_enabled';
const PREF_MUTED_KEY = '8it_waiter_sound_muted';
const MAX_SEEN_SOUND_IDS = 500;

let sharedCtx = null;
const seenSoundEventIds = new Set();

function getAudioContext() {
  if (typeof window === 'undefined') return null;
  const AudioCtx = window.AudioContext || window.webkitAudioContext;
  if (!AudioCtx) return null;
  if (!sharedCtx || sharedCtx.state === 'closed') {
    sharedCtx = new AudioCtx();
  }
  return sharedCtx;
}

export function getSoundPreferences() {
  try {
    return {
      enabled: localStorage.getItem(PREF_ENABLED_KEY) !== 'false',
      muted: localStorage.getItem(PREF_MUTED_KEY) === 'true'
    };
  } catch {
    return { enabled: true, muted: false };
  }
}

export function setSoundPreferences({ enabled, muted }) {
  try {
    if (typeof enabled === 'boolean') {
      localStorage.setItem(PREF_ENABLED_KEY, enabled ? 'true' : 'false');
    }
    if (typeof muted === 'boolean') {
      localStorage.setItem(PREF_MUTED_KEY, muted ? 'true' : 'false');
    }
  } catch {
    // ignore storage errors
  }
}

export async function unlockNotificationAudio() {
  try {
    const ctx = getAudioContext();
    if (!ctx) return false;
    if (ctx.state === 'suspended') {
      await ctx.resume();
    }
    return ctx.state === 'running';
  } catch {
    return false;
  }
}

export function markSoundEventSeen(eventId) {
  if (!eventId) return false;
  if (seenSoundEventIds.has(eventId)) return false;
  seenSoundEventIds.add(eventId);
  if (seenSoundEventIds.size > MAX_SEEN_SOUND_IDS) {
    const oldest = seenSoundEventIds.values().next().value;
    seenSoundEventIds.delete(oldest);
  }
  return true;
}

function playToneSequence(notes) {
  try {
    const { enabled, muted } = getSoundPreferences();
    if (!enabled || muted) return false;
    const ctx = getAudioContext();
    if (!ctx) return false;
    if (ctx.state === 'suspended') {
      ctx.resume().catch(() => {});
    }
    const now = ctx.currentTime;
    for (const n of notes) {
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = n.type || 'sine';
      osc.frequency.setValueAtTime(n.freq, now + n.start);
      gain.gain.setValueAtTime(0.0001, now + n.start);
      gain.gain.exponentialRampToValueAtTime(n.vol || 0.08, now + n.start + 0.015);
      gain.gain.exponentialRampToValueAtTime(0.0001, now + n.start + n.dur);
      osc.connect(gain);
      gain.connect(ctx.destination);
      osc.start(now + n.start);
      osc.stop(now + n.start + n.dur + 0.02);
    }
    return true;
  } catch {
    return false;
  }
}

/**
 * Sound A: New customer QR order — warm ascending 3-note chime (C5 -> E5 -> G5).
 */
export function playQrOrderSound(eventId = null) {
  if (eventId && !markSoundEventSeen(`order:${eventId}`)) return false;
  return playToneSequence([
    { freq: 523.25, start: 0.0, dur: 0.14, type: 'triangle', vol: 0.09 },
    { freq: 659.25, start: 0.12, dur: 0.14, type: 'triangle', vol: 0.09 },
    { freq: 783.99, start: 0.24, dur: 0.24, type: 'triangle', vol: 0.1 }
  ]);
}

/**
 * Sound B: New customer service call ("Call Waiter") — distinct double bell (A5 -> A5).
 */
export function playServiceCallSound(eventId = null) {
  if (eventId && !markSoundEventSeen(`call:${eventId}`)) return false;
  return playToneSequence([
    { freq: 880.0, start: 0.0, dur: 0.14, type: 'sine', vol: 0.09 },
    { freq: 880.0, start: 0.2, dur: 0.22, type: 'sine', vol: 0.1 }
  ]);
}
