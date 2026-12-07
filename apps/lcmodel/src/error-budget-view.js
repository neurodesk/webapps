// Error propagation viewer: per-step variance decomposition, step provenance,
// and separate discrete signed method sensitivities. Uses shared design-system
// table and typography classes only.

import { errorBudgetSvg } from "@neurodesk/lcmodel/error-budget";
import { formatConc } from "@neurodesk/lcmodel/report";

function cell(doc, tag, text, attrs = {}) {
  const el = doc.createElement(tag);
  el.textContent = text;
  for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, v);
  return el;
}

function heading(doc, text) {
  const p = doc.createElement("p");
  p.className = "nd-section-title";
  p.textContent = text;
  return p;
}

function makeTable(doc, headers, rows) {
  const table = doc.createElement("table");
  table.className = "nd-data-table lcm-group";
  const thead = doc.createElement("thead");
  const hr = doc.createElement("tr");
  for (const h of headers) hr.append(cell(doc, "th", h));
  thead.append(hr);
  const tbody = doc.createElement("tbody");
  for (const r of rows) tbody.append(r);
  table.append(thead, tbody);
  return table;
}

/** Render a computed error budget into `host`. */
export function renderErrorBudgetView(host, budget) {
  const doc = host.ownerDocument;
  host.textContent = "";
  if (!budget) {
    const empty = doc.createElement("p");
    empty.className = "nd-hint";
    empty.textContent = "Enable Error propagation in Fitting settings to decompose per-step uncertainty.";
    host.append(empty);
    return;
  }

  const frag = doc.createDocumentFragment();
  frag.append(heading(doc, `Pipeline error propagation (${budget.tier})`));

  const summary = doc.createElement("p");
  summary.className = "nd-hint";
  summary.textContent = `Estimand: ${budget.estimand} (${budget.unit}). Assessed steps combine in quadrature so variance shares sum to 100%.`;
  frag.append(summary);

  if (budget.unassessedNotes?.length) {
    const warn = doc.createElement("p");
    warn.className = "nd-message info";
    warn.textContent = `Not assessed: ${budget.unassessedNotes.join(" · ")}`;
    frag.append(warn);
  }

  // Variance-share horizontal bar chart (uses currentColor + opacity only).
  const svgMarkup = errorBudgetSvg(budget);
  if (svgMarkup) {
    const wrap = doc.createElement("div");
    wrap.className = "lcm-budget-chart";
    wrap.innerHTML = svgMarkup;
    frag.append(wrap);
  }

  // Per-metabolite propagated SD and step variance shares.
  const activeSteps = budget.steps.filter((s) => s.assessed);
  const hasCrlbCheck = budget.metabolites.some((m) => m.crlbCheck);
  frag.append(heading(doc, "Per-metabolite error budget"));
  const metRows = budget.metabolites
    .filter((m) => m.status !== "unidentifiable" && m.totalSdPercent != null)
    .map((m) => {
      const tr = doc.createElement("tr");
      if (m.combination) tr.className = "lcm-combination";
      tr.append(
        cell(doc, "th", m.name, { scope: "row" }),
        cell(doc, "td", formatConc(m.value)),
        cell(doc, "td", `±${m.totalSdPercent}%`),
        cell(doc, "td", m.totalRandomSdPercent != null ? `${m.totalRandomSdPercent}%` : "—"),
        cell(doc, "td", m.totalParametricSdPercent != null ? `${m.totalParametricSdPercent}%` : "—"),
        ...activeSteps.map((s) => {
          const st = m.steps[s.id];
          if (st?.sdPercent == null) return cell(doc, "td", "—");
          if (s.includedInTotal === false) return cell(doc, "td", `${st.sdPercent}% (diag)`);
          return cell(doc, "td", `${st.sdPercent}% (${st.varianceShare ?? 0}%)`);
        }),
        ...(hasCrlbCheck ? [cell(doc, "td", m.crlbCheck ? `${m.crlbCheck.fitterSdPercent}% vs ${m.crlbCheck.frozenJackknifeSdPercent ?? "—"}%` : "—")] : []),
      );
      return tr;
    });
  frag.append(makeTable(
    doc,
    [
      "Metabolite",
      `Value (${budget.unit})`,
      "Total SD",
      "Random SD",
      "Parametric SD",
      ...activeSteps.map((s) => `${s.label.replace(/ \(.*\)$/, "")} (SD / Var%)`),
      ...(hasCrlbCheck ? ["CRLB vs Frozen JK"] : []),
    ],
    metRows,
  ));

  // Step provenance table.
  frag.append(heading(doc, "Pipeline steps"));
  const stepRows = budget.steps.map((s) => {
    const tr = doc.createElement("tr");
    if (!s.assessed) tr.className = "lcm-uncertain";
    tr.append(
      cell(doc, "th", s.label, { scope: "row" }),
      cell(doc, "td", s.kind),
      cell(doc, "td", s.assessed ? (s.approximate ? "Assessed (approx.)" : "Assessed") : "Not assessed"),
      cell(doc, "td", s.assessed ? s.method : (s.reason ?? "")),
    );
    return tr;
  });
  frag.append(makeTable(doc, ["Step", "Class", "Status", "Method / note"], stepRows));

  // Separate discrete signed method sensitivities (never combined into variance).
  if (budget.sensitivities?.length) {
    frag.append(heading(doc, "Method sensitivities (signed % change, separate from variance)"));
    const sensRows = [];
    for (const s of budget.sensitivities) {
      for (const [met, delta] of Object.entries(s.deltasPercent ?? {})) {
        const tr = doc.createElement("tr");
        const val = typeof delta === "object" && delta !== null
          ? `GM-only ${delta.gmOnly >= 0 ? "+" : ""}${delta.gmOnly}% / WM-only ${delta.wmOnly >= 0 ? "+" : ""}${delta.wmOnly}%`
          : `${delta >= 0 ? "+" : ""}${delta}%`;
        tr.append(
          cell(doc, "th", s.label, { scope: "row" }),
          cell(doc, "td", met),
          cell(doc, "td", val),
        );
        sensRows.push(tr);
      }
    }
    if (sensRows.length) {
      frag.append(makeTable(doc, ["Choice", "Metabolite", "Signed change"], sensRows));
    }
  }

  host.append(frag);
}
