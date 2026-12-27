export const fieldMapRequired = {
  b1_afi: ['nominalFlipDeg', 'tr1Ms', 'tr2Ms'],
  b1_dam: ['nominalFlipDeg'],
  b0_dual_echo: ['deltaTeMs', 'fieldStrengthT'],
  b1_bloch_siegert: [],
};

function posNum(v) {
  return typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : null;
}

function scanTimes(meta) {
  if (!meta) return {};
  const out = {};
  if (posNum(meta.FlipAngle)) out.nominalFlipDeg = meta.FlipAngle;
  if (posNum(meta.MagneticFieldStrength)) out.fieldStrengthT = meta.MagneticFieldStrength;
  if (posNum(meta.RepetitionTimeExcitation)) out.excitationMs = meta.RepetitionTimeExcitation * 1000;
  if (posNum(meta.RepetitionTime)) out.trMs = meta.RepetitionTime * 1000;
  else if (posNum(meta.RepetitionTimeMs)) out.trMs = meta.RepetitionTimeMs;
  if (posNum(meta.RepetitionTime1)) out.tr1Ms = meta.RepetitionTime1 * 1000;
  else if (posNum(meta.RepetitionTime1Ms)) out.tr1Ms = meta.RepetitionTime1Ms;
  if (posNum(meta.RepetitionTime2)) out.tr2Ms = meta.RepetitionTime2 * 1000;
  else if (posNum(meta.RepetitionTime2Ms)) out.tr2Ms = meta.RepetitionTime2Ms;
  if (Array.isArray(meta.RepetitionTimeExcitation) && meta.RepetitionTimeExcitation.length >= 2) {
    const r1 = posNum(meta.RepetitionTimeExcitation[0]);
    const r2 = posNum(meta.RepetitionTimeExcitation[1]);
    if (r1 && r2) {
      out.tr1Ms = r1 * 1000;
      out.tr2Ms = r2 * 1000;
    }
  }
  if (posNum(meta.EchoTimeMs)) out.teMs = meta.EchoTimeMs;
  else if (posNum(meta.EchoTime)) out.teMs = meta.EchoTime * 1000;
  if (posNum(meta.DeltaTeMs)) out.deltaTeMs = meta.DeltaTeMs;
  else if (posNum(meta.EchoTime1) && posNum(meta.EchoTime2)) {
    const dt = meta.EchoTime2 - meta.EchoTime1;
    if (dt > 0) out.deltaTeMs = dt * 1000;
  }
  return out;
}

export function fieldMapSettings(primary, secondary) {
  const first = scanTimes(primary);
  const second = scanTimes(secondary);
  const paired = second.teMs - first.teMs;
  return {
    nominalFlipDeg: first.nominalFlipDeg,
    tr1Ms: first.tr1Ms ?? first.excitationMs ?? first.trMs,
    tr2Ms: second.tr2Ms ?? second.excitationMs ?? first.tr2Ms ?? second.trMs,
    deltaTeMs: Number.isFinite(paired) ? paired : first.deltaTeMs,
    fieldStrengthT: first.fieldStrengthT ?? second.fieldStrengthT,
  };
}
