// -----
// Perceptual masking, ported from core/masking.py (see the explanation there):
//   camera mode:    spatial rule - tile std >= ref in all frames, 3x3 min filter
//   composite mode: temporal rule - temporal std across the frames, dead zone T_LO..T_HI
//   mode:           composite when >= STATIC_SHARE of the tiles are perfectly static
// Not required to be bit-exact with Python (the mask is per copy; the detector never needs it).
// -----
export const REF = 4.0, T_LO = 4.0, T_HI = 8.0, STATIC_STD = 0.3, STATIC_SHARE = 0.4;

/** gray: Uint8Array W*H. Returns Float64Array (H/8)*(W/8) of tile standard deviations. */
export function tileActivity(gray, W, H) {
  const nbr = Math.floor(H / 8), nbc = Math.floor(W / 8);
  const out = new Float64Array(nbr * nbc);
  for (let br = 0; br < nbr; br++) {
    for (let bc = 0; bc < nbc; bc++) {
      let sum = 0, sum2 = 0;
      for (let r = 0; r < 8; r++) {
        const row = (br * 8 + r) * W + bc * 8;
        for (let c = 0; c < 8; c++) { const v = gray[row + c]; sum += v; sum2 += v * v; }
      }
      const mean = sum / 64;
      out[br * nbc + bc] = Math.sqrt(Math.max(0, sum2 / 64 - mean * mean));
    }
  }
  return out;
}

/** Per tile: mean over its pixels of the std across the frames. frames: Uint8Array[] (W*H each). */
export function temporalActivity(frames, W, H) {
  const nbr = Math.floor(H / 8), nbc = Math.floor(W / 8), T = frames.length;
  const out = new Float64Array(nbr * nbc);
  if (T < 2) return out;
  for (let br = 0; br < nbr; br++) {
    for (let bc = 0; bc < nbc; bc++) {
      let acc = 0;
      for (let r = 0; r < 8; r++) {
        const row = (br * 8 + r) * W + bc * 8;
        for (let c = 0; c < 8; c++) {
          const i = row + c;
          let s = 0, s2 = 0;
          for (let t = 0; t < T; t++) { const v = frames[t][i]; s += v; s2 += v * v; }
          const m = s / T;
          acc += Math.sqrt(Math.max(0, s2 / T - m * m));
        }
      }
      out[br * nbc + bc] = acc / 64;
    }
  }
  return out;
}

/** 3x3 minimum filter with edge replication (cv2.erode with a 3x3 kernel). */
export function erode3(map, nbr, nbc) {
  const out = new Float64Array(map.length);
  for (let r = 0; r < nbr; r++) {
    for (let c = 0; c < nbc; c++) {
      let m = Infinity;
      for (let dr = -1; dr <= 1; dr++) {
        const rr = Math.min(nbr - 1, Math.max(0, r + dr));
        for (let dc = -1; dc <= 1; dc++) {
          const cc = Math.min(nbc - 1, Math.max(0, c + dc));
          const v = map[rr * nbc + cc];
          if (v < m) m = v;
        }
      }
      out[r * nbc + c] = m;
    }
  }
  return out;
}

export function contentMode(frames, W, H) {
  if (frames.length < 2) return "camera";
  const t = temporalActivity(frames, W, H);
  let n = 0;
  for (const v of t) if (v < STATIC_STD) n++;
  return n / t.length >= STATIC_SHARE ? "composite" : "camera";
}

/**
 * frames: Uint8Array gray frames (W*H each), about one per second of the chunk.
 * Returns { strength: Float64Array (H/8)*(W/8) in [floor, 1], mode }.
 */
export function strengthMap(frames, W, H, { floor = 0.0, ref = REF, mode = "auto" } = {}) {
  const nbr = Math.floor(H / 8), nbc = Math.floor(W / 8);
  if (!frames.length) throw new Error("strengthMap: no frames");
  if (mode === "auto") mode = contentMode(frames, W, H);
  let s;
  if (mode === "composite") {
    const t = temporalActivity(frames, W, H);
    s = new Float64Array(t.length);
    for (let i = 0; i < t.length; i++) s[i] = Math.min(1, Math.max(0, (t[i] - T_LO) / (T_HI - T_LO)));
  } else {
    let activity = null;
    for (const f of frames) {
      const a = tileActivity(f, W, H);
      if (!activity) activity = a;
      else for (let i = 0; i < a.length; i++) if (a[i] < activity[i]) activity[i] = a[i];
    }
    s = new Float64Array(activity.length);
    for (let i = 0; i < s.length; i++) s[i] = activity[i] / ref;
  }
  const eroded = erode3(s, nbr, nbc);
  const strength = new Float64Array(eroded.length);
  for (let i = 0; i < strength.length; i++) strength[i] = Math.min(1, Math.max(floor, eroded[i]));
  return { strength, mode };
}
