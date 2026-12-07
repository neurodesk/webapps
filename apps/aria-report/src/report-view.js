// Interactive ARIA Report renderer inside #resultsReport (.nd-viewer-report).
// Uses only shared design-system classes from imaging-workspace.css.
// Every reviewer edit mutates a copy of the report and notifies `onReviewChange`
// so grades and downloadable exports stay strictly synchronized while preserving
// section open state and keyboard focus.
import { createElement } from '@neurodesk/webapp-components/core';
import {
  BGTS_REGIONS,
  BGTS_REGION_LABELS,
  siteGreatestDimensionCm,
} from '@neurodesk/aria-report/grade';

function makeSection(heading, children) {
  return createElement('section', { 'aria-label': heading }, [
    createElement('div', { className: 'nd-report-heading' }, [
      createElement('h3', { text: heading }),
    ]),
    ...children,
  ]);
}

function makeTable(headers, rows, { numericColumns = new Set() } = {}) {
  const thead = createElement('thead', {}, [
    createElement(
      'tr',
      {},
      headers.map((label, idx) =>
        createElement('th', {
          className: numericColumns.has(idx) ? 'nd-numeric' : '',
          text: label,
        }),
      ),
    ),
  ]);
  const tbody = createElement('tbody', {}, rows);
  return createElement('div', { className: 'nd-table-scroll' }, [
    createElement('table', { className: 'nd-data-table' }, [thead, tbody]),
  ]);
}

function makeJumpButton(id, label, controlId, onJump) {
  const btn = createElement('button', {
    type: 'button',
    className: 'nd-btn nd-btn-secondary nd-btn-sm',
    'data-control-id': controlId,
    text: `${id} · View`,
    title: `Jump viewer to ${label}`,
  });
  btn.addEventListener('click', onJump);
  return btn;
}

function makeSelect(ariaLabel, controlId, options, value, onChange) {
  const select = createElement(
    'select',
    { 'aria-label': ariaLabel, 'data-control-id': controlId },
    options.map(([optValue, optLabel]) => {
      const opt = createElement('option', { value: optValue, text: optLabel });
      if (String(optValue) === String(value)) opt.selected = true;
      return opt;
    }),
  );
  select.addEventListener('change', () => onChange(select.value));
  return select;
}

function formatLocation(loc) {
  if (!loc) return 'Native RAS';
  return `${loc.hemisphere} ${loc.lobe}`;
}

