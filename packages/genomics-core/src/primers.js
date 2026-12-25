import { readBoundedText } from './io.js';
import { parseFastaTracks } from './intervals.js';
import { inferFastaTopology, parseSequenceRecord } from './genbank.js';

const R_CAL = 1.9872; // cal / (mol * K)
const T_37C = 310.15; // 37 C in Kelvin

// SantaLucia (1998) PNAS 95:1460-1465 unified DNA nearest-neighbor parameters
// [dH (kcal/mol), dS (cal/(mol*K))] for 5'->3' dinucleotide steps.
const NN_PARAMS = {
  AA: [-7.9, -22.2], TT: [-7.9, -22.2],
  AT: [-7.2, -20.4],
  TA: [-7.2, -21.3],
  CA: [-8.5, -22.7], TG: [-8.5, -22.7],
  GT: [-8.4, -22.4], AC: [-8.4, -22.4],
  CT: [-7.8, -21.0], AG: [-7.8, -21.0],
  GA: [-8.2, -22.2], TC: [-8.2, -22.2],
  CG: [-10.6, -27.2],
  GC: [-9.8, -24.4],
  GG: [-8.0, -19.9], CC: [-8.0, -19.9],
};

// Initiation parameters (SantaLucia 1998 Table 2)
const INIT_GC = [0.1, -2.8];
const INIT_AT = [2.3, 4.1];
const SYMMETRY_DS = -1.4;

// SantaLucia & Hicks (2004) Annu Rev Biophys Biomol Struct 33:415-440 hairpin loop dG37 (kcal/mol)
const HAIRPIN_LOOP_DG37 = {
  3: 3.5, 4: 3.5, 5: 3.3, 6: 4.0, 7: 4.2, 8: 4.3, 9: 4.5, 10: 4.6,
};

const MAX_IN_SILICO_AMPLICONS = 500;
const DUPLEX_INIT_DG37 = 1.96; // SantaLucia & Hicks (2004) Table 1 duplex initiation at 37 C (kcal/mol)

const COMPLEMENT = { A: 'T', T: 'A', C: 'G', G: 'C', N: 'N' };

/**
 * Trim whitespace and uppercase a primer sequence WITHOUT silently deleting degenerate/RNA letters.
 * Callers validate unambiguously against A/C/G/T.
 */
export function cleanPrimerSequence(raw) {
  return String(raw ?? '').toUpperCase().replace(/\s+/g, '');
}

export function reverseComplementDna(seq) {
  let out = '';
  for (let i = seq.length - 1; i >= 0; i--) {
    out += COMPLEMENT[seq[i]] || 'N';
  }
  return out;
}

function isSelfComplementary(seq) {
  return seq.length > 0 && seq === reverseComplementDna(seq);
}

/**
 * Compute SantaLucia (1998) + Owczarzy et al. (2008) salt-corrected melting temperature (Tm, °C).
 * Accounts for monovalent Na+, divalent Mg2+, dNTP chelation of Mg2+, and oligo concentration.
 */
