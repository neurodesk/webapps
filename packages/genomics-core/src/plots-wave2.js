import {
  prepareCanvas,
  readGenomicsPalette,
  setCanvasHitRegions,
  placeLabelsWithoutOverlap,
  truncateTextToWidth,
  integerTicks,
} from './plots.js';
import { packIntervalRows } from './intervals.js';
import { sameChromName } from './indexed.js';

function seriesColors(palette) {
  return [
    palette.strandFwd,
    palette.sigUp,
    palette.qualityHigh,
    palette.strandRev,
    palette.qualityMid,
    palette.primary,
    palette.baseC,
    palette.baseT,
  ];
}

function drawShape(ctx, shapeIdx, cx, cy, r) {
  ctx.beginPath();
  const s = shapeIdx % 4;
  if (s === 0) {
    ctx.arc(cx, cy, r, 0, Math.PI * 2);
  } else if (s === 1) {
    ctx.rect(cx - r, cy - r, r * 2, r * 2);
  } else if (s === 2) {
    ctx.moveTo(cx, cy - r * 1.15);
    ctx.lineTo(cx + r * 1.1, cy + r);
    ctx.lineTo(cx - r * 1.1, cy + r);
    ctx.closePath();
  } else {
    ctx.moveTo(cx, cy - r * 1.15);
    ctx.lineTo(cx + r * 1.15, cy);
    ctx.lineTo(cx, cy + r * 1.15);
    ctx.lineTo(cx - r * 1.15, cy);
    ctx.closePath();
  }
  ctx.fill();
  ctx.stroke();
}