export function renderAriaReportView(container, report, { onJump, onReviewChange }) {
  const bgtsWasOpen = Boolean(container.querySelector('#bgtsDetails')?.open);
  const activeEl = document.activeElement;
  const focusedControlId = activeEl && container.contains(activeEl)
    ? activeEl.getAttribute('data-control-id')
    : null;

  const stack = createElement('div', { className: 'nd-report-stack' });

  stack.append(
    createElement('p', { className: 'nd-message warning', text: report.notice }),
    createElement('p', {
      className: 'nd-report-notes',
      text: 'SHIVA-CMB v5 weights: CC BY-NC-SA 4.0 (research only). FLAMeS: CC-BY-4.0.',
    }),
  );

  const { ariaE, ariaHMicrohemorrhages: hMicro, ariaHSiderosis: hCss, overall } = report.grades;
  const allWarnings = [
    ...(report.warnings || []),
    ...(ariaE.notes || []),
    ...(hMicro.notes || []),
    ...(hMicro.appropriateUseContext || []),
    ...(hCss.notes || []),
    ...(hCss.appropriateUseContext || []),
  ];
  for (const w of allWarnings) {
    stack.append(createElement('p', { className: 'nd-message info', text: w }));
  }

  // --- 1. Summary Table ---
  const summaryRows = [
    ['Highest reviewed component grade', overall.label, overall.summary],
    [
      'ARIA-E (FLAIR edema / effusion)',
      ariaE.label,
      `${ariaE.basis} · ${ariaE.siteCount} site(s), max ${ariaE.maxDimensionCm.toFixed(2)} cm, ${ariaE.totalVolumeMl.toFixed(2)} mL`,
    ],
    [
      'ARIA-H microhemorrhages',
      hMicro.label,
      `${hMicro.basis} · Incident: ${hMicro.incidentCount ?? 'N/A'} · Total: ${hMicro.totalCount} · Baseline: ${hMicro.baselineCount ?? 'N/A'}`,
    ],
    [
      'ARIA-H superficial siderosis (cSS)',
      hCss.label,
      `${hCss.basis} · Confirmed: ${hCss.confirmedTotalAreas} · Unreviewed candidates: ${hCss.candidateCount}`,
    ],
  ];
  if (report.inputs.hasFlair) {
    summaryRows.push([
      'Barkhof ARIA-E Grand Total Score (BGTS)',
      report.bgts.complete ? `${report.bgts.total} / 60` : `Incomplete (${report.bgts.assessedRegions}/12)`,
      report.bgts.complete ? 'All 12 anatomical regions rated' : 'Score regions in the Barkhof BGTS section below',
    ]);
  }
  stack.append(
    makeSection('Radiographic severity summary', [
      makeTable(
        ['Component', 'Grade', 'Basis & metrics'],
        summaryRows.map(([k, grade, detail]) =>
          createElement('tr', {}, [
            createElement('td', { text: k }),
            createElement('td', { text: grade }),
            createElement('td', { text: detail }),
          ]),
        ),
      ),
    ]),
  );

  // --- 2. Reviewer QC & Comparability Controls ---
  const reviewControls = [];
  const hasUnreviewedFlair = report.findings.ariaE.some((s) => s.reviewStatus === 'candidate');
  const hasUnreviewedCss = report.findings.ariaHSiderosis.some((c) => c.reviewStatus === 'candidate');

  if (report.inputs.hasFlair && report.inputs.hasBaselineFlair) {
    const compRun = report.inputs.flairComparisonRun !== false;
    const chk = createElement('input', {
      type: 'checkbox',
      id: 'reviewFlairComparable',
      'data-control-id': 'reviewFlairComparable',
    });
    chk.checked = Boolean(report.review.flairComparable) && compRun;
    chk.disabled = !compRun;
    chk.addEventListener('change', () => onReviewChange({ flairComparable: chk.checked }));
    reviewControls.push(
      createElement('label', { className: 'nd-check' }, [
        chk,
        compRun
          ? ' Baseline and follow-up FLAIR are comparable'
          : ' Baseline and follow-up FLAIR comparison did not complete (not comparable)',
      ]),
    );
  }
  if (report.inputs.hasHemo && report.inputs.hasBaselineHemo) {
    const matchRun = report.inputs.hemoMatchingRun !== false;
    const chk = createElement('input', {
      type: 'checkbox',
      id: 'reviewHemoComparable',
      'data-control-id': 'reviewHemoComparable',
    });
    chk.checked = Boolean(report.review.hemoComparable) && matchRun;
    chk.disabled = !matchRun;
    chk.addEventListener('change', () => onReviewChange({ hemoComparable: chk.checked }));
    reviewControls.push(
      createElement('label', { className: 'nd-check' }, [
        chk,
        matchRun
          ? ' Baseline and follow-up T2*/SWI are comparable'
          : ' Baseline and follow-up T2*/SWI matching did not complete (not comparable)',
      ]),
    );
  }
  if (
    report.inputs.hasFlair
    && (!report.inputs.hasBaselineFlair || !report.review.flairComparable || report.inputs.flairComparisonRun === false)
  ) {
    const chk = createElement('input', {
      type: 'checkbox',
      id: 'reviewFlairZero',
      'data-control-id': 'reviewFlairZero',
    });
    chk.checked = Boolean(report.review.flairReviewedZero);
    chk.disabled = hasUnreviewedFlair;
    chk.addEventListener('change', () => onReviewChange({ flairReviewedZero: chk.checked }));
    reviewControls.push(
      createElement('label', { className: 'nd-check' }, [
        chk,
        hasUnreviewedFlair
          ? ' Confirm zero ARIA-E (review FLAIR candidates first)'
          : ' Confirm zero ARIA-E after expert FLAIR review',
      ]),
    );
  }
  if (report.inputs.hasHemo) {
    const chk = createElement('input', {
      type: 'checkbox',
      id: 'reviewSiderosisZero',
      'data-control-id': 'reviewSiderosisZero',
    });
    chk.checked = Boolean(report.review.siderosisReviewedZero);
    chk.disabled = hasUnreviewedCss;
    chk.addEventListener('change', () => onReviewChange({ siderosisReviewedZero: chk.checked }));
    reviewControls.push(
      createElement('label', { className: 'nd-check' }, [
        chk,
        hasUnreviewedCss
          ? ' Confirm zero superficial siderosis (review candidates first)'
          : ' Confirm zero superficial siderosis after expert review',
      ]),
    );
  }
  if (reviewControls.length) {
    stack.append(makeSection('Reviewer quality control & adjudication', reviewControls));
  }

  // --- 3. ARIA-E Findings Table ---
  if (report.inputs.hasFlair) {
    if (report.findings.ariaE.length > 0) {
      const rows = report.findings.ariaE.map((site, idx) => {
        const statusSelect = makeSelect(
          `Review status for ${site.id}`,
          `ariaE-status-${idx}`,
          [
            ['accepted', 'Accepted (auto)'],
            ['confirmed', 'Confirmed ARIA-E'],
            ['candidate', 'Unconfirmed'],
            ['rejected', 'Rejected'],
          ],
          site.reviewStatus,
          (val) => onReviewChange({ findingUpdate: { list: 'ariaE', index: idx, patch: { reviewStatus: val } } }),
        );
        const morphSelect = makeSelect(
          `Gyral swelling / sulcal effacement for ${site.id}`,
          `ariaE-morph-${idx}`,
          [
            ['not_assessed', 'Not assessed'],
            ['present', 'Present'],
            ['absent', 'Absent'],
          ],
          site.severeMorphology || 'not_assessed',
          (val) => onReviewChange({ findingUpdate: { list: 'ariaE', index: idx, patch: { severeMorphology: val } } }),
        );
        const dimCm = siteGreatestDimensionCm(site);
        const overrideInput = createElement('input', {
          type: 'number',
          min: '0.1',
          max: '25',
          step: '0.1',
          value: site.overrideDiameterCm !== null && site.overrideDiameterCm !== undefined ? String(site.overrideDiameterCm) : '',
          placeholder: dimCm.toFixed(1),
          'data-control-id': `ariaE-override-${idx}`,
          'aria-label': `Override greatest dimension in cm for ${site.id}`,
        });
        overrideInput.addEventListener('change', () => {
          const parsed = Number(overrideInput.value);
          onReviewChange({
            findingUpdate: {
              list: 'ariaE',
              index: idx,
              patch: { overrideDiameterCm: Number.isFinite(parsed) && parsed > 0 ? parsed : null },
            },
          });
        });

        return createElement('tr', {}, [
          createElement('td', {}, [makeJumpButton(site.id, `ARIA-E site ${site.id}`, `ariaE-jump-${idx}`, () => onJump('flair', site))]),
          createElement('td', {}, [statusSelect]),
          createElement('td', { text: site.longitudinalStatus }),
          createElement('td', { className: 'nd-numeric', text: dimCm.toFixed(2) }),
          createElement('td', { className: 'nd-numeric', text: (site.axialLongMm / 10).toFixed(2) }),
          createElement('td', {}, [overrideInput]),
          createElement('td', {}, [morphSelect]),
          createElement('td', { className: 'nd-numeric', text: site.volumeMl.toFixed(2) }),
          createElement('td', { text: formatLocation(site.location) }),
          createElement('td', { className: 'nd-numeric', text: site.centroidMm.map((v) => v.toFixed(1)).join(', ') }),
        ]);
      });
      stack.append(
        makeSection('ARIA-E candidate sites (FLAIR)', [
          createElement('p', {
            className: 'nd-report-notes',
            text: 'Click a site ID to jump the viewer. Confirm, reject, or override Ø (cm).',
          }),
          makeTable(
            ['Site', 'Review', 'Change', '3D Ø (cm)', 'Axial Ø (cm)', 'Override (cm)', 'Swelling / effacement', 'Vol (mL)', 'Location', 'RAS (mm)'],
            rows,
            { numericColumns: new Set([3, 4, 7, 9]) },
          ),
        ]),
      );
    } else {
      stack.append(
        makeSection('ARIA-E candidate sites (FLAIR)', [
          createElement('p', { className: 'nd-report-notes', text: 'No ARIA-E candidate sites detected.' }),
        ]),
      );
    }
  }

  // --- 4. ARIA-H Microhemorrhages Table ---
  if (report.inputs.hasHemo) {
    if (report.findings.ariaHMicrohemorrhages.length > 0) {
      const rows = report.findings.ariaHMicrohemorrhages.map((h, idx) => {
        const statusSelect = makeSelect(
          `Review status for ${h.id}`,
          `cmb-status-${idx}`,
          [
            ['accepted', 'Accepted'],
            ['rejected', 'Rejected (mimic)'],
          ],
          h.reviewStatus,
          (val) => onReviewChange({ findingUpdate: { list: 'ariaHMicrohemorrhages', index: idx, patch: { reviewStatus: val } } }),
        );
        const longSelect = makeSelect(
          `Longitudinal status for ${h.id}`,
          `cmb-long-${idx}`,
          [
            ['incident', 'New incident'],
            ['persistent', 'Persistent (baseline)'],
            ['ambiguous', 'Ambiguous'],
            ['undetermined', 'Undetermined'],
          ],
          h.longitudinalStatus,
          (val) => onReviewChange({ findingUpdate: { list: 'ariaHMicrohemorrhages', index: idx, patch: { longitudinalStatus: val } } }),
        );
        const sizeClassSelect = makeSelect(
          `Hemorrhage class for ${h.id}`,
          `cmb-macro-${idx}`,
          [
            ['micro', 'Micro (<=10 mm)'],
            ['macro', 'Macro (>10 mm)'],
          ],
          h.possibleMacrohemorrhage ? 'macro' : 'micro',
          (val) => onReviewChange({
            findingUpdate: {
              list: 'ariaHMicrohemorrhages',
              index: idx,
              patch: { possibleMacrohemorrhage: val === 'macro' },
            },
          }),
        );
        const matchLabel = h.matchedBaselineId ? `${h.matchedBaselineId} (${h.matchDistanceMm} mm)` : '—';
        return createElement('tr', {}, [
          createElement('td', {}, [
            makeJumpButton(
              h.possibleMacrohemorrhage ? `${h.id} (>10mm)` : h.id,
              `microhemorrhage ${h.id}`,
              `cmb-jump-${idx}`,
              () => onJump('hemo', h),
            ),
          ]),
          createElement('td', {}, [statusSelect]),
          createElement('td', {}, [longSelect]),
          createElement('td', {}, [sizeClassSelect]),
          createElement('td', { className: 'nd-numeric', text: h.maxDiameter3dMm.toFixed(1) }),
          createElement('td', { className: 'nd-numeric', text: h.peakProbability !== null ? h.peakProbability.toFixed(2) : '—' }),
          createElement('td', { text: matchLabel }),
          createElement('td', { text: formatLocation(h.location) }),
          createElement('td', { className: 'nd-numeric', text: h.centroidMm.map((v) => v.toFixed(1)).join(', ') }),
        ]);
      });
      stack.append(
        makeSection('ARIA-H microhemorrhages (SHIVA-CMB v5)', [
          createElement('p', {
            className: 'nd-report-notes',
            text: 'Reject mimics or adjudicate status; FDA grades new microbleeds (<=10 mm).',
          }),
          makeTable(
            ['Focus', 'Review', 'Status', 'Class', '3D Ø (mm)', 'Prob', 'Baseline match', 'Location', 'RAS (mm)'],
            rows,
            { numericColumns: new Set([4, 5, 8]) },
          ),
        ]),
      );
    } else {
      stack.append(
        makeSection('ARIA-H microhemorrhages (SHIVA-CMB v5)', [
          createElement('p', { className: 'nd-report-notes', text: 'No microhemorrhage candidates detected.' }),
        ]),
      );
    }

    // --- 5. ARIA-H Superficial Siderosis Table ---
    const addCssButton = createElement('button', {
      type: 'button',
      id: 'addManualCssButton',
      className: 'nd-btn nd-btn-secondary nd-btn-sm',
      'data-control-id': 'addManualCssButton',
      text: 'Add confirmed cSS area',
    });
    addCssButton.addEventListener('click', () => onReviewChange({ addManualSiderosis: true }));

    if (report.findings.ariaHSiderosis.length > 0) {
      const rows = report.findings.ariaHSiderosis.map((c, idx) => {
        const statusSelect = makeSelect(
          `Review status for superficial siderosis ${c.id}`,
          `css-status-${idx}`,
          [
            ['candidate', 'Unreviewed candidate'],
            ['confirmed', 'Confirmed cSS area'],
            ['rejected', 'Rejected (vein/artifact)'],
          ],
          c.reviewStatus,
          (val) => onReviewChange({ findingUpdate: { list: 'ariaHSiderosis', index: idx, patch: { reviewStatus: val } } }),
        );
        const longSelect = makeSelect(
          `Longitudinal status for superficial siderosis ${c.id}`,
          `css-long-${idx}`,
          [
            ['incident', 'New'],
            ['worsening', 'Worsening'],
            ['persistent', 'Persistent'],
            ['undetermined', 'Undetermined'],
          ],
          c.longitudinalStatus || 'undetermined',
          (val) => onReviewChange({ findingUpdate: { list: 'ariaHSiderosis', index: idx, patch: { longitudinalStatus: val } } }),
        );
        const idCell = c.source === 'manual-review'
          ? createElement('td', { text: `${c.id} (manual)` })
          : createElement('td', {}, [
              makeJumpButton(c.id, `superficial siderosis candidate ${c.id}`, `css-jump-${idx}`, () => onJump('siderosis', c)),
            ]);
        return createElement('tr', {}, [
          idCell,
          createElement('td', {}, [statusSelect]),
          createElement('td', {}, [longSelect]),
          createElement('td', { className: 'nd-numeric', text: Number.isFinite(c.maxDiameter3dMm) ? c.maxDiameter3dMm.toFixed(1) : '—' }),
          createElement('td', { className: 'nd-numeric', text: c.elongation !== undefined && c.elongation !== null ? String(c.elongation) : '—' }),
          createElement('td', { text: formatLocation(c.location) }),
          createElement('td', { text: c.confidenceNote || '' }),
        ]);
      });
      stack.append(
        makeSection('ARIA-H superficial siderosis (excluded until confirmed)', [
          createElement('p', {
            className: 'nd-report-notes',
            text: 'No DL model exists for cSS; candidates stay excluded until confirmed.',
          }),
          makeTable(
            ['Area', 'Review', 'Change', 'Length (mm)', 'Elongation', 'Location', 'Note'],
            rows,
            { numericColumns: new Set([3, 4]) },
          ),
          addCssButton,
        ]),
      );
    } else {
      stack.append(
        makeSection('ARIA-H superficial siderosis', [
          createElement('p', {
            className: 'nd-report-notes',
            text: 'No cSS candidates flagged. Confirm zero above or add a focal area.',
          }),
          addCssButton,
        ]),
      );
    }
  }

  // --- 6. Barkhof ARIA-E Grand Total Score (BGTS, 0-60) — FLAIR runs only ---
  if (report.inputs.hasFlair) {
    const bgtsOptions = [
      ['', '—'],
      ['0', '0 (Absent)'],
      ['1', '1 (Single <=2 cm)'],
      ['2', '2 (Multiple <=2 cm)'],
      ['3', '3 (>2 & <4 cm)'],
      ['4', '4 (>=4 cm)'],
      ['5', '5 (Whole region)'],
    ];
    const bgtsRows = BGTS_REGIONS.map((regionId) => {
      const r = report.bgts.regions[regionId];
      const mkScore = (feat, label) =>
        makeSelect(
          `${BGTS_REGION_LABELS[regionId]} ${label}`,
          `bgts-${regionId}-${feat}`,
          bgtsOptions,
          r[feat] === null ? '' : String(r[feat]),
          (val) =>
            onReviewChange({
              bgtsUpdate: {
                regionId,
                feature: feat,
                value: val === '' ? null : Number(val),
              },
            }),
        );
      return createElement('tr', {}, [
        createElement('td', { text: BGTS_REGION_LABELS[regionId] }),
        createElement('td', {}, [mkScore('parenchymalHyperintensity', 'parenchymal hyperintensity')]),
        createElement('td', {}, [mkScore('sulcalHyperintensity', 'sulcal hyperintensity')]),
        createElement('td', {}, [mkScore('gyralSwelling', 'gyral swelling')]),
        createElement('td', { className: 'nd-numeric', text: r.regionScore === null ? '—' : String(r.regionScore) }),
      ]);
    });

    const bgtsDetails = createElement('details', { id: 'bgtsDetails', className: 'nd-sidebar-section' }, [
      createElement('summary', {
        className: 'nd-section-title',
        text: `Barkhof ARIA-E Grand Total Score (BGTS): ${report.bgts.complete ? `${report.bgts.total} / 60` : `Incomplete (${report.bgts.assessedRegions}/12 regions)`}`,
      }),
      createElement('div', { className: 'nd-section-content' }, [
        createElement('p', {
          className: 'nd-report-notes',
          text: 'Rate each feature 0–5 per region; BGTS sums the 12 regional maxima.',
        }),
        makeTable(
          ['Region', 'Parenchymal', 'Sulcal', 'Swelling', 'Max'],
          bgtsRows,
          { numericColumns: new Set([4]) },
        ),
      ]),
    ]);
    bgtsDetails.open = bgtsWasOpen;
    stack.append(bgtsDetails);
  }

  container.replaceChildren(stack);

  if (focusedControlId) {
    const target = container.querySelector(`[data-control-id="${focusedControlId}"]`);
    if (target && !target.disabled) {
      target.focus({ preventScroll: true });
    }
  }
}