export function calculatePrimerTm(rawSeq, {
  naMm = 50,
  mgMm = 1.5,
  dntpMm = 0.2,
  primerNm = 250,
} = {}) {
  const seq = cleanPrimerSequence(rawSeq);
  if (seq.length < 6) {
    throw new Error(`Primer "${rawSeq}" is too short (${seq.length} nt; minimum 6 nt).`);
  }
  const badChars = [...new Set(seq.replace(/[ACGT]/g, '').split(''))];
  if (badChars.length > 0) {
    throw new Error(`Primer "${rawSeq}" contains non-ACGT character(s) (${badChars.join(', ')}); Tm and PCR require unambiguous DNA bases A, C, G, T.`);
  }

  let dH = 0; // kcal/mol
  let dS = 0; // cal/(mol*K)
  let gcCount = 0;
  for (let i = 0; i < seq.length; i++) {
    if (seq[i] === 'G' || seq[i] === 'C') gcCount += 1;
    if (i < seq.length - 1) {
      const step = NN_PARAMS[seq.slice(i, i + 2)];
      dH += step[0];
      dS += step[1];
    }
  }

  const first = seq[0];
  const last = seq[seq.length - 1];
  const init1 = first === 'G' || first === 'C' ? INIT_GC : INIT_AT;
  const init2 = last === 'G' || last === 'C' ? INIT_GC : INIT_AT;
  dH += init1[0] + init2[0];
  dS += init1[1] + init2[1];

  const selfComp = isSelfComplementary(seq);
  if (selfComp) dS += SYMMETRY_DS;

  const ctM = Math.max(1e-12, primerNm * 1e-9);
  const ctTerm = selfComp ? ctM : ctM / 4;
  const invTm1M = (dS + R_CAL * Math.log(ctTerm)) / (dH * 1000);

  // Owczarzy et al. (2008) Biochemistry 47:5336-5353
  const monM = Math.max(1e-6, naMm * 1e-3);
  const freeMgMm = Math.max(0, mgMm - dntpMm);
  const mgM = freeMgMm * 1e-3;
  const fGC = gcCount / seq.length;
  const nBp = seq.length;

  let invTm;
  if (mgM <= 0) {
    // Owczarzy 2004 monovalent correction (Eq. 22)
    const lnMon = Math.log(monM);
    invTm = invTm1M + (4.29 * fGC - 3.95) * 1e-5 * lnMon + 9.40e-6 * lnMon * lnMon;
  } else {
    const ratio = Math.sqrt(mgM) / monM;
    const lnMg = Math.log(mgM);
    const invTmMg = (a, d, g) => (
      invTm1M
      + a
      - 9.11e-6 * lnMg
      + fGC * (6.26e-5 + d * lnMg)
      + (1 / (2 * (nBp - 1))) * (-4.82e-4 + 5.25e-4 * lnMg + g * lnMg * lnMg)
    );
    if (ratio < 0.22) {
      // Monovalent dominant regime (Owczarzy 2008 Eq. 4)
      const lnMon = Math.log(monM);
      invTm = invTm1M + (4.29 * fGC - 3.95) * 1e-5 * lnMon + 9.40e-6 * lnMon * lnMon;
    } else if (ratio < 6.0) {
      // Mixed monovalent + divalent regime (Owczarzy 2008 Eq. 18–20)
      const a = 3.92e-5 * (0.843 - 0.352 * Math.sqrt(monM) * Math.log(monM));
      const d = 1.42e-5 * (1.279 - 4.03e-3 * Math.log(monM) - 8.03e-3 * Math.log(monM) ** 2);
      const g = 8.31e-5 * (0.486 - 0.258 * Math.log(monM) + 5.25e-3 * Math.log(monM) ** 3);
      invTm = invTmMg(a, d, g);
    } else {
      // Divalent dominant regime (Owczarzy 2008 Eq. 16)
      invTm = invTmMg(3.92e-5, 1.42e-5, 8.31e-5);
    }
  }

  const tmC = (1 / invTm) - 273.15;
  const dG37 = dH - (T_37C * dS) / 1000;

  // 3' GC clamp & homopolymer checks
  const tail5 = seq.slice(-5);
  const gcClamp3 = (tail5.match(/[GC]/g) || []).length;
  let maxHomopolymer = 1;
  let run = 1;
  for (let i = 1; i < seq.length; i++) {
    if (seq[i] === seq[i - 1]) {
      run += 1;
      if (run > maxHomopolymer) maxHomopolymer = run;
    } else {
      run = 1;
    }
  }

  return {
    sequence: seq,
    length: seq.length,
    gcPercent: (gcCount / seq.length) * 100,
    tmC,
    dH,
    dS,
    dG37,
    gcClamp3,
    maxHomopolymer,
    freeMgMm,
  };
}