function hexToRgb(hex) {
  const m = String(hex ?? '').trim().match(/^#([0-9a-f]{6})$/i);
  if (!m) return [120, 140, 160];
  const n = Number.parseInt(m[1], 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}

function mixColor(hexA, hexB, t) {
  const [r1, g1, b1] = hexToRgb(hexA);
  const [r2, g2, b2] = hexToRgb(hexB);
  const clamped = Math.max(0, Math.min(1, t));
  const r = Math.round(r1 + (r2 - r1) * clamped);
  const g = Math.round(g1 + (g2 - g1) * clamped);
  const b = Math.round(b1 + (b2 - b1) * clamped);
  return `rgb(${r} ${g} ${b})`;
}

const GFF_CHILD_TYPES = new Set([
  'exon',
  'cds',
  'five_prime_utr',
  'three_prime_utr',
  'utr',
  '5_utr',
  '3_utr',
  'start_codon',
  'stop_codon',
]);
const GFF_TRANSCRIPT_TYPES = new Set([
  'mrna',
  'transcript',
  'lnc_rna',
  'ncrna',
  'trna',
  'rrna',
  'snorna',
  'mirna',
  'snrna',
  'primary_transcript',
  'processed_transcript',
  'pseudogenic_transcript',
]);
const GFF_GENE_TYPES = new Set(['gene', 'pseudogene', 'ncrna_gene']);

const GFF_GROUPED_CACHE = new WeakMap();

function normalizeChromKey(chrom) {
  if (!chrom) return '';
  const str = String(chrom);
  return str.startsWith('chr') && str.length > 3 ? str.slice(3) : str;
}

function extractParentIds(feature) {
  if (!feature) return [];
  if (Array.isArray(feature.parents)) {
    return feature.parents.map((s) => String(s).trim()).filter(Boolean);
  }
  if (feature.parent) {
    return String(feature.parent)
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
  }
  return [];
}

function groupGffTranscripts(allFeatures) {
  const featureById = new Map();
  const geneMetaById = new Map();
  for (const f of allFeatures) {
    const t = String(f.type || '').toLowerCase();
    if (f.id && !GFF_CHILD_TYPES.has(t)) {
      if (!featureById.has(f.id) || GFF_TRANSCRIPT_TYPES.has(t)) {
        featureById.set(f.id, f);
      }
    }
    if (f.id && GFF_GENE_TYPES.has(t)) geneMetaById.set(f.id, f);
  }

  const groupsByParent = new Map();
  const standalone = [];

  for (const f of allFeatures) {
    const t = String(f.type || '').toLowerCase();
    if (!GFF_CHILD_TYPES.has(t)) continue;
    const parentIds = extractParentIds(f);
    if (!parentIds.length) {
      standalone.push(f);
      continue;
    }
    for (const pid of parentIds) {
      let grp = groupsByParent.get(pid);
      if (!grp) {
        grp = {
          pid,
          chrom: f.chrom,
          strand: f.strand,
          start: f.start,
          end: f.end,
          firstName: f.name || pid,
          exons: [],
          cds: [],
          utrs: [],
          codons: [],
          childCount: 0,
        };
        groupsByParent.set(pid, grp);
      }
      if (f.start < grp.start) grp.start = f.start;
      if (f.end > grp.end) grp.end = f.end;
      if (t === 'cds') grp.cds.push(f);
      else if (t === 'exon') grp.exons.push(f);
      else if (t === 'start_codon' || t === 'stop_codon') grp.codons.push(f);
      else grp.utrs.push(f);
      grp.childCount += 1;
    }
  }

  const absorbedParentIds = new Set();
  const genesWithTranscripts = new Set();
  const models = [];

  for (const [pid, grp] of groupsByParent.entries()) {
    const txMeta = featureById.get(pid);
    if (txMeta) absorbedParentIds.add(pid);

    const candidateGeneIds = extractParentIds(txMeta).filter((id) => id !== pid);
    if (txMeta?.attributes?.gene_id && !candidateGeneIds.includes(txMeta.attributes.gene_id)) {
      candidateGeneIds.push(txMeta.attributes.gene_id);
    }
    let geneMeta = null;
    for (const gid of candidateGeneIds) {
      if (geneMetaById.has(gid)) {
        genesWithTranscripts.add(gid);
        if (!geneMeta) geneMeta = geneMetaById.get(gid);
      }
    }
    if (!geneMeta && geneMetaById.has(pid)) {
      geneMeta = geneMetaById.get(pid);
      genesWithTranscripts.add(pid);
    }

    const start = txMeta ? Math.min(txMeta.start, grp.start) : grp.start;
    const end = txMeta ? Math.max(txMeta.end, grp.end) : grp.end;
    const name = txMeta?.name || geneMeta?.name || grp.firstName || pid;
    models.push({
      chrom: txMeta?.chrom || grp.chrom,
      start,
      end,
      strand: txMeta?.strand || grp.strand,
      name,
      geneName: geneMeta?.name || null,
      type: 'transcript',
      isCompositeTranscript: true,
      exons: grp.exons,
      cds: grp.cds,
      utrs: grp.utrs,
      codons: grp.codons,
      childCount: grp.childCount,
    });
  }

  for (const f of allFeatures) {
    const t = String(f.type || '').toLowerCase();
    if (GFF_CHILD_TYPES.has(t)) continue;
    if (f.id && absorbedParentIds.has(f.id)) continue;
    if (GFF_GENE_TYPES.has(t) && f.id && genesWithTranscripts.has(f.id)) continue;
    standalone.push(f);
  }

  return [...models, ...standalone];
}

function getGroupedGffForChrom(features, chrom) {
  if (!Array.isArray(features) || !features.length || !chrom) return [];
  let entry = GFF_GROUPED_CACHE.get(features);
  if (!entry || entry.length !== features.length) {
    const rawByChrom = new Map();
    for (let i = 0; i < features.length; i++) {
      const f = features[i];
      if (!f || !f.chrom) continue;
      const key = normalizeChromKey(f.chrom);
      let list = rawByChrom.get(key);
      if (!list) {
        list = [];
        rawByChrom.set(key, list);
      }
      list.push(f);
    }
    entry = { length: features.length, rawByChrom, groupedByChrom: new Map() };
    GFF_GROUPED_CACHE.set(features, entry);
  }
  const key = normalizeChromKey(chrom);
  let grouped = entry.groupedByChrom.get(key);
  if (!grouped) {
    const raw = entry.rawByChrom.get(key);
    grouped = raw ? groupGffTranscripts(raw) : [];
    entry.groupedByChrom.set(key, grouped);
  }
  return grouped;
}

function formatCompactBp(bp) {
  if (bp >= 1_000_000) return `${(bp / 1_000_000).toFixed(1)} Mb`;
  if (bp >= 1_000) return `${(bp / 1_000).toFixed(1)} kb`;
  return `${Math.round(bp)} bp`;
}

/**
 * Draw multi-track genome browser (ruler, FASTA sequence if zoomed in, GFF3 gene/exon/CDS models,
 * BED intervals, and bedGraph signal tracks).
 */
export function drawGenomeTracks(canvas, { tracks, region, palette = readGenomicsPalette(), width, height } = {}) {
  const { ctx, width: w, height: h } = prepareCanvas(canvas, { width, height });
  ctx.fillStyle = palette.bg;
  ctx.fillRect(0, 0, w, h);

  if (!tracks?.length || !region) return;
  const { chrom, start, end } = region;
  const span = Math.max(1, end - start);
  const pad = { left: 96, right: 24, top: 52, bottom: 24 };
  const plotW = Math.max(80, w - pad.left - pad.right);
  const xOf = (pos) => pad.left + ((pos - start) / span) * plotW;

  // Header & coordinate ruler (separated vertically so ticks never touch the title)
  ctx.fillStyle = palette.text;
  ctx.font = '600 12px system-ui, sans-serif';
  ctx.textAlign = 'left';
  ctx.fillText(`${chrom}:${(start + 1).toLocaleString()}-${end.toLocaleString()} (${span.toLocaleString()} bp)`, pad.left, 16);

  const rulerY = 42;
  ctx.strokeStyle = palette.border;
  ctx.lineWidth = 1;
  ctx.beginPath();
  ctx.moveTo(pad.left, rulerY);
  ctx.lineTo(pad.left + plotW, rulerY);
  ctx.stroke();

  const start1 = start + 1;
  const end1 = Math.max(start1, end);
  ctx.fillStyle = palette.textMuted;
  ctx.font = '10px ui-monospace, monospace';
  if (end1 === start1) {
    const tx = pad.left;
    ctx.beginPath();
    ctx.moveTo(tx, rulerY - 4);
    ctx.lineTo(tx, rulerY + 4);
    ctx.stroke();
    ctx.textAlign = 'left';
    ctx.fillText(start1.toLocaleString(), tx, rulerY - 7);
  } else {
    const tickCount = Math.min(8, Math.max(2, Math.floor(plotW / 110)), end1 - start1);
    for (let i = 0; i <= tickCount; i++) {
      let labelPos;
      let tx;
      if (i === 0) {
        labelPos = start1;
        tx = pad.left;
      } else if (i === tickCount) {
        labelPos = end1;
        tx = pad.left + plotW;
      } else {
        labelPos = Math.max(start1, Math.min(end1, Math.round(start1 + ((end1 - start1) * i) / tickCount)));
        tx = pad.left + (i / tickCount) * plotW;
      }
      ctx.beginPath();
      ctx.moveTo(tx, rulerY - 4);
      ctx.lineTo(tx, rulerY + 4);
      ctx.stroke();
      ctx.textAlign = i === 0 ? 'left' : (i === tickCount ? 'right' : 'center');
      ctx.fillText(labelPos.toLocaleString(), tx, rulerY - 7);
    }
  }

  const availH = Math.max(80, h - pad.top - pad.bottom);
  const perTrackH = Math.max(44, Math.floor(availH / tracks.length));
  const hitRegions = [];
  const perTrackBudget = Math.max(400, Math.floor(4000 / Math.max(1, tracks.length)));

  tracks.forEach((track, idx) => {
    let trackHitCount = 0;
    const top = pad.top + idx * perTrackH;
    const bodyH = Math.max(26, perTrackH - 8);
    ctx.fillStyle = idx % 2 === 0 ? palette.surface : palette.bg;
    ctx.fillRect(pad.left, top, plotW, bodyH);
    ctx.strokeStyle = palette.border;
    ctx.strokeRect(pad.left, top, plotW, bodyH);

    // Track label on left gutter
    ctx.fillStyle = palette.text;
    ctx.font = '600 11px system-ui, sans-serif';
    ctx.textAlign = 'right';
    const shortName = track.name.length > 14 ? `${track.name.slice(0, 12)}…` : track.name;
    ctx.fillText(shortName, pad.left - 8, top + 16);
    ctx.fillStyle = palette.textDim;
    ctx.font = '10px ui-monospace, monospace';
    ctx.fillText(track.format.toUpperCase(), pad.left - 8, top + 30);

    ctx.save();
    ctx.beginPath();
    ctx.rect(pad.left + 1, top + 1, plotW - 2, bodyH - 2);
    ctx.clip();

    if (track.format === 'bedgraph' || track.format === 'bigwig') {
      const visible = (track.bins || []).filter((b) => sameChromName(b.chrom, chrom) && b.end > start && b.start < end);
      let lo = 0;
      let hi = 1;
      for (const b of visible) {
        if (b.value < lo) lo = b.value;
        if (b.value > hi) hi = b.value;
      }
      if (hi === lo) hi = lo + 1;
      const yOf = (val) => top + bodyH - 4 - ((val - lo) / (hi - lo)) * (bodyH - 12);
      const yZero = yOf(0);
      ctx.strokeStyle = palette.border;
      ctx.beginPath();
      ctx.moveTo(pad.left, yZero);
      ctx.lineTo(pad.left + plotW, yZero);
      ctx.stroke();

      const binStride = Math.max(1, Math.ceil(visible.length / perTrackBudget));
      for (let bi = 0; bi < visible.length; bi++) {
        const b = visible[bi];
        const x1 = xOf(Math.max(start, b.start));
        const x2 = Math.max(x1 + 1.5, xOf(Math.min(end, b.end)));
        const yv = yOf(b.value);
        ctx.fillStyle = b.value >= 0 ? palette.strandFwd : palette.sigUp;
        ctx.fillRect(x1, Math.min(yv, yZero), x2 - x1, Math.max(1.5, Math.abs(yZero - yv)));
        if (bi % binStride === 0 && trackHitCount < perTrackBudget) {
          trackHitCount += 1;
          hitRegions.push({
            kind: 'rect',
            x: x1,
            y: top,
            w: Math.max(3, x2 - x1),
            h: bodyH,
            label: `${track.name} · ${b.chrom}:${(b.start + 1).toLocaleString()}-${b.end.toLocaleString()} · value ${b.value.toFixed(2)}`,
          });
        }
      }
      ctx.fillStyle = palette.textMuted;
      ctx.font = '10px ui-monospace, monospace';
      ctx.textAlign = 'left';
      ctx.fillText(`[${lo.toFixed(1)}, ${hi.toFixed(1)}]`, pad.left + 6, top + 12);
    } else if (track.format === 'fasta') {
      const rec = (track.records || []).find((r) => sameChromName(r.chrom, chrom));
      if (rec) {
        const sub = rec.sequence.slice(start, Math.min(rec.length, end));
        if (span <= 140) {
          const baseW = plotW / span;
          const colorFor = { A: palette.baseA, C: palette.baseC, G: palette.baseG, T: palette.baseT };
          for (let i = 0; i < sub.length; i++) {
            const ch = sub[i];
            const bx = xOf(start + i);
            ctx.fillStyle = colorFor[ch] || palette.textDim;
            ctx.fillRect(bx, top + 6, Math.max(1, baseW - 0.5), bodyH - 12);
            if (baseW >= 8) {
              ctx.fillStyle = palette.bg;
              ctx.font = '700 10px ui-monospace, monospace';
              ctx.textAlign = 'center';
              ctx.fillText(ch, bx + baseW / 2, top + bodyH / 2 + 4);
            }
          }
        } else {
          ctx.fillStyle = palette.textMuted;
          ctx.font = '11px system-ui, sans-serif';
          ctx.textAlign = 'left';
          ctx.fillText(`FASTA ${chrom}: ${rec.length.toLocaleString()} bp (zoom to ≤140 bp for base tiles)`, pad.left + 8, top + bodyH / 2 + 4);
        }
      }
    } else if (track.format === 'vcf') {
      const visible = (track.variants || []).filter((v) => sameChromName(v.chrom, chrom) && v.end > start && v.start < end);
      const midY = top + bodyH * 0.65;
      ctx.strokeStyle = palette.border;
      ctx.beginPath();
      ctx.moveTo(pad.left, midY);
      ctx.lineTo(pad.left + plotW, midY);
      ctx.stroke();
      let lastLabelX = -1e9;
      for (const v of visible) {
        const vx = xOf(Math.max(start, v.start));
        const isPass = !v.filter || v.filter === 'PASS' || v.filter === '.';
        ctx.strokeStyle = isPass ? palette.sigUp : palette.textDim;
        ctx.fillStyle = isPass ? palette.sigUp : palette.textDim;
        ctx.lineWidth = 1.4;
        ctx.beginPath();
        ctx.moveTo(vx, midY);
        ctx.lineTo(vx, top + 14);
        ctx.stroke();
        ctx.beginPath();
        ctx.arc(vx, top + 14, 3.5, 0, Math.PI * 2);
        ctx.fill();
        if (trackHitCount < perTrackBudget) {
          trackHitCount += 1;
          const refAlt = v.ref && v.alt ? ` ${v.ref}>${v.alt}` : '';
          hitRegions.push({
            kind: 'point',
            x: vx,
            y: top + 14,
            r: 4,
            priority: 2,
            label: `${v.name || 'variant'}${refAlt} · ${v.chrom}:${(v.start + 1).toLocaleString()} (${v.filter || '.'})`,
          });
        }
        if (vx - lastLabelX >= 48 && v.name) {
          ctx.fillStyle = palette.text;
          ctx.font = '9px ui-monospace, monospace';
          ctx.textAlign = 'center';
          ctx.fillText(v.name.slice(0, 14), vx, midY + 11);
          lastLabelX = vx;
        }
      }
      if (!visible.length) {
        ctx.fillStyle = palette.textDim;
        ctx.font = '11px system-ui, sans-serif';
        ctx.textAlign = 'left';
        ctx.fillText('No variants in this window.', pad.left + 8, top + bodyH / 2 + 4);
      }
    } else if (track.format === 'bam') {
      const visible = (track.reads || []).filter((r) => sameChromName(r.chrom, chrom) && r.end > start && r.start < end);
      const packed = packIntervalRows(visible, { minGapBp: Math.max(1, Math.ceil(span * 0.004)), maxRows: Math.max(3, Math.floor((bodyH - 8) / 8)) });
      const rowH = Math.min(8, Math.max(3, Math.floor((bodyH - 8) / Math.max(1, packed.rows))));
      for (const r of packed.placed) {
        const x1 = xOf(Math.max(start, r.start));
        const x2 = Math.max(x1 + 2, xOf(Math.min(end, r.end)));
        const y = top + 4 + r.row * (rowH + 1);
        ctx.fillStyle = r.strand === '-' ? palette.strandRev : palette.strandFwd;
        ctx.fillRect(x1, y, x2 - x1, Math.max(2, rowH - 1));
        if (trackHitCount < perTrackBudget) {
          trackHitCount += 1;
          const mq = Number.isFinite(r.mapq) ? ` · MAPQ ${r.mapq}` : '';
          hitRegions.push({
            kind: 'rect',
            x: x1,
            y,
            w: Math.max(4, x2 - x1),
            h: Math.max(4, rowH),
            label: `${r.name || 'read'} (${r.strand || '+'})${mq} · ${r.chrom}:${(r.start + 1).toLocaleString()}-${r.end.toLocaleString()}`,
          });
        }
      }
      if (!visible.length) {
        ctx.fillStyle = palette.textDim;
        ctx.font = '11px system-ui, sans-serif';
        ctx.textAlign = 'left';
        ctx.fillText('No aligned reads in this window.', pad.left + 8, top + bodyH / 2 + 4);
      } else if (packed.overflow > 0) {
        ctx.fillStyle = palette.textDim;
        ctx.font = '10px ui-monospace, monospace';
        ctx.textAlign = 'right';
        ctx.fillText(`+${packed.overflow} more reads`, pad.left + plotW - 6, top + bodyH - 4);
      }
    } else {
      let visible;
      if (track.format === 'gff') {
        const grouped = getGroupedGffForChrom(track.features || [], chrom);
        visible = grouped.filter((iv) => iv.end > start && iv.start < end);
      } else {
        const rawItems = track.intervals || [];
        visible = rawItems.filter((iv) => sameChromName(iv.chrom, chrom) && iv.end > start && iv.start < end);
      }
      const packed = packIntervalRows(visible, {
        minGapBp: Math.ceil(span * 0.01),
        maxRows: Math.max(2, Math.floor((bodyH - 8) / 14)),
      });
      const rowH = Math.min(16, Math.max(8, Math.floor((bodyH - 8) / Math.max(1, packed.rows)) - 1));
      for (const iv of packed.placed) {
        const x1 = xOf(Math.max(start, iv.start));
        const x2 = Math.max(x1 + 3, xOf(Math.min(end, iv.end)));
        const y = top + 5 + iv.row * (rowH + 2);
        const color = iv.strand === '-' ? palette.strandRev : iv.strand === '+' ? palette.strandFwd : palette.primary;
        ctx.fillStyle = color;

        if (iv.isCompositeTranscript) {
          // Genome-browser transcript model: thin intron line, medium exons/UTRs, tall solid CDS
          const midY = y + rowH / 2;
          const intronH = Math.max(1.5, rowH * 0.16);
          ctx.fillRect(x1, midY - intronH / 2, x2 - x1, intronH);

          const exonH = Math.max(4, rowH * 0.56);
          for (const ex of iv.exons) {
            if (ex.end <= start || ex.start >= end) continue;
            const ex1 = xOf(Math.max(start, ex.start));
            const ex2 = Math.max(ex1 + 2, xOf(Math.min(end, ex.end)));
            ctx.fillRect(ex1, midY - exonH / 2, ex2 - ex1, exonH);
          }
          for (const utr of iv.utrs) {
            if (utr.end <= start || utr.start >= end) continue;
            const ux1 = xOf(Math.max(start, utr.start));
            const ux2 = Math.max(ux1 + 2, xOf(Math.min(end, utr.end)));
            ctx.fillRect(ux1, midY - exonH / 2, ux2 - ux1, exonH);
          }
          const cdsH = Math.max(6, rowH * 0.9);
          for (const cd of iv.cds) {
            if (cd.end <= start || cd.start >= end) continue;
            const cx1 = xOf(Math.max(start, cd.start));
            const cx2 = Math.max(cx1 + 2, xOf(Math.min(end, cd.end)));
            ctx.fillRect(cx1, midY - cdsH / 2, cx2 - cx1, cdsH);
          }
          for (const cod of iv.codons || []) {
            if (cod.end <= start || cod.start >= end) continue;
            const cx1 = xOf(Math.max(start, cod.start));
            const cx2 = Math.max(cx1 + 2, xOf(Math.min(end, cod.end)));
            ctx.fillRect(cx1, midY - cdsH / 2, cx2 - cx1, cdsH);
          }

          if (trackHitCount < perTrackBudget) {
            trackHitCount += 1;
            const geneSuffix = iv.geneName && iv.geneName !== iv.name ? ` · ${iv.geneName}` : '';
            const strandLbl = iv.strand ? `, ${iv.strand}` : '';
            hitRegions.push({
              kind: 'rect',
              x: x1,
              y,
              w: Math.max(4, x2 - x1),
              h: Math.max(6, rowH),
              label: `${iv.name}${geneSuffix} (transcript${strandLbl}, ${iv.exons.length} exons, ${iv.cds.length} CDS) · ${iv.chrom}:${(iv.start + 1).toLocaleString()}-${iv.end.toLocaleString()}`,
            });
          }
        } else {
          if (iv.type === 'gene' || iv.type === 'mRNA' || iv.type === 'transcript') {
            ctx.fillRect(x1, y + rowH * 0.35, x2 - x1, Math.max(2, rowH * 0.3));
          } else {
            ctx.fillRect(x1, y, x2 - x1, Math.max(4, rowH - 2));
          }
          if (trackHitCount < perTrackBudget) {
            trackHitCount += 1;
            const kindLbl = iv.type || track.format.toUpperCase();
            const strandLbl = iv.strand ? `, ${iv.strand}` : '';
            hitRegions.push({
              kind: 'rect',
              x: x1,
              y,
              w: Math.max(4, x2 - x1),
              h: Math.max(6, rowH),
              label: `${iv.name || kindLbl} (${kindLbl}${strandLbl}) · ${iv.chrom}:${(iv.start + 1).toLocaleString()}-${iv.end.toLocaleString()}`,
            });
          }
        }

        if (x2 - x1 >= 34 && iv.name) {
          ctx.fillStyle = palette.text;
          ctx.font = '10px system-ui, sans-serif';
          ctx.textAlign = 'left';
          const lbl = `${iv.name}${iv.strand === '+' ? ' →' : iv.strand === '-' ? ' ←' : ''}`;
          ctx.fillText(truncateTextToWidth(ctx, lbl, x2 - x1 - 6), x1 + 3, y + rowH - 3);
        }
      }
      if (!visible.length) {
        ctx.fillStyle = palette.textDim;
        ctx.font = '11px system-ui, sans-serif';
        ctx.textAlign = 'left';
        ctx.fillText('No features in this window.', pad.left + 8, top + bodyH / 2 + 4);
      } else if (packed.overflow > 0) {
        ctx.fillStyle = palette.textDim;
        ctx.font = '10px ui-monospace, monospace';
        ctx.textAlign = 'right';
        ctx.fillText(`+${packed.overflow} more`, pad.left + plotW - 6, top + bodyH - 4);
      }
    }
    ctx.restore();
  });
  setCanvasHitRegions(canvas, hitRegions, { width: w, height: h });
}

/**
 * Draw clustered gene-by-sample expression heatmap with dendrograms, sample group bar, and legend.
 */
export function drawExpressionHeatmap(canvas, result, { colorScale = 'diverging', palette = readGenomicsPalette() } = {}) {
  const { ctx, width: w, height: h } = prepareCanvas(canvas);
  ctx.fillStyle = palette.bg;
  ctx.fillRect(0, 0, w, h);

  const hm = result?.heatmap;
  if (!hm?.genes?.length || !hm?.samples?.length) return;

  const nRows = hm.genes.length;
  const nCols = hm.samples.length;
  const hasGroups = hm.groups?.some(Boolean);
  const dendroLeft = 36;
  const dendroTop = 28;
  const groupLegendH = hasGroups ? 18 : 0;
  const groupBarH = hasGroups ? 12 : 0;
  const maxSampleChars = Math.min(18, Math.max(6, ...hm.samples.map((s) => String(s ?? '').length)));
  const bottomPad = Math.min(104, Math.max(92, 20 + Math.round(maxSampleChars * 4.6)));
  const pad = { left: dendroLeft + 8, right: 122, top: dendroTop + groupLegendH + groupBarH + 22, bottom: bottomPad };
  const plotW = Math.max(80, w - pad.left - pad.right);
  const plotH = Math.max(80, h - pad.top - pad.bottom);
  const cellW = plotW / nCols;
  const cellH = plotH / nRows;

  // Title
  ctx.fillStyle = palette.text;
  ctx.font = '600 12px system-ui, sans-serif';
  ctx.textAlign = 'left';
  ctx.fillText(
    `Expression Heatmap (${nRows} genes × ${nCols} samples · ${result.normalization} · ${result.scaleRows === 'zscore' ? 'row Z-score' : 'unscaled'})`,
    pad.left,
    16,
  );

  // Sample group color bar & visible Sample Group Legend strip
  const colors = seriesColors(palette);
  const groupNames = [...new Set((hm.groups || []).filter(Boolean))];
  const groupColorMap = new Map(groupNames.map((g, i) => [g, colors[i % colors.length]]));
  if (hasGroups) {
    let lx = pad.left;
    const ly = 32;
    const maxLegendX = w - 16;
    ctx.font = '10px system-ui, sans-serif';
    ctx.textAlign = 'left';
    for (let gi = 0; gi < groupNames.length; gi++) {
      const gName = String(groupNames[gi]);
      const shortG = gName.length > 18 ? `${gName.slice(0, 17)}…` : gName;
      const itemW = 14 + shortG.length * 6 + 14;
      if (gi > 0 && lx + itemW > maxLegendX) {
        ctx.fillStyle = palette.textDim;
        ctx.fillText(`+${groupNames.length - gi}`, lx, ly);
        break;
      }
      ctx.fillStyle = groupColorMap.get(gName) || palette.border;
      ctx.fillRect(lx, ly - 8, 9, 9);
      ctx.fillStyle = palette.textMuted;
      ctx.fillText(shortG, lx + 13, ly);
      lx += itemW;
    }

    const barY = pad.top - groupBarH - 4;
    for (let c = 0; c < nCols; c++) {
      ctx.fillStyle = groupColorMap.get(hm.groups[c]) || palette.border;
      ctx.fillRect(pad.left + c * cellW, barY, Math.max(1, cellW - 0.5), groupBarH);
    }
  }

  // Column dendrogram (simplified bracket arcs using cluster merge heights)
  const colPos = new Map();
  hm.colCluster.order.forEach((origIdx, posIdx) => colPos.set(origIdx, pad.left + (posIdx + 0.5) * cellW));
  const maxColH = Math.max(1e-9, ...hm.colCluster.merges.map((m) => m.height));
  ctx.strokeStyle = palette.textDim;
  ctx.lineWidth = 1;
  const dendroTopLimit = 22 + groupLegendH;
  for (const m of hm.colCluster.merges) {
    const xL = colPos.get(m.left);
    const xR = colPos.get(m.right);
    if (xL === undefined || xR === undefined) continue;
    const yBase = pad.top - groupBarH - 6;
    const yTop = Math.max(dendroTopLimit, yBase - (m.height / maxColH) * (dendroTop - 8));
    ctx.beginPath();
    ctx.moveTo(xL, yBase);
    ctx.lineTo(xL, yTop);
    ctx.lineTo(xR, yTop);
    ctx.lineTo(xR, yBase);
    ctx.stroke();
    colPos.set(m.nodeId, (xL + xR) / 2);
  }

  // Row dendrogram
  const rowPos = new Map();
  hm.rowCluster.order.forEach((origIdx, posIdx) => rowPos.set(origIdx, pad.top + (posIdx + 0.5) * cellH));
  const maxRowH = Math.max(1e-9, ...hm.rowCluster.merges.map((m) => m.height));
  for (const m of hm.rowCluster.merges) {
    const yL = rowPos.get(m.left);
    const yR = rowPos.get(m.right);
    if (yL === undefined || yR === undefined) continue;
    const xBase = pad.left - 4;
    const xLeft = Math.max(6, xBase - (m.height / maxRowH) * (dendroLeft - 8));
    ctx.beginPath();
    ctx.moveTo(xBase, yL);
    ctx.lineTo(xLeft, yL);
    ctx.lineTo(xLeft, yR);
    ctx.lineTo(xBase, yR);
    ctx.stroke();
    rowPos.set(m.nodeId, (yL + yR) / 2);
  }

  // Heatmap cells
  const lo = result.scaleRows === 'zscore' ? -2.5 : hm.minValue;
  const hi = result.scaleRows === 'zscore' ? 2.5 : Math.max(hm.maxValue, lo + 1e-6);
  const mid = (lo + hi) / 2;

  function cellFill(v) {
    if (colorScale === 'sequential') {
      const t = (v - lo) / Math.max(1e-9, hi - lo);
      return mixColor(palette.surface, palette.primary, t);
    }
    if (v >= mid) {
      return mixColor(palette.surface, palette.sigUp, (v - mid) / Math.max(1e-9, hi - mid));
    }
    return mixColor(palette.surface, palette.sigDown, (mid - v) / Math.max(1e-9, mid - lo));
  }

  for (let r = 0; r < nRows; r++) {
    const row = hm.values[r];
    for (let c = 0; c < nCols; c++) {
      ctx.fillStyle = cellFill(row[c]);
      ctx.fillRect(pad.left + c * cellW, pad.top + r * cellH, Math.ceil(cellW), Math.ceil(cellH));
    }
  }
  ctx.strokeStyle = palette.border;
  ctx.strokeRect(pad.left, pad.top, plotW, plotH);

  const scaleLabel = result.scaleRows === 'zscore' ? 'z' : 'val';
  setCanvasHitRegions(canvas, [{
    kind: 'grid',
    x: pad.left,
    y: pad.top,
    w: plotW,
    h: plotH,
    rows: nRows,
    cols: nCols,
    getLabel: (r, c) => {
      const gene = hm.genes[r] ?? `Gene ${r + 1}`;
      const sample = hm.samples[c] ?? `Sample ${c + 1}`;
      const val = hm.values[r]?.[c];
      return `${gene} · ${sample} · ${scaleLabel} = ${Number.isFinite(val) ? val.toFixed(2) : '—'}`;
    },
  }], { width: w, height: h });

  // Gene labels on right (show readable stride when many genes)
  const geneStride = Math.max(1, Math.ceil(11 / Math.max(1, cellH)));
  ctx.fillStyle = palette.textMuted;
  ctx.font = '10px ui-monospace, monospace';
  ctx.textAlign = 'left';
  for (let r = 0; r < nRows; r += geneStride) {
    ctx.fillText(hm.genes[r].slice(0, 14), pad.left + plotW + 6, pad.top + (r + 0.7) * cellH);
  }

  // Sample labels along bottom (rotated 45 deg, up to 18 chars cleanly inside pad.bottom)
  const sampleStride = Math.max(1, Math.ceil(14 / Math.max(1, cellW)));
  const maxSamplePx = Math.max(54, Math.floor((pad.bottom - 14) / Math.SQRT1_2));
  ctx.font = '10px ui-monospace, monospace';
  for (let c = 0; c < nCols; c += sampleStride) {
    const rawName = String(hm.samples[c] ?? '');
    const capped = rawName.length > 18 ? `${rawName.slice(0, 17)}…` : rawName;
    const sampleLbl = truncateTextToWidth(ctx, capped, maxSamplePx);
    ctx.save();
    ctx.translate(pad.left + (c + 0.5) * cellW, pad.top + plotH + 8);
    ctx.rotate(Math.PI / 4);
    ctx.fillStyle = palette.textMuted;
    ctx.textAlign = 'left';
    ctx.fillText(sampleLbl, 0, 0);
    ctx.restore();
  }

  // Legend colorbar placed cleanly above right-side gene labels (never collides with rotated sample names)
  const cbW = Math.min(92, pad.right - 22);
  const cbH = 8;
  const cbX = pad.left + plotW + 10;
  const cbY = Math.max(28, pad.top - 16);
  for (let i = 0; i < cbW; i++) {
    const v = lo + (i / Math.max(1, cbW - 1)) * (hi - lo);
    ctx.fillStyle = cellFill(v);
    ctx.fillRect(cbX + i, cbY, 1.5, cbH);
  }
  ctx.strokeStyle = palette.border;
  ctx.strokeRect(cbX, cbY, cbW, cbH);
  ctx.fillStyle = palette.textDim;
  ctx.font = '9px ui-monospace, monospace';
  ctx.textAlign = 'left';
  ctx.fillText(lo.toFixed(1), cbX, cbY - 3);
  ctx.textAlign = 'right';
  ctx.fillText(hi.toFixed(1), cbX + cbW, cbY - 3);
}

/** Draw PC1 vs PC2 sample PCA plot with group shapes + colors and variance explained axes. */
export function drawSamplePca(canvas, result, { palette = readGenomicsPalette() } = {}) {
  const { ctx, width: w, height: h } = prepareCanvas(canvas);
  ctx.fillStyle = palette.bg;
  ctx.fillRect(0, 0, w, h);

  const scores = result?.pca?.scores || [];
  if (!scores.length) return;

  const pad = { left: 64, right: 124, top: 36, bottom: 50 };
  const plotW = Math.max(80, w - pad.left - pad.right);
  const plotH = Math.max(80, h - pad.top - pad.bottom);

  let minX = Infinity;
  let maxX = -Infinity;
  let minY = Infinity;
  let maxY = -Infinity;
  for (const s of scores) {
    if (s.pc1 < minX) minX = s.pc1;
    if (s.pc1 > maxX) maxX = s.pc1;
    if (s.pc2 < minY) minY = s.pc2;
    if (s.pc2 > maxY) maxY = s.pc2;
  }
  const padX = Math.max(1e-6, (maxX - minX) * 0.14 || 1);
  const padY = Math.max(1e-6, (maxY - minY) * 0.14 || 1);
  minX -= padX;
  maxX += padX;
  minY -= padY;
  maxY += padY;

  const xOf = (x) => pad.left + ((x - minX) / (maxX - minX)) * plotW;
  const yOf = (y) => pad.top + plotH - ((y - minY) / (maxY - minY)) * plotH;

  // Numeric X & Y axis ticks and subtle gridlines
  const gridColor = palette.grid || palette.border;
  const xDecimals = (maxX - minX) < 1 ? 2 : 1;
  const yDecimals = (maxY - minY) < 1 ? 2 : 1;
  ctx.font = '10px ui-monospace, monospace';
  for (let i = 0; i <= 4; i++) {
    const vx = minX + ((maxX - minX) * i) / 4;
    const tx = xOf(vx);
    ctx.strokeStyle = gridColor;
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(tx, pad.top);
    ctx.lineTo(tx, pad.top + plotH);
    ctx.stroke();
    ctx.fillStyle = palette.textMuted;
    ctx.textAlign = i === 0 ? 'left' : (i === 4 ? 'right' : 'center');
    ctx.fillText(vx.toFixed(xDecimals), tx, pad.top + plotH + 15);

    const vy = minY + ((maxY - minY) * i) / 4;
    const ty = yOf(vy);
    ctx.strokeStyle = gridColor;
    ctx.beginPath();
    ctx.moveTo(pad.left, ty);
    ctx.lineTo(pad.left + plotW, ty);
    ctx.stroke();
    ctx.fillStyle = palette.textMuted;
    ctx.textAlign = 'right';
    ctx.fillText(vy.toFixed(yDecimals), pad.left - 8, ty + 3);
  }

  ctx.strokeStyle = palette.border;
  ctx.lineWidth = 1;
  ctx.strokeRect(pad.left, pad.top, plotW, plotH);

  // Zero reference crosshairs
  ctx.save();
  ctx.setLineDash([4, 4]);
  ctx.strokeStyle = palette.textDim;
  if (minX < 0 && maxX > 0) {
    ctx.beginPath();
    ctx.moveTo(xOf(0), pad.top);
    ctx.lineTo(xOf(0), pad.top + plotH);
    ctx.stroke();
  }
  if (minY < 0 && maxY > 0) {
    ctx.beginPath();
    ctx.moveTo(pad.left, yOf(0));
    ctx.lineTo(pad.left + plotW, yOf(0));
    ctx.stroke();
  }
  ctx.restore();

  const colors = seriesColors(palette);
  const groups = [...new Set(scores.map((s) => s.group || 'All samples'))];
  const groupIdx = new Map(groups.map((g, i) => [g, i]));

  const pcaHits = [];
  const labelCandidates = [];
  const dotObstacles = [];
  ctx.font = '10px ui-monospace, monospace';
  for (const s of scores) {
    const idx = groupIdx.get(s.group || 'All samples') ?? 0;
    const cx = xOf(s.pc1);
    const cy = yOf(s.pc2);
    ctx.fillStyle = colors[idx % colors.length];
    ctx.strokeStyle = palette.bg;
    ctx.lineWidth = 1.2;
    drawShape(ctx, idx, cx, cy, 5.5);
    dotObstacles.push({ x: cx, y: cy, r: 6.5 });
    const rawSample = String(s.sample ?? '');
    const lblText = rawSample.length > 16 ? `${rawSample.slice(0, 15)}…` : rawSample;
    const measuredW = typeof ctx.measureText === 'function' ? (ctx.measureText(lblText)?.width || lblText.length * 6) : lblText.length * 6;
    labelCandidates.push({
      x: cx,
      y: cy,
      text: lblText,
      width: measuredW,
      height: 11,
      offset: 8,
    });
    const grp = s.group ? ` (${s.group})` : '';
    pcaHits.push({
      kind: 'point',
      x: cx,
      y: cy,
      r: 6,
      priority: 1,
      label: `${s.sample}${grp} · PC1 ${s.pc1.toFixed(2)} · PC2 ${s.pc2.toFixed(2)}`,
    });
  }
  setCanvasHitRegions(canvas, pcaHits, { width: w, height: h });

  // Collision-free sample labels avoiding other labels AND sample dots
  const placedLabels = placeLabelsWithoutOverlap(labelCandidates, {
    minX: pad.left + 4,
    maxX: pad.left + plotW - 4,
    minY: pad.top + 4,
    maxY: pad.top + plotH - 4,
    pad: 2,
    obstacles: dotObstacles,
    ctx,
  });
  for (const p of placedLabels) {
    if (p.displaced) {
      ctx.save();
      ctx.strokeStyle = palette.textDim;
      ctx.lineWidth = 0.8;
      ctx.beginPath();
      ctx.moveTo(p.x, p.y);
      ctx.lineTo(p.leaderX, p.leaderY);
      ctx.stroke();
      ctx.restore();
    }
    ctx.fillStyle = palette.text;
    ctx.font = '10px ui-monospace, monospace';
    ctx.textAlign = p.align;
    ctx.fillText(p.text, p.lx, p.ly);
  }

  // Labels & legend
  const v1 = (result.pca.varianceExplained[0] ?? 0).toFixed(1);
  const v2 = (result.pca.varianceExplained[1] ?? 0).toFixed(1);
  ctx.fillStyle = palette.text;
  ctx.font = '600 12px system-ui, sans-serif';
  ctx.textAlign = 'left';
  ctx.fillText(`Sample PCA (${scores.length} samples)`, pad.left, 20);
  ctx.fillStyle = palette.textMuted;
  ctx.font = '11px system-ui, sans-serif';
  ctx.textAlign = 'center';
  ctx.fillText(`PC1 (${v1}% variance)`, pad.left + plotW / 2, h - 10);
  ctx.save();
  ctx.translate(14, pad.top + plotH / 2);
  ctx.rotate(-Math.PI / 2);
  ctx.fillText(`PC2 (${v2}% variance)`, 0, 0);
  ctx.restore();

  groups.slice(0, 10).forEach((g, idx) => {
    const lx = pad.left + plotW + 14;
    const ly = pad.top + 12 + idx * 18;
    ctx.fillStyle = colors[idx % colors.length];
    ctx.strokeStyle = palette.bg;
    drawShape(ctx, idx, lx, ly, 4.5);
    ctx.fillStyle = palette.textMuted;
    ctx.font = '10px system-ui, sans-serif';
    ctx.textAlign = 'left';
    ctx.fillText(String(g).slice(0, 14), lx + 10, ly + 3);
  });
}

/** Draw rectangular or radial phylogenetic tree with scale bar, support labels, and tip groups. */
export function drawPhylogeneticTree(canvas, result, {
  layoutMode = 'rectangular',
  showSupport = true,
  palette = readGenomicsPalette(),
} = {}) {
  const { ctx, width: w, height: h } = prepareCanvas(canvas);
  ctx.fillStyle = palette.bg;
  ctx.fillRect(0, 0, w, h);

  const layout = result?.layout;
  if (!layout?.nodes?.length) return;

  const colors = seriesColors(palette);
  const groups = result.groups || [];
  const tipInfoMap = new Map((result.tips || []).map((t) => [t.name, t]));
  const tipGroupMap = new Map((result.tips || []).map((t) => [t.name, t.group]));
  const groupColor = new Map(groups.map((g, i) => [g, colors[i % colors.length]]));
  const tipCount = layout.tipCount || result.tipCount || 0;
  const tipR = tipCount > 150 ? 1.4 : (tipCount > 40 ? 2.2 : 3.5);
  const hitRegions = [];
  let shownStride = 1;
  let scaleBarRightX = 0;

  const makeTipHitLabel = (node) => {
    const info = tipInfoMap.get(node.name);
    const grp = info?.group ? ` (${info.group})` : '';
    const dist = Number.isFinite(info?.rootToTipDistance)
      ? info.rootToTipDistance
      : (Number.isFinite(node.trueDepth) ? node.trueDepth : node.depth);
    const distStr = Number.isFinite(dist) ? ` · dist ${dist.toFixed(4)}` : '';
    return `${node.name || 'tip'}${grp}${distStr}`;
  };

  ctx.fillStyle = palette.text;
  ctx.font = '600 12px system-ui, sans-serif';
  ctx.textAlign = 'left';
  ctx.fillText(
    truncateTextToWidth(ctx, `Phylogenetic Tree (${result.tipCount} tips · ${result.rooting} rooting · ${layoutMode})`, Math.max(80, w - 32)),
    16,
    20,
  );

  // Horizontal group legend strip below title (capped to 1-2 rows so tips stay inside compact canvases)
  const legendGroups = groups.slice(0, 8);
  let legendH = 0;
  if (legendGroups.length) {
    ctx.font = '10px system-ui, sans-serif';
    ctx.textAlign = 'left';
    const maxLegendRows = h < 260 ? 1 : 2;
    const maxLegendX = w - 16;
    const maxItemLabelW = Math.min(110, Math.max(40, w < 360 ? Math.floor((w - 64) / 2) : (w - 48)));
    let lx = 20;
    let ly = 35;
    let rowsUsed = 1;
    let renderedCount = 0;
    for (let i = 0; i < legendGroups.length; i++) {
      const g = legendGroups[i];
      const lbl = truncateTextToWidth(ctx, String(g), maxItemLabelW);
      const lblW = typeof ctx.measureText === 'function' ? (ctx.measureText(lbl)?.width || lbl.length * 6) : lbl.length * 6;
      const itemW = 14 + lblW + 12;
      const hasMoreAfter = (groups.length - (i + 1)) > 0;
      const overflowReserve = rowsUsed === maxLegendRows && hasMoreAfter ? 28 : 0;
      if (lx > 20 && lx + itemW + overflowReserve > maxLegendX) {
        if (rowsUsed >= maxLegendRows) break;
        rowsUsed += 1;
        lx = 20;
        ly = 35 + (rowsUsed - 1) * 16;
      }
      if (rowsUsed === maxLegendRows && lx + itemW + overflowReserve > maxLegendX && renderedCount > 0) {
        break;
      }
      ctx.fillStyle = groupColor.get(g) || palette.primary;
      ctx.beginPath();
      ctx.arc(lx, ly, 4, 0, Math.PI * 2);
      ctx.fill();
      ctx.fillStyle = palette.textMuted;
      ctx.fillText(lbl, lx + 8, ly + 3);
      lx += itemW;
      renderedCount += 1;
    }
    const omittedGroups = groups.length - renderedCount;
    if (omittedGroups > 0) {
      ctx.fillStyle = palette.textDim;
      ctx.fillText(`+${omittedGroups}`, Math.min(lx, maxLegendX - 20), ly + 3);
    }
    legendH = rowsUsed * 16 + 4;
  }

  if (layoutMode === 'radial') {
    const topStart = 28 + legendH;
    const availH = Math.max(24, h - topStart - 16);
    const labelMargin = Math.min(104, Math.max(38, Math.round(Math.min(w, availH) * 0.21)));
    const radius = Math.max(16, Math.min(w / 2 - labelMargin, availH / 2 - labelMargin));
    const cx = w / 2;
    const cy = topStart + availH / 2;
    const denseRadial = tipCount > 36;
    const labelBaseR = radius + 8;
    const circ = 2 * Math.PI * labelBaseR;
    const maxLabels = Math.max(8, Math.min(denseRadial ? 36 : tipCount, Math.floor(circ / (denseRadial ? 18 : 13))));
    const labelStride = Math.max(1, Math.ceil(tipCount / maxLabels));
    shownStride = labelStride;

    ctx.strokeStyle = palette.textMuted;
    ctx.lineWidth = tipCount > 150 ? 0.65 : 1.4;
    for (const edge of layout.edges) {
      const r1 = edge.from.normX * radius;
      const r2 = edge.to.normX * radius;
      const a1 = edge.from.angle;
      const a2 = edge.to.angle;
      ctx.beginPath();
      ctx.moveTo(cx + r1 * Math.cos(a1), cy + r1 * Math.sin(a1));
      ctx.lineTo(cx + r1 * Math.cos(a2), cy + r1 * Math.sin(a2));
      ctx.lineTo(cx + r2 * Math.cos(a2), cy + r2 * Math.sin(a2));
      ctx.stroke();
    }

    let tipIdx = 0;
    const maxRightX = w - 8;
    for (const node of layout.nodes) {
      if (!node.isTip) continue;
      const r = node.normX * radius;
      const a = node.angle;
      const cosA = Math.cos(a);
      const sinA = Math.sin(a);
      const tx = cx + r * cosA;
      const ty = cy + r * sinA;
      const grp = tipGroupMap.get(node.name);
      ctx.fillStyle = grp ? (groupColor.get(grp) || palette.primary) : palette.primary;
      ctx.beginPath();
      ctx.arc(tx, ty, tipR, 0, Math.PI * 2);
      ctx.fill();

      hitRegions.push({
        kind: 'point',
        x: tx,
        y: ty,
        r: Math.max(3, tipR + 1),
        priority: 1,
        label: makeTipHitLabel(node),
      });

      const orderIdx = Number.isFinite(node.y) ? Math.round(node.y) : tipIdx;
      if (orderIdx % labelStride === 0) {
        const labelR = denseRadial ? Math.max(r + 8, radius + 8) : r + 8;
        if (denseRadial && labelR > r + 10) {
          ctx.save();
          ctx.strokeStyle = palette.textDim;
          ctx.lineWidth = 0.6;
          ctx.setLineDash([2, 2]);
          ctx.beginPath();
          ctx.moveTo(tx, ty);
          ctx.lineTo(cx + (labelR - 3) * cosA, cy + (labelR - 3) * sinA);
          ctx.stroke();
          ctx.restore();
        }
        const lx = cx + labelR * cosA;
        const ly = cy + labelR * sinA;
        let maxLabelPx = labelMargin - 12;
        if (cosA > 1e-4) maxLabelPx = Math.min(maxLabelPx, (maxRightX - lx) / cosA);
        else if (cosA < -1e-4) maxLabelPx = Math.min(maxLabelPx, (8 - lx) / cosA);
        if (sinA > 1e-4) maxLabelPx = Math.min(maxLabelPx, (h - 20 - ly) / sinA);
        else if (sinA < -1e-4) maxLabelPx = Math.min(maxLabelPx, (topStart + 4 - ly) / sinA);
        maxLabelPx = Math.max(18, maxLabelPx);

        ctx.save();
        ctx.translate(lx, ly);
        const flip = cosA < 0;
        ctx.rotate(flip ? a + Math.PI : a);
        ctx.fillStyle = palette.text;
        ctx.font = '10px ui-monospace, monospace';
        ctx.textAlign = flip ? 'right' : 'left';
        ctx.fillText(truncateTextToWidth(ctx, node.name, maxLabelPx), 0, 3);
        ctx.restore();
      }
      tipIdx += 1;
    }
  } else {
    const pad = {
      left: 24,
      right: Math.min(180, Math.max(Math.min(115, Math.round(w * 0.36)), Math.round(w * 0.24))),
      top: 38 + legendH,
      bottom: Math.min(38, Math.max(18, Math.round(h * 0.14))),
    };
    const plotW = Math.max(60, w - pad.left - pad.right);
    const plotH = Math.max(24, h - pad.top - pad.bottom);
    const xOf = (n) => pad.left + n.normX * plotW;
    const yOf = (n) => pad.top + n.normY * plotH;

    ctx.strokeStyle = palette.textMuted;
    ctx.lineWidth = tipCount > 150 ? 0.65 : 1.5;
    for (const edge of layout.edges) {
      const x1 = xOf(edge.from);
      const y1 = yOf(edge.from);
      const x2 = xOf(edge.to);
      const y2 = yOf(edge.to);
      ctx.beginPath();
      ctx.moveTo(x1, y1);
      ctx.lineTo(x1, y2);
      ctx.lineTo(x2, y2);
      ctx.stroke();
    }

    const labelStride = Math.max(1, Math.ceil((Math.max(1, tipCount) * 14) / plotH));
    shownStride = labelStride;
    const maxTipLabelW = Math.max(80, pad.right - 16);
    let tipIdx = 0;
    for (const node of layout.nodes) {
      const nx = xOf(node);
      const ny = yOf(node);
      if (node.isTip) {
        const grp = tipGroupMap.get(node.name);
        ctx.fillStyle = grp ? (groupColor.get(grp) || palette.primary) : palette.primary;
        ctx.beginPath();
        ctx.arc(nx, ny, tipR, 0, Math.PI * 2);
        ctx.fill();
        hitRegions.push({
          kind: 'point',
          x: nx,
          y: ny,
          r: Math.max(3, tipR + 1),
          priority: 1,
          label: makeTipHitLabel(node),
        });
        const orderIdx = Number.isFinite(node.y) ? Math.round(node.y) : tipIdx;
        if (orderIdx % labelStride === 0) {
          ctx.fillStyle = palette.text;
          ctx.font = '11px ui-monospace, monospace';
          ctx.textAlign = 'left';
          ctx.fillText(truncateTextToWidth(ctx, node.name, maxTipLabelW), nx + 8, ny + 4);
        }
        tipIdx += 1;
      } else if (showSupport && node.support !== null && node.support !== undefined) {
        ctx.fillStyle = palette.textDim;
        ctx.font = '9px ui-monospace, monospace';
        ctx.textAlign = 'right';
        ctx.fillText(String(node.support), nx - 4, ny - 3);
      }
    }

    // Branch length scale bar (only when scaled by branch lengths, never in cladogram display)
    const scaleMax = result.displayMaxDepth > 0 ? result.displayMaxDepth : result.maxDepth;
    if (result.hasBranchLengths && result.useBranchLengths !== false && scaleMax > 0) {
      const barLen = Number((scaleMax * 0.2).toPrecision(1));
      const barPx = (barLen / scaleMax) * plotW;
      const yBar = h - Math.max(12, Math.round(pad.bottom * 0.42));
      ctx.strokeStyle = palette.text;
      ctx.lineWidth = 2;
      ctx.beginPath();
      ctx.moveTo(pad.left, yBar);
      ctx.lineTo(pad.left + barPx, yBar);
      ctx.stroke();
      ctx.fillStyle = palette.textMuted;
      ctx.font = '10px ui-monospace, monospace';
      ctx.textAlign = 'left';
      const scaleText = `${barLen} subs/site`;
      ctx.fillText(scaleText, pad.left + barPx + 8, yBar + 3);
      const scaleTextW = typeof ctx.measureText === 'function'
        ? (ctx.measureText(scaleText)?.width || scaleText.length * 6)
        : scaleText.length * 6;
      scaleBarRightX = pad.left + barPx + 8 + scaleTextW;
    }
  }

  setCanvasHitRegions(canvas, hitRegions, { width: w, height: h });

  if (shownStride > 1) {
    ctx.fillStyle = palette.textDim;
    ctx.font = '10px system-ui, sans-serif';
    ctx.textAlign = 'right';
    const fullNotice = `showing 1 in ${shownStride} labels · hover tips to inspect`;
    const shortNotice = `1/${shownStride} labels`;
    const availNoticeW = scaleBarRightX > 0 ? (w - 14 - (scaleBarRightX + 10)) : (w - 28);
    if (availNoticeW >= 42) {
      const notice = availNoticeW >= 230 ? fullNotice : shortNotice;
      ctx.fillText(truncateTextToWidth(ctx, notice, availNoticeW), w - 14, h - 8);
    }
  }
}

/** Draw per-chromosome interval coverage comparison or output interval length distribution. */
export function drawIntervalSummary(canvas, result, { mode = 'chroms', palette = readGenomicsPalette() } = {}) {
  const { ctx, width: w, height: h } = prepareCanvas(canvas);
  ctx.fillStyle = palette.bg;
  ctx.fillRect(0, 0, w, h);

  const hasWarnings = Boolean(result?.warnings?.length);
  const pad = { left: 74, right: 24, top: hasWarnings ? 52 : 38, bottom: 48 };
  const plotW = Math.max(80, w - pad.left - pad.right);
  const plotH = Math.max(80, h - pad.top - pad.bottom);
  const gridColor = palette.grid || palette.border;

  if (hasWarnings) {
    ctx.fillStyle = palette.qualityMid;
    ctx.font = '10px system-ui, sans-serif';
    ctx.textAlign = 'left';
    ctx.fillText(truncateTextToWidth(ctx, `Notice: ${result.warnings[0]}`, plotW), pad.left, 36);
  }

  const drawYAxis = (maxVal, formatTick, axisTitle, { integer = false } = {}) => {
    ctx.font = '10px ui-monospace, monospace';
    const values = integer
      ? integerTicks(maxVal, 5)
      : [0, 1, 2, 3, 4].map((t) => (t / 4) * maxVal);
    for (const val of values) {
      const frac = maxVal > 0 ? val / maxVal : 0;
      const y = pad.top + plotH - frac * (plotH - 12);
      ctx.strokeStyle = gridColor;
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(pad.left, y);
      ctx.lineTo(pad.left + plotW, y);
      ctx.stroke();
      ctx.fillStyle = palette.textMuted;
      ctx.textAlign = 'right';
      ctx.fillText(formatTick(val), pad.left - 8, y + 3);
    }
    ctx.save();
    ctx.translate(15, pad.top + plotH / 2);
    ctx.rotate(-Math.PI / 2);
    ctx.fillStyle = palette.textMuted;
    ctx.font = '11px system-ui, sans-serif';
    ctx.textAlign = 'center';
    ctx.fillText(axisTitle, 0, 0);
    ctx.restore();
  };

  if (mode === 'lengths') {
    const hist = result?.lengthHistogram;
    const intervals = result?.intervals || [];
    const totalCount = result?.resultCount ?? intervals.length;
    ctx.fillStyle = palette.text;
    ctx.font = '600 12px system-ui, sans-serif';
    ctx.textAlign = 'left';
    ctx.fillText(`Output Interval Length Distribution (${totalCount.toLocaleString()} intervals)`, pad.left, 20);
    ctx.strokeStyle = palette.border;
    ctx.strokeRect(pad.left, pad.top, plotW, plotH);
    if (!totalCount) return;

    let minL;
    let maxL;
    let counts;
    if (hist?.counts?.length) {
      minL = hist.minLen;
      maxL = hist.maxLen;
      counts = hist.counts;
    } else {
      const lengths = intervals.map((iv) => Math.max(1, iv.end - iv.start));
      minL = Infinity;
      maxL = 0;
      for (const l of lengths) {
        if (l < minL) minL = l;
        if (l > maxL) maxL = l;
      }
      const bins = 16;
      const span = Math.max(1, maxL - minL + 1);
      counts = new Array(bins).fill(0);
      for (const l of lengths) {
        const b = Math.min(bins - 1, Math.floor(((l - minL) / span) * bins));
        counts[b] += 1;
      }
    }
    const bins = counts.length;
    const maxC = Math.max(1, ...counts);
    drawYAxis(maxC, (v) => Math.round(v).toLocaleString(), 'Count', { integer: true });

    const barW = plotW / bins;
    for (let i = 0; i < bins; i++) {
      const bh = (counts[i] / maxC) * (plotH - 12);
      ctx.fillStyle = palette.strandFwd;
      ctx.fillRect(pad.left + i * barW + 2, pad.top + plotH - bh, Math.max(2, barW - 4), bh);
    }
    ctx.strokeStyle = palette.border;
    ctx.strokeRect(pad.left, pad.top, plotW, plotH);

    ctx.fillStyle = palette.textMuted;
    ctx.font = '10px ui-monospace, monospace';
    ctx.textAlign = 'left';
    ctx.fillText(`${minL.toLocaleString()} bp`, pad.left, pad.top + plotH + 16);
    ctx.textAlign = 'center';
    ctx.fillText(`${Math.round((minL + maxL) / 2).toLocaleString()} bp`, pad.left + plotW / 2, pad.top + plotH + 16);
    ctx.textAlign = 'right';
    ctx.fillText(`${maxL.toLocaleString()} bp`, pad.left + plotW, pad.top + plotH + 16);
    return;
  }

  const rows = (result?.byChrom || []).slice(0, 24);
  ctx.fillStyle = palette.text;
  ctx.font = '600 12px system-ui, sans-serif';
  ctx.textAlign = 'left';
  ctx.fillText(`Per-Chromosome Coverage (${result.operation.toUpperCase()})`, pad.left, 20);
  if (!rows.length) {
    ctx.strokeStyle = palette.border;
    ctx.strokeRect(pad.left, pad.top, plotW, plotH);
    return;
  }

  const hasB = rows.some((r) => r.bpB > 0);
  let maxBp = 1;
  for (const r of rows) {
    if (r.bpA > maxBp) maxBp = r.bpA;
    if (r.bpB > maxBp) maxBp = r.bpB;
    if (r.bpResult > maxBp) maxBp = r.bpResult;
  }
  drawYAxis(maxBp, formatCompactBp, 'Coverage (bp)', { integer: maxBp <= 10 });

  const groupW = plotW / rows.length;
  const nBars = hasB ? 3 : 2;
  const barW = Math.max(3, (groupW * 0.78) / nBars);

  rows.forEach((r, idx) => {
    const gx = pad.left + idx * groupW + groupW * 0.11;
    const series = hasB
      ? [[r.bpA, palette.strandFwd], [r.bpB, palette.strandRev], [r.bpResult, palette.primary]]
      : [[r.bpA, palette.strandFwd], [r.bpResult, palette.primary]];
    series.forEach(([bp, color], si) => {
      const bh = (bp / maxBp) * (plotH - 12);
      ctx.fillStyle = color;
      ctx.fillRect(gx + si * barW, pad.top + plotH - bh, Math.max(2, barW - 1.5), bh);
    });
    ctx.fillStyle = palette.textMuted;
    ctx.font = '10px ui-monospace, monospace';
    ctx.textAlign = 'center';
    ctx.fillText(r.chrom.slice(0, 8), pad.left + (idx + 0.5) * groupW, pad.top + plotH + 16);
  });

  ctx.strokeStyle = palette.border;
  ctx.strokeRect(pad.left, pad.top, plotW, plotH);

  // Legend
  const items = hasB
    ? [['Track A', palette.strandFwd], ['Track B', palette.strandRev], ['Result', palette.primary]]
    : [['Track A', palette.strandFwd], ['Result', palette.primary]];
  let lx = pad.left + plotW - 190;
  for (const [label, color] of items) {
    ctx.fillStyle = color;
    ctx.fillRect(lx, 12, 10, 10);
    ctx.fillStyle = palette.textMuted;
    ctx.font = '10px system-ui, sans-serif';
    ctx.textAlign = 'left';
    ctx.fillText(label, lx + 14, 21);
    lx += 64;
  }
}

/** Draw Primer Check dashboard (amplicon map + Tm/GC gauges OR dimer/hairpin structure diagrams). */
export function drawPrimerDashboard(canvas, result, { mode = 'amplicon', palette = readGenomicsPalette() } = {}) {
  const { ctx, width: w, height: h } = prepareCanvas(canvas);
  ctx.fillStyle = palette.bg;
  ctx.fillRect(0, 0, w, h);
  if (!result) return;

  if (mode === 'structures') {
    ctx.fillStyle = palette.text;
    ctx.font = '600 12px system-ui, sans-serif';
    ctx.textAlign = 'left';
    ctx.fillText('Secondary Structures (37 °C Nearest-Neighbor ΔG)', 18, 22);

    const fallbackStruct = { dG37: 0, involves3Prime: false, diagram: 'Not computed.' };
    const panels = [
      ['Forward Hairpin', result.forward?.hairpin || fallbackStruct],
      ['Reverse Hairpin', result.reverse?.hairpin || fallbackStruct],
      ['Forward Homodimer', result.forward?.homodimer || fallbackStruct],
      ['Reverse Homodimer', result.reverse?.homodimer || fallbackStruct],
      ['F-R Heterodimer', result.heterodimer || fallbackStruct],
    ];
    const marginX = 18;
    const topY = 34;
    const gapX = 12;
    const gapY = 8;
    const colW = Math.floor((w - marginX * 2 - gapX) / 2);
    const rowH = Math.max(70, Math.floor((h - topY - 12 - gapY * 2) / 3));

    panels.forEach(([title, item], idx) => {
      const isFullRow = idx === 4;
      const col = isFullRow ? 0 : (idx % 2);
      const row = isFullRow ? 2 : Math.floor(idx / 2);
      const px = marginX + col * (colW + gapX);
      const py = topY + row * (rowH + gapY);
      const pw = isFullRow ? (w - marginX * 2) : colW;

      ctx.fillStyle = palette.surface;
      ctx.fillRect(px, py, pw, rowH);
      ctx.strokeStyle = item.involves3Prime && item.dG37 <= -2 ? palette.qualityLow : palette.border;
      ctx.strokeRect(px, py, pw, rowH);

      ctx.fillStyle = palette.text;
      ctx.font = '600 11px system-ui, sans-serif';
      ctx.textAlign = 'left';
      ctx.fillText(`${title} · ΔG = ${item.dG37.toFixed(2)} kcal/mol`, px + 10, py + 16);
      if (item.involves3Prime) {
        ctx.fillStyle = palette.qualityLow;
        ctx.font = '600 10px system-ui, sans-serif';
        ctx.textAlign = 'right';
        ctx.fillText('3′ end involved', px + pw - 10, py + 16);
      }

      ctx.fillStyle = palette.textMuted;
      ctx.font = '10.5px ui-monospace, monospace';
      ctx.textAlign = 'left';
      const lines = String(item.diagram || '').split('\n');
      const maxChars = Math.max(12, Math.floor((pw - 20) / 6.5));
      lines.forEach((line, li) => {
        const ly = py + 34 + li * 14;
        if (ly <= py + rowH - 6) {
          ctx.fillText(line.slice(0, maxChars), px + 10, ly);
        }
      });
    });
    return;
  }

  // Amplicon & Tm overview
  ctx.fillStyle = palette.text;
  ctx.font = '600 12px system-ui, sans-serif';
  ctx.textAlign = 'left';
  ctx.fillText(
    `Primer QC & In-Silico PCR · F Tm ${result.forward.tmC.toFixed(1)} °C · R Tm ${result.reverse.tmC.toFixed(1)} °C · ΔTm ${result.deltaTmC.toFixed(1)} °C`,
    18,
    20,
  );

  // Template track box
  const tpl = result.templates[0];
  const trackX = 24;
  const trackY = 32;
  const trackW = w - 48;
  const trackH = Math.min(108, Math.max(74, Math.floor(h * 0.34)));
  ctx.fillStyle = palette.surface;
  ctx.fillRect(trackX, trackY, trackW, trackH);
  ctx.strokeStyle = palette.border;
  ctx.strokeRect(trackX, trackY, trackW, trackH);

  if (tpl && tpl.length > 0) {
    const midY = trackY + trackH * 0.54;
    const xOf = (pos) => trackX + 20 + (pos / tpl.length) * (trackW - 40);
    ctx.strokeStyle = palette.textMuted;
    ctx.lineWidth = 3;
    ctx.beginPath();
    ctx.moveTo(trackX + 20, midY);
    ctx.lineTo(trackX + trackW - 20, midY);
    ctx.stroke();

    ctx.fillStyle = palette.textMuted;
    ctx.font = '11px ui-monospace, monospace';
    ctx.fillText(`${tpl.chrom} (${tpl.length.toLocaleString()} bp${tpl.isCircular ? ' circular' : ''})`, trackX + 12, trackY + 18);

    result.amplicons.slice(0, 6).forEach((amp, idx) => {
      const x1 = xOf(amp.start);
      const x2 = Math.max(x1 + 8, xOf(Math.min(tpl.length, amp.start + amp.length)));
      const ay = midY - 22 - idx * 14;
      ctx.fillStyle = idx === 0 ? palette.primary : palette.qualityMid;
      ctx.fillRect(x1, ay, x2 - x1, 10);
      ctx.fillStyle = palette.text;
      ctx.font = '10px ui-monospace, monospace';
      ctx.fillText(`${amp.length} bp (${amp.mismatches} mm)`, x1, ay - 3);
    });
    if (!result.amplicons.length) {
      ctx.fillStyle = palette.qualityLow;
      ctx.font = '11px system-ui, sans-serif';
      ctx.fillText('No amplicon predicted on template within mismatch / size limits.', trackX + 20, midY + 24);
    }
  } else {
    ctx.fillStyle = palette.textDim;
    ctx.font = '11px system-ui, sans-serif';
    ctx.fillText('No template loaded (showing primer thermodynamic QC only).', trackX + 16, trackY + trackH / 2);
  }

  // Two distinct thermodynamic sub-groups with explicit scale headers & tick rulers
  const barX = 148;
  const barW = Math.max(80, w - barX - 82);
  const gridColor = palette.grid || palette.border;

  const drawMetricGroup = (topY, groupTitle, ticks, rows) => {
    ctx.fillStyle = palette.text;
    ctx.font = '600 10.5px system-ui, sans-serif';
    ctx.textAlign = 'left';
    ctx.fillText(groupTitle, 24, topY);

    ctx.font = '9.5px ui-monospace, monospace';
    ctx.fillStyle = palette.textDim;
    for (const [frac, tickLbl] of ticks) {
      const tx = barX + frac * barW;
      ctx.textAlign = frac === 0 ? 'left' : (frac === 1 ? 'right' : 'center');
      ctx.fillText(tickLbl, tx, topY);
    }

    const barsTop = topY + 6;
    const barsHeight = rows.length * 22 - 8;
    ctx.strokeStyle = gridColor;
    ctx.lineWidth = 1;
    for (const [frac] of ticks) {
      const tx = barX + frac * barW;
      ctx.beginPath();
      ctx.moveTo(tx, barsTop);
      ctx.lineTo(tx, barsTop + barsHeight);
      ctx.stroke();
    }

    rows.forEach(([label, val, lo, hi, color, unitStr], idx) => {
      const y = barsTop + idx * 22;
      ctx.fillStyle = palette.textMuted;
      ctx.font = '11px system-ui, sans-serif';
      ctx.textAlign = 'right';
      ctx.fillText(label, barX - 10, y + 11);
      ctx.fillStyle = palette.surface;
      ctx.fillRect(barX, y, barW, 14);
      const frac = Math.max(0, Math.min(1, (val - lo) / (hi - lo)));
      ctx.fillStyle = color;
      ctx.fillRect(barX, y, frac * barW, 14);
      ctx.fillStyle = palette.text;
      ctx.font = '11px ui-monospace, monospace';
      ctx.textAlign = 'left';
      ctx.fillText(`${val.toFixed(1)}${unitStr}`, barX + barW + 8, y + 11);
    });
    return barsTop + barsHeight;
  };

  const tmEndY = drawMetricGroup(
    trackY + trackH + 22,
    'Melting Temp (Tm °C)',
    [[0, '40°C'], [0.5, '60°C'], [1, '80°C']],
    [
      ['Forward Tm', result.forward.tmC, 40, 80, palette.strandFwd, ' °C'],
      ['Reverse Tm', result.reverse.tmC, 40, 80, palette.strandRev, ' °C'],
    ],
  );

  ctx.strokeStyle = palette.border;
  ctx.lineWidth = 1;
  ctx.beginPath();
  ctx.moveTo(24, tmEndY + 10);
  ctx.lineTo(w - 24, tmEndY + 10);
  ctx.stroke();

  drawMetricGroup(
    tmEndY + 28,
    'GC Content (%)',
    [[0, '0%'], [0.5, '50%'], [1, '100%']],
    [
      ['Forward GC', result.forward.gcPercent, 0, 100, palette.qualityHigh, '%'],
      ['Reverse GC', result.reverse.gcPercent, 0, 100, palette.qualityMid, '%'],
    ],
  );
}

function residueColor(ch, alphabet, scheme, colInfo, palette) {
  if (ch === '-' || ch === '.') return palette.surface;
  if (scheme === 'conservation') {
    return mixColor(palette.surface, palette.primary, colInfo.conservation);
  }
  if (scheme === 'mismatch') {
    return ch === colInfo.modalChar ? palette.surface : palette.sigUp;
  }
  if (alphabet === 'dna') {
    if (ch === 'A') return palette.baseA;
    if (ch === 'C') return palette.baseC;
    if (ch === 'G') return palette.baseG;
    if (ch === 'T' || ch === 'U') return palette.baseT;
    return palette.textDim;
  }
  // Protein chemistry grouping using semantic theme tokens
  if ('KRH'.includes(ch)) return palette.baseC;
  if ('DE'.includes(ch)) return palette.baseT;
  if ('AILMFWV'.includes(ch)) return palette.baseG;
  if ('STNQ'.includes(ch)) return palette.baseA;
  if ('PGCY'.includes(ch)) return palette.strandRev;
  return palette.textDim;
}

/** Draw windowed Multiple Sequence Alignment with ruler, colored tiles, consensus, and conservation bars. */
export function drawMsaAlignment(canvas, result, {
  windowStart = 1,
  windowWidth = 60,
  colorScheme = 'chemistry',
  palette = readGenomicsPalette(),
} = {}) {
  const { ctx, width: w, height: h } = prepareCanvas(canvas);
  ctx.fillStyle = palette.bg;
  ctx.fillRect(0, 0, w, h);
  if (!result?.sequences?.length) return;

  const startCol = Math.max(0, Math.min(result.columnCount - 1, Math.floor(windowStart) - 1));
  const visCols = Math.max(1, Math.min(result.columnCount - startCol, Math.floor(windowWidth) || 60));
  const pad = { left: 112, right: 16, top: 40, bottom: 52 };
  const plotW = Math.max(100, w - pad.left - pad.right);
  const plotH = Math.max(60, h - pad.top - pad.bottom);
  const colW = plotW / visCols;
  const maxRows = Math.min(result.sequenceCount, Math.max(2, Math.floor(plotH / 16)));
  const rowH = Math.min(20, Math.floor(plotH / maxRows));

  const isTruncated = Boolean(result.truncatedSeqs || result.truncatedCols);
  const seqLabel = `${result.truncatedSeqs ? '≥' : ''}${result.sequenceCount}`;
  const colLabel = `${result.truncatedCols ? '≥' : ''}${result.columnCount}`;
  const capSuffix = isTruncated ? (result.identityComputed === false ? ' · preview capped' : ' · capped') : '';
  ctx.fillStyle = palette.text;
  ctx.font = '600 12px system-ui, sans-serif';
  ctx.textAlign = 'left';
  ctx.fillText(
    `MSA (${seqLabel} seqs × ${colLabel} cols · ${result.alphabet.toUpperCase()} · cols ${startCol + 1}–${startCol + visCols}${capSuffix})`,
    pad.left,
    18,
  );

  // Column ruler
  ctx.fillStyle = palette.textDim;
  ctx.font = '9px ui-monospace, monospace';
  ctx.textAlign = 'center';
  const tickStep = visCols <= 30 ? 5 : 10;
  for (let i = 0; i < visCols; i++) {
    const pos = startCol + i + 1;
    if (pos === 1 || pos % tickStep === 0) {
      ctx.fillText(String(pos), pad.left + (i + 0.5) * colW, pad.top - 6);
    }
  }

  for (let r = 0; r < maxRows; r++) {
    const seqObj = result.sequences[r];
    const y = pad.top + r * rowH;
    ctx.fillStyle = palette.textMuted;
    ctx.font = '10px ui-monospace, monospace';
    ctx.textAlign = 'right';
    ctx.fillText(seqObj.id.slice(0, 14), pad.left - 8, y + rowH * 0.72);

    for (let i = 0; i < visCols; i++) {
      const cIdx = startCol + i;
      const ch = seqObj.seq[cIdx];
      const fill = residueColor(ch, result.alphabet, colorScheme, result.columns[cIdx], palette);
      const x = pad.left + i * colW;
      ctx.fillStyle = fill;
      ctx.fillRect(x, y, Math.ceil(colW), rowH - 1);
      if (colW >= 7) {
        ctx.fillStyle = fill === palette.surface ? palette.textMuted : palette.bg;
        ctx.font = '600 10px ui-monospace, monospace';
        ctx.textAlign = 'center';
        ctx.fillText(ch, x + colW / 2, y + rowH * 0.74);
      }
    }
  }

  // Consensus row & conservation sparkline below
  const consY = pad.top + maxRows * rowH + 6;
  ctx.fillStyle = palette.text;
  ctx.font = '600 10px ui-monospace, monospace';
  ctx.textAlign = 'right';
  ctx.fillText('Consensus', pad.left - 8, consY + 10);
  for (let i = 0; i < visCols; i++) {
    const cInfo = result.columns[startCol + i];
    const x = pad.left + i * colW;
    if (colW >= 7) {
      ctx.fillStyle = palette.text;
      ctx.textAlign = 'center';
      ctx.fillText(cInfo.consensus, x + colW / 2, consY + 10);
    }
    const barH = Math.max(1, cInfo.conservation * 20);
    ctx.fillStyle = palette.primary;
    ctx.fillRect(x + 0.5, consY + 34 - barH, Math.max(1, colW - 1), barH);
  }
}

/** Draw pairwise sequence identity heatmap. */
export function drawIdentityMatrix(canvas, result, { palette = readGenomicsPalette() } = {}) {
  const { ctx, width: w, height: h } = prepareCanvas(canvas);
  ctx.fillStyle = palette.bg;
  ctx.fillRect(0, 0, w, h);

  const ids = result?.identityMatrix?.ids || [];
  const mat = result?.identityMatrix?.values || [];
  const n = ids.length;
  if (result?.identityComputed === false || !n) {
    const pad = { left: 32, right: 32, top: 36, bottom: 28 };
    const boxW = Math.max(80, w - pad.left - pad.right);
    const boxH = Math.max(80, h - pad.top - pad.bottom);
    ctx.fillStyle = palette.text;
    ctx.font = '600 12px system-ui, sans-serif';
    ctx.textAlign = 'left';
    ctx.fillText('Pairwise Sequence Identity', pad.left, 20);
    ctx.fillStyle = palette.surface;
    ctx.fillRect(pad.left, pad.top, boxW, boxH);
    ctx.strokeStyle = palette.border;
    ctx.strokeRect(pad.left, pad.top, boxW, boxH);

    const msg = 'Pairwise identity matrix is computed when you click Inspect alignment.';
    ctx.fillStyle = palette.textMuted;
    ctx.font = '12px system-ui, sans-serif';
    ctx.textAlign = 'center';
    const maxLineW = Math.max(80, boxW - 28);
    const words = msg.split(/\s+/);
    const lines = [];
    let cur = '';
    for (const word of words) {
      const next = cur ? `${cur} ${word}` : word;
      const nextW = typeof ctx.measureText === 'function' ? (ctx.measureText(next)?.width || next.length * 6.5) : next.length * 6.5;
      if (cur && nextW > maxLineW) {
        lines.push(cur);
        cur = word;
      } else {
        cur = next;
      }
    }
    if (cur) lines.push(cur);
    const lineH = 17;
    const startY = pad.top + boxH / 2 - ((lines.length - 1) * lineH) / 2 + 4;
    lines.forEach((line, idx) => {
      ctx.fillText(line, pad.left + boxW / 2, startY + idx * lineH);
    });
    return;
  }

  const pad = { left: 100, right: 24, top: 36, bottom: 72 };
  const side = Math.max(80, Math.min(w - pad.left - pad.right, h - pad.top - pad.bottom));
  const cell = side / n;

  ctx.fillStyle = palette.text;
  ctx.font = '600 12px system-ui, sans-serif';
  ctx.textAlign = 'left';
  ctx.fillText(`Pairwise Sequence Identity (mean ${result.meanPairwiseIdentity.toFixed(1)}%)`, pad.left, 20);

  for (let i = 0; i < n; i++) {
    for (let j = 0; j < n; j++) {
      const pct = mat[i][j];
      ctx.fillStyle = mixColor(palette.surface, palette.primary, pct / 100);
      ctx.fillRect(pad.left + j * cell, pad.top + i * cell, Math.ceil(cell), Math.ceil(cell));
      if (cell >= 26) {
        ctx.fillStyle = pct > 60 ? palette.bg : palette.text;
        ctx.font = '10px ui-monospace, monospace';
        ctx.textAlign = 'center';
        ctx.fillText(pct.toFixed(0), pad.left + (j + 0.5) * cell, pad.top + (i + 0.65) * cell);
      }
    }
    ctx.fillStyle = palette.textMuted;
    ctx.font = '10px ui-monospace, monospace';
    ctx.textAlign = 'right';
    ctx.fillText(ids[i].slice(0, 12), pad.left - 6, pad.top + (i + 0.7) * cell);

    ctx.save();
    ctx.translate(pad.left + (i + 0.5) * cell, pad.top + side + 8);
    ctx.rotate(Math.PI / 4);
    ctx.textAlign = 'left';
    ctx.fillText(ids[i].slice(0, 12), 0, 0);
    ctx.restore();
  }
  ctx.strokeStyle = palette.border;
  ctx.strokeRect(pad.left, pad.top, side, side);
}
