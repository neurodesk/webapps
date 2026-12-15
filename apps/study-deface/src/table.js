// The Study table: one row per series, with what it will be saved as. Rows come from
// planRows() in config.js; this module only draws them and reports the user's choices.
// Original identifiers appear in table cells only, never in a title, a label or a log.
// A locked or left-out row's controls are disabled; the shared stylesheet dims them.
import { METHOD_LABELS } from "./config.js";

const DEFACE_OPTIONS = [
  ["default", "Default"],
  ...Object.entries(METHOD_LABELS).map(([value, label]) => [value, value === "none" ? "None" : label]),
];

/**
 * @param {{ body: HTMLTableSectionElement, onInclude: (id: string, include: boolean) => void,
 *   onDeface: (id: string, method: string) => void, onView: (id: string) => void }} options
 */
export function createStudyTable({ body, onInclude, onDeface, onView }) {
  const doc = body.ownerDocument;

  function element(tag, props = {}, children = []) {
    const node = doc.createElement(tag);
    for (const [key, value] of Object.entries(props)) {
      if (key === "dataset") Object.assign(node.dataset, value);
      else if (key in node) node[key] = value;
      else node.setAttribute(key, value);
    }
    node.append(...children);
    return node;
  }

  const lines = values => values.filter(Boolean).map(text => element("div", { textContent: text }));

  function row(item, { hideOriginals, busy }) {
    const label = `series ${item.number}`;
    const include = element("input", {
      type: "checkbox",
      checked: item.include,
      disabled: busy || item.includeLocked,
      "aria-label": `Include ${label}`,
      dataset: { control: "include" },
    });
    include.addEventListener("change", () => onInclude(item.id, include.checked));

    const deface = element("select", {
      disabled: busy || !item.include || item.defaceLocked,
      "aria-label": `Defacing for ${label}`,
      dataset: { control: "deface" },
    }, DEFACE_OPTIONS.map(([value, text]) => element("option", { value, textContent: text })));
    deface.value = item.deface;
    deface.addEventListener("change", () => onDeface(item.id, deface.value));

    const view = element("button", {
      type: "button",
      className: "nd-btn nd-btn-secondary nd-btn-sm",
      textContent: "View",
      disabled: busy || !item.viewable,
      "aria-label": `View ${label}`,
      dataset: { control: "view" },
    });
    view.addEventListener("click", () => onView(item.id));

    const original = hideOriginals
      ? [`Participant ${item.original.source}`]
      : [item.original.participant, item.original.date];
    const series = hideOriginals
      ? [String(item.original.seriesNumber || item.number)]
      : [[item.original.seriesNumber, item.original.description].filter(Boolean).join(" · ") || String(item.number)];
    const paths = item.outputs.length ? item.outputs.filter(path => path.endsWith(".nii.gz")) : [item.path || "—"];

    const cells = [
      [include],
      lines(original),
      lines(series),
      [item.type],
      lines(paths),
      [deface],
      [item.scrubbed],
      [item.status],
      [view],
    ];
    const tr = element("tr", { dataset: { row: item.id } }, cells.map(content => element("td", {}, content)));
    if (["attention", "failed", "review"].includes(item.flag)) tr.dataset.flag = item.flag;
    return tr;
  }

  return {
    /** Redraw every row, keeping keyboard focus on the control it was on. */
    render(rows, options = {}) {
      const active = doc.activeElement;
      const focused = body.contains(active)
        ? { row: active.closest("tr")?.dataset.row, control: active.dataset.control }
        : null;
      body.replaceChildren(...rows.map(item => row(item, options)));
      if (!focused) return;
      const next = [...body.rows].find(tr => tr.dataset.row === focused.row)
        ?.querySelector(`[data-control="${focused.control}"]`);
      if (next && !next.disabled) next.focus();
    },
  };
}