function stemDeltaG37(stem5to3) {
  if (stem5to3.length < 2) return 0;
  let dH = 0;
  let dS = 0;
  for (let i = 0; i < stem5to3.length - 1; i++) {
    const step = NN_PARAMS[stem5to3.slice(i, i + 2)];
    if (!step) return 0;
    dH += step[0];
    dS += step[1];
  }
  // Terminal AT penalties
  if (stem5to3[0] === 'A' || stem5to3[0] === 'T') {
    dH += 2.2;
    dS += 6.9;
  }
  const last = stem5to3[stem5to3.length - 1];
  if (last === 'A' || last === 'T') {
    dH += 2.2;
    dS += 6.9;
  }
  return dH - (T_37C * dS) / 1000;
}

function hairpinLoopPenalty(loopLen) {
  if (HAIRPIN_LOOP_DG37[loopLen] !== undefined) return HAIRPIN_LOOP_DG37[loopLen];
  // SantaLucia & Hicks (2004) Eq. 3: dG37(n) = dG37(10) + 2.44 * R * T * ln(n / 10)
  return 4.6 + (2.44 * R_CAL * T_37C / 1000) * Math.log(loopLen / 10);
}

/**
 * Screen a primer for the strongest ungapped stem-loop hairpin structure at 37 °C.
 */
export function screenHairpin(rawSeq, { minStem = 3, minLoop = 3 } = {}) {
  const seq = cleanPrimerSequence(rawSeq);
  const n = seq.length;
  let best = null;

  for (let i = 0; i < n; i++) {
    for (let j = i + minLoop + 2 * minStem - 1; j < n; j++) {
      let stemLen = 0;
      // Preserve at least `minLoop` unpaired bases between the inner ends of the stem.
      while (j - i - 2 * stemLen - 1 >= minLoop && COMPLEMENT[seq[i + stemLen]] === seq[j - stemLen]) {
        stemLen += 1;
      }
      if (stemLen < minStem) continue;
      const loopLen = (j - stemLen) - (i + stemLen) + 1;
      if (loopLen < minLoop) continue;
      const stemSeq = seq.slice(i, i + stemLen);
      const dG37 = stemDeltaG37(stemSeq) + hairpinLoopPenalty(loopLen);
      const involves3Prime = j >= n - 3;
      if (!best || dG37 < best.dG37) {
        best = {
          dG37,
          stemStart: i,
          stemEnd: j,
          stemLength: stemLen,
          loopLength: loopLen,
          stemSeq,
          loopSeq: seq.slice(i + stemLen, j - stemLen + 1),
          involves3Prime,
          diagram: [
            `5'-${seq.slice(0, i + stemLen)} ${seq.slice(i + stemLen, i + stemLen + Math.ceil(loopLen / 2))}`,
            `   ${' '.repeat(i)}${'|'.repeat(stemLen)}`,
            `3'-${seq.slice(j - stemLen + 1).split('').reverse().join('')} ${seq.slice(i + stemLen + Math.ceil(loopLen / 2), j - stemLen + 1).split('').reverse().join('')}`,
          ].join('\n'),
        };
      }
    }
  }

  return best || {
    dG37: 0,
    stemLength: 0,
    loopLength: 0,
    involves3Prime: false,
    diagram: 'No stable hairpin detected (stem < 3 bp).',
  };
}

/**
 * Screen two primers (5'->3') for the strongest ungapped duplex (homodimer or heterodimer) at 37 °C.
 * Explicitly flags 3'-end complementarity that can be extended by DNA polymerase.
 */
