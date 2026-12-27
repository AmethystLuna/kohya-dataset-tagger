/**
 * Detection settings for the crop panel (section 4.17): what the candidate strip offers.
 *
 * Why a store of its own
 * ----------------------
 * These are not training parameters - the target resolution, the resample filter and the rest are
 * already owned by trainparams.js, and putting a detector profile there would make one store
 * answer two different questions. What they share is the rule: **one thing remembers a parameter**,
 * and a panel never reaches for storage itself. So this module is the single owner of the
 * remembered detection settings, the panel reads and writes them through it, and the format - which
 * keys exist, what a corrupt entry means - lives here rather than in the panel.
 */
import { COMPOSE_PRESETS } from "./cropbox.js";

export const CROP_DETECT_DEFAULTS = Object.freeze({
  enabled: false,
  profile: "anime",
  presets: ["bust", "half"],
  policy: "largest",
  //: "area" - the framing resolution decides the candidate's area; "model" - the model's box is
  //: kept as is and the crop is scaled to the framing resolution.
  frameMode: "area",
  //: 0 = follow the shared target resolution (trainparams); both are detection-owned otherwise.
  frameWidth: 0,
  frameHeight: 0,
});

/** Where the remembered detection settings live. */
export const CROP_DETECT_STORAGE_KEY = "kdt.cropDetect";

export const DETECT_PROFILES = Object.freeze(["anime", "photo"]);
export const DETECT_POLICIES = Object.freeze(["largest", "center", "all"]);
export const DETECT_FRAME_MODES = Object.freeze(["area", "model"]);

function storageOf(storage) {
  if (storage) return storage;
  try {
    if (typeof localStorage !== "undefined") return localStorage;
  } catch (err) {
    // A disabled storage must not break the panel.
  }
  return null;
}

/** The remembered settings, merged over the defaults; a corrupt entry reads as the defaults. */
export function readDetectSettings(storage) {
  const fallback = { ...CROP_DETECT_DEFAULTS, presets: [...CROP_DETECT_DEFAULTS.presets] };
  const box = storageOf(storage);
  if (!box) return fallback;
  try {
    const raw = box.getItem(CROP_DETECT_STORAGE_KEY);
    if (!raw) return fallback;
    const parsed = JSON.parse(raw) || {};
    const presets = Array.isArray(parsed.presets)
      ? COMPOSE_PRESETS.filter((id) => parsed.presets.indexOf(id) >= 0)
      : fallback.presets;
    const dim = (value) => {
      const n = Number(value);
      return Number.isInteger(n) && n >= 1 && n <= 16384 ? n : 0;
    };
    const frameWidth = dim(parsed.frameWidth);
    const frameHeight = dim(parsed.frameHeight);
    return {
      enabled: parsed.enabled === true,
      profile: DETECT_PROFILES.indexOf(parsed.profile) >= 0 ? parsed.profile : fallback.profile,
      presets,
      policy: DETECT_POLICIES.indexOf(parsed.policy) >= 0 ? parsed.policy : fallback.policy,
      frameMode: DETECT_FRAME_MODES.indexOf(parsed.frameMode) >= 0 ? parsed.frameMode : fallback.frameMode,
      frameWidth: frameWidth && frameHeight ? frameWidth : 0,
      frameHeight: frameWidth && frameHeight ? frameHeight : 0,
    };
  } catch (err) {
    return fallback;
  }
}

/** Remember one settings object. A full or disabled storage keeps the session's value only. */
export function writeDetectSettings(settings, storage) {
  const box = storageOf(storage);
  if (!box) return;
  try {
    box.setItem(CROP_DETECT_STORAGE_KEY, JSON.stringify(settings));
  } catch (err) {
    // Same as above: storage is a convenience, not the truth for this session.
  }
}