export function screenDimer(rawA, rawB, { minRun = 3 } = {}) {
  const a = cleanPrimerSequence(rawA);
  const b = cleanPrimerSequence(rawB);
  const bRev = b.split('').reverse().join(''); // 3'->5' orientation of B
  const nA = a.length;
  const nB = bRev.length;
  let best = null;

  // Slide bRev across a: offset = start index of bRev[0] relative to a[0]
  for (let offset = -(nB - 1); offset < nA; offset++) {
    const startA = Math.max(0, offset);
    const endA = Math.min(nA, offset + nB);
    const overlapLen = endA - startA;
    if (overlapLen < minRun) continue;

    // Scan contiguous Watson-Crick runs inside this alignment register.
    let runStart = -1;
    let totalBestRunDG = 0;
    let maxRunLen = 0;
    let bestRun3Prime = false;
    let matchLine = '';

    for (let ia = startA; ia < endA; ia++) {
      const ibRev = ia - offset;
      const isMatch = COMPLEMENT[a[ia]] === bRev[ibRev];
      matchLine += isMatch ? '|' : ' ';
      if (isMatch) {
        if (runStart === -1) runStart = ia;
      } else if (runStart !== -1) {
        const len = ia - runStart;
        if (len >= minRun) {
          const dG = stemDeltaG37(a.slice(runStart, ia)) + DUPLEX_INIT_DG37;
          if (dG < totalBestRunDG) {
            totalBestRunDG = dG;
            maxRunLen = len;
            const runEndA = ia - 1;
            const runStartBRev = runStart - offset; // index 0 of bRev is 3' end of B!
            bestRun3Prime = (runEndA >= nA - 2) || (runStartBRev <= 1);
          }
        }
        runStart = -1;
      }
    }
    if (runStart !== -1) {
      const len = endA - runStart;
      if (len >= minRun) {
        const dG = stemDeltaG37(a.slice(runStart, endA)) + DUPLEX_INIT_DG37;
        if (dG < totalBestRunDG) {
          totalBestRunDG = dG;
          maxRunLen = len;
          const runEndA = endA - 1;
          const runStartBRev = runStart - offset;
          bestRun3Prime = (runEndA >= nA - 2) || (runStartBRev <= 1);
        }
      }
    }

    if (maxRunLen >= minRun && (!best || totalBestRunDG < best.dG37)) {
      const padA = Math.max(0, -offset);
      const padB = Math.max(0, offset);
      const padM = Math.max(padA, padB);
      best = {
        dG37: totalBestRunDG,
        maxRunLen,
        involves3Prime: bestRun3Prime,
        offset,
        diagram: [
          `5'-${' '.repeat(padA)}${a}-3'`,
          `   ${' '.repeat(padM)}${matchLine}`,
          `3'-${' '.repeat(padB)}${bRev}-5'`,
        ].join('\n'),
      };
    }
  }

  return best || {
    dG37: 0,
    maxRunLen: 0,
    involves3Prime: false,
    diagram: 'No contiguous >= 3 bp duplex detected.',
  };
}

function findBindingSites(templateSeq, primer5to3, { maxMismatches = 2, require3PrimeMatch = 3, isCircular = false } = {}) {
  const sites = [];
  const pLen = primer5to3.length;
  const tLen = templateSeq.length;
  if (pLen === 0 || tLen < pLen) return sites;

  const scanSeq = isCircular ? templateSeq + templateSeq.slice(0, pLen - 1) : templateSeq;
  const maxStart = isCircular ? tLen : tLen - pLen + 1;
  const rcPrimer = reverseComplementDna(primer5to3);

  // Forward (+) strand: primer 5'->3' matches scanSeq directly; 3' end is at i + pLen - 1
  for (let i = 0; i < maxStart; i++) {
    let mm = 0;
    let mm3 = 0;
    for (let k = 0; k < pLen; k++) {
      if (scanSeq[i + k] !== primer5to3[k]) {
        mm += 1;
        if (k >= pLen - require3PrimeMatch) mm3 += 1;
        if (mm > maxMismatches || mm3 > 0) break;
      }
    }
    if (mm <= maxMismatches && mm3 === 0) {
      sites.push({ start: i, end: (i + pLen) % tLen || tLen, strand: '+', mismatches: mm, binding3PrimePos: i + pLen - 1 });
    }
  }

  // Reverse (-) strand: rcPrimer matches scanSeq; primer's 3' end corresponds to index i (5' of rcPrimer)
  for (let i = 0; i < maxStart; i++) {
    let mm = 0;
    let mm3 = 0;
    for (let k = 0; k < pLen; k++) {
      if (scanSeq[i + k] !== rcPrimer[k]) {
        mm += 1;
        if (k < require3PrimeMatch) mm3 += 1;
        if (mm > maxMismatches || mm3 > 0) break;
      }
    }
    if (mm <= maxMismatches && mm3 === 0) {
      sites.push({ start: i, end: (i + pLen) % tLen || tLen, strand: '-', mismatches: mm, binding3PrimePos: i });
    }
  }
  return sites;
}

/**
 * Perform bounded in-silico PCR on one or more template contigs using forward & reverse primers.
 * Caps retained amplicons (`maxAmplicons`) so repetitive templates cannot exhaust browser memory.
 */
export function runInSilicoPcr(templates, forwardPrimer, reversePrimer, {
  maxAmpliconBp = 5000,
  maxMismatches = 2,
  maxAmplicons = MAX_IN_SILICO_AMPLICONS,
} = {}) {
  const fwd = cleanPrimerSequence(forwardPrimer);
  const rev = cleanPrimerSequence(reversePrimer);
  const cap = Math.max(1, Number.isFinite(maxAmplicons) ? Math.floor(maxAmplicons) : MAX_IN_SILICO_AMPLICONS);
  const candidates = [];
  const bindingSummary = [];
  let truncatedAmplicons = false;
  let totalCandidates = 0;
  let overLimitCount = 0;
  let shortestOverLimit = null;

  for (const tpl of templates) {
    const seq = tpl.sequence.toUpperCase();
    const tLen = seq.length;
    const fSites = findBindingSites(seq, fwd, { maxMismatches, isCircular: Boolean(tpl.isCircular) });
    const rSites = findBindingSites(seq, rev, { maxMismatches, isCircular: Boolean(tpl.isCircular) });
    bindingSummary.push({
      chrom: tpl.chrom,
      length: tLen,
      isCircular: Boolean(tpl.isCircular),
      forwardHits: fSites.length,
      reverseHits: rSites.length,
    });

    const allPlus = [
      ...fSites.filter((s) => s.strand === '+').map((s) => ({ ...s, primer: 'F' })),
      ...rSites.filter((s) => s.strand === '+').map((s) => ({ ...s, primer: 'R' })),
    ];
    const allMinus = [
      ...fSites.filter((s) => s.strand === '-').map((s) => ({ ...s, primer: 'F' })),
      ...rSites.filter((s) => s.strand === '-').map((s) => ({ ...s, primer: 'R' })),
    ];

    const compareCandidates = (a, b) => (
      a.mismatches - b.mismatches
      || a.length - b.length
      || a.start - b.start
    );

    for (const p of allPlus) {
      for (const m of allMinus) {
        const mLen = m.primer === 'F' ? fwd.length : rev.length;
        const ampLen = m.start >= p.start
          ? (m.start + mLen) - p.start
          : (tpl.isCircular ? (tLen - p.start) + m.start + mLen : -1);
        if (ampLen <= 0 || ampLen < Math.max(fwd.length, rev.length)) continue;
        const totalMm = p.mismatches + m.mismatches;
        if (ampLen > maxAmpliconBp) {
          overLimitCount += 1;
          const candidateOver = {
            chrom: tpl.chrom,
            start: p.start,
            end: (p.start + ampLen) % tLen || tLen,
            length: ampLen,
            pairType: `${p.primer}(+)-${m.primer}(-)`,
            mismatches: totalMm,
          };
          if (
            !shortestOverLimit
            || candidateOver.mismatches < shortestOverLimit.mismatches
            || (candidateOver.mismatches === shortestOverLimit.mismatches && candidateOver.length < shortestOverLimit.length)
          ) {
            shortestOverLimit = candidateOver;
          }
          continue;
        }
        totalCandidates += 1;
        candidates.push({
          tpl,
          chrom: tpl.chrom,
          start: p.start,
          end: (p.start + ampLen) % tLen || tLen,
          length: ampLen,
          pairType: `${p.primer}(+)-${m.primer}(-)`,
          mismatches: totalMm,
        });
        // Periodically compact to the top `cap` lowest-mismatch shortest candidates
        // so repetitive templates stay bounded in memory without dropping perfect matches.
        if (candidates.length >= cap * 2) {
          candidates.sort(compareCandidates);
          candidates.length = cap;
          truncatedAmplicons = true;
        }
      }
    }
  }

  candidates.sort((a, b) => a.mismatches - b.mismatches || a.length - b.length || a.start - b.start);
  if (candidates.length > cap) {
    candidates.length = cap;
    truncatedAmplicons = true;
  }
  const amplicons = candidates.map((c) => {
    const seq = c.tpl.sequence.toUpperCase();
    const tLen = seq.length;
    const rawAmp = c.start + c.length <= tLen
      ? seq.slice(c.start, c.start + c.length)
      : (seq.slice(c.start) + seq.slice(0, c.length - (tLen - c.start)));
    const gc = ((rawAmp.match(/[GC]/g) || []).length / rawAmp.length) * 100;
    return {
      chrom: c.chrom,
      start: c.start,
      end: c.end,
      length: c.length,
      pairType: c.pairType,
      mismatches: c.mismatches,
      gcPercent: gc,
      sequence: rawAmp,
    };
  });

  return { amplicons, bindingSummary, truncatedAmplicons, totalCandidates, overLimitCount, shortestOverLimit };
}

/**
 * Complete Primer Check pipeline: SantaLucia/Owczarzy Tm, hairpins, dimers, QC flags, and in-silico PCR.
 */
export async function analyzePrimers(templateFile, {
  forwardPrimer,
  reversePrimer,
  naMm = 50,
  mgMm = 1.5,
  dntpMm = 0.2,
  primerNm = 250,
  maxAmpliconBp = 5000,
  maxMismatches = 2,
  topology = 'auto',
  signal,
} = {}) {
  const fwdStats = calculatePrimerTm(forwardPrimer, { naMm, mgMm, dntpMm, primerNm });
  const revStats = calculatePrimerTm(reversePrimer, { naMm, mgMm, dntpMm, primerNm });
  const fwdHairpin = screenHairpin(fwdStats.sequence);
  const revHairpin = screenHairpin(revStats.sequence);
  const fwdHomodimer = screenDimer(fwdStats.sequence, fwdStats.sequence);
  const revHomodimer = screenDimer(revStats.sequence, revStats.sequence);
  const heterodimer = screenDimer(fwdStats.sequence, revStats.sequence);

  const deltaTmC = Math.abs(fwdStats.tmC - revStats.tmC);
  const flags = [];
  if (deltaTmC > 5) flags.push({ severity: 'warn', message: `Primer ΔTm is ${deltaTmC.toFixed(1)} °C (> 5 °C).` });
  for (const [label, st, hp, hd] of [
    ['Forward', fwdStats, fwdHairpin, fwdHomodimer],
    ['Reverse', revStats, revHairpin, revHomodimer],
  ]) {
    if (st.gcPercent < 40 || st.gcPercent > 60) {
      flags.push({ severity: 'warn', message: `${label} GC% is ${st.gcPercent.toFixed(1)}% (typical target 40–60%).` });
    }
    if (st.gcClamp3 >= 4) {
      flags.push({ severity: 'warn', message: `${label} 3' end has ${st.gcClamp3}/5 G/C bases (risk of non-specific binding).` });
    }
    if (st.maxHomopolymer >= 4) {
      flags.push({ severity: 'warn', message: `${label} contains a ${st.maxHomopolymer}-nt homopolymer run.` });
    }
    if (hp.dG37 <= -2.0) {
      flags.push({ severity: hp.involves3Prime ? 'fail' : 'warn', message: `${label} hairpin ΔG = ${hp.dG37.toFixed(1)} kcal/mol${hp.involves3Prime ? ' (3′-anchored)' : ''}.` });
    }
    if (hd.dG37 <= -5.0) {
      flags.push({ severity: hd.involves3Prime ? 'fail' : 'warn', message: `${label} homodimer ΔG = ${hd.dG37.toFixed(1)} kcal/mol${hd.involves3Prime ? ' (3′-extensible)' : ''}.` });
    }
  }
  if (heterodimer.dG37 <= -5.0) {
    flags.push({
      severity: heterodimer.involves3Prime ? 'fail' : 'warn',
      message: `F-R heterodimer ΔG = ${heterodimer.dG37.toFixed(1)} kcal/mol${heterodimer.involves3Prime ? ' (3′-extensible)' : ''}.`,
    });
  }

  let templates = [];
  const warnings = [];
  const topoMode = topology === 'circular' || topology === 'linear' ? topology : 'auto';
  if (templateFile) {
    const text = typeof templateFile === 'string' ? templateFile : await readBoundedText(templateFile, { signal });
    const name = typeof templateFile === 'string' ? 'template.fasta' : (templateFile?.name || 'template.fasta');
    if (/^LOCUS\s+/m.test(text)) {
      const gb = parseSequenceRecord(text);
      const isCircular = topoMode === 'circular' ? true : topoMode === 'linear' ? false : gb.topology === 'circular';
      templates = [{
        chrom: gb.name || name,
        length: gb.sequence.length,
        isCircular,
        sequence: gb.sequence,
      }];
    } else {
      const fa = parseFastaTracks(text, { name });
      templates = fa.records.filter((r) => r.length > 0).map((r) => ({
        ...r,
        isCircular: topoMode === 'circular'
          ? true
          : topoMode === 'linear'
            ? false
            : inferFastaTopology(r.description || '') === 'circular',
      }));
      warnings.push(...fa.warnings);
    }
    if (!templates.length) {
      throw new Error(`No valid FASTA or GenBank DNA sequence was found in "${name}".`);
    }
  }

  const pcr = templates.length
    ? runInSilicoPcr(templates, fwdStats.sequence, revStats.sequence, { maxAmpliconBp, maxMismatches })
    : { amplicons: [], bindingSummary: [], truncatedAmplicons: false, totalCandidates: 0, overLimitCount: 0, shortestOverLimit: null };

  if (pcr.truncatedAmplicons) {
    warnings.push(`In-silico PCR found ${pcr.totalCandidates.toLocaleString()} candidate amplicons; capped output at ${pcr.amplicons.length}.`);
  }

  if (templates.length && pcr.amplicons.length === 0) {
    if (pcr.overLimitCount > 0 && pcr.shortestOverLimit) {
      flags.push({
        severity: 'fail',
        message: `No in-silico PCR amplicon predicted within the ${maxAmpliconBp.toLocaleString()} bp max product limit (shortest candidate is ${pcr.shortestOverLimit.length.toLocaleString()} bp on ${pcr.shortestOverLimit.chrom}; increase Max product to include it).`,
      });
    } else {
      flags.push({
        severity: 'fail',
        message: `No in-silico PCR amplicon predicted on the loaded template (max product ${maxAmpliconBp.toLocaleString()} bp, max mismatches ${maxMismatches}).`,
      });
    }
  } else if (pcr.amplicons.length > 1) {
    flags.push({ severity: 'warn', message: `${pcr.amplicons.length} amplicons predicted (possible off-target amplification).` });
  }

  return {
    conditions: { naMm, mgMm, dntpMm, primerNm, freeMgMm: fwdStats.freeMgMm, maxAmpliconBp, maxMismatches, topology: topoMode },
    forward: { ...fwdStats, hairpin: fwdHairpin, homodimer: fwdHomodimer },
    reverse: { ...revStats, hairpin: revHairpin, homodimer: revHomodimer },
    heterodimer,
    deltaTmC,
    templates: templates.map(({ chrom, length, isCircular }) => ({ chrom, length, isCircular })),
    amplicons: pcr.amplicons,
    overLimitAmpliconCount: pcr.overLimitCount,
    shortestOverLimit: pcr.shortestOverLimit,
    bindingSummary: pcr.bindingSummary,
    flags,
    warnings,
  };
}
