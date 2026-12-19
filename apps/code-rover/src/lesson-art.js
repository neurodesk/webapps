// Draw in the document's own colours. The labels, outlines and alternative
// text carry the meaning even on a monochrome printout. Never draw inferences
// about a student's program: the diagrams only describe the built-in cases.
export function illustration(week, board, frame) {
  const changed = frame >= 3;
  const show = frame === 2 || frame === 4;
  const guide = frame === 1 || show;
  const ns = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(ns, 'svg');
  svg.setAttribute('viewBox', '0 0 500 212');
  svg.setAttribute('width', '100%');
  svg.setAttribute('role', 'img');
  svg.setAttribute('class', 'rover-plot');
  const ink = 'currentColor';
  const accent = 'var(--nd-color-primary, currentColor)';
  function draw(tag, attributes, value) {
    const el = document.createElementNS(ns, tag);
    for (const [k, v] of Object.entries(attributes)) el.setAttribute(k, v);
    if (value != null) el.textContent = value;
    svg.append(el);
  }
  function label(x, y, value, size = 21, bold = false) {
    draw('text', { x, y, fill: ink, 'text-anchor': 'middle', 'font-size': size, 'font-weight': bold ? 700 : 500 }, value);
  }
  function line(x1, y1, x2, y2, width = 2, focus = false, dash = '') {
    draw('line', { x1, y1, x2, y2, stroke: focus ? accent : ink, 'stroke-width': width,
      'stroke-linecap': 'round', ...(dash ? { 'stroke-dasharray': dash } : {}) });
  }
  function arrow(x, y, end, bottom = y) {
    const angle = Math.atan2(bottom - y, end - x);
    line(x, y, end, bottom, 3);
    for (const d of [-0.48, 0.48])
      line(end, bottom, end - 11 * Math.cos(angle + d), bottom - 11 * Math.sin(angle + d), 3);
  }
  function dot(cx, cy, r = 6, fill = ink) {
    draw('circle', { cx, cy, r, fill });
  }
  function block(x, y, w, h, hot = false) {
    const rect = { x, y, width: w, height: h, rx: Math.min(9, h / 5) };
    draw('rect', { ...rect, fill: hot ? accent : ink, opacity: hot ? 0.15 : 0.04 });
    draw('rect', { ...rect, fill: 'none', stroke: hot ? accent : ink, 'stroke-width': hot ? 4 : 1.5 });
  }
  function cell(cx, cy, width, text, hot = false, size = 23) {
    block(cx - width / 2, cy - 23, width, 46, hot);
    label(cx, cy + size * 0.34, text, size, hot);
  }
  function row(y, values, hot = () => false, size = 23) {
    const d = 458 / values.length;
    values.forEach((v, i) => cell(21 + d * (i + 0.5), y, d - 11, v, hot(i), size));
  }
  function chain(names, values, title) {
    label(250, 32, title, 22, true);
    for (let i = 0; i < 3; i++) {
      const x = 80 + i * 170;
      label(x, 87, names[i], 19);
      cell(x, 133, 132, values[i], guide && i === (show ? 2 : 1), 21);
      if (i < 2) arrow(x + 71, 133, x + 98);
    }
    return title + '. ' + names.map((name, i) => name + ' ' + values[i]).join(', ');
  }
  function links(a, b, original, edited, separate) {
    const split = separate && (guide || changed);
    cell(96, 58, 142, a);
    cell(96, 154, 142, b, guide && !show);
    const top = split ? 58 : 106;
    arrow(175, 58, 274, top);
    arrow(175, 154, 274, split ? 154 : top);
    cell(381, top, 192, show && !split ? edited : original, show && !split, 21);
    if (split) cell(381, 154, 192, show ? edited : original, show, 21);
    return split ? a + ' and ' + b + ' point to separate objects. ' + a + ' holds ' + original + '. ' + b + ' holds ' + (show ? edited : original)
      : a + ' and ' + b + ' both point to ' + (show ? edited : original);
  }
  function axis(xs, ys, xMax, yMax, unit, lift) {
    const x = (v) => 62 + (v * 384) / xMax;
    const y = (v) => 166 - (v * 120) / yMax;
    arrow(62, 166, 474);
    arrow(62, 166, 62, 22);
    label(130, 23, unit, 17);
    label(475, 192, 's', 17);
    // Leave the sample to be predicted off both the plot and its spoken description.
    const missing = !lift && !guide;
    xs.forEach((v, i) => {
      if (missing && i === 1) return;
      label(x(v), 191, v, 19);
      label(33, y(ys[i]) + 6, ys[i], 19);
      if (ys[i]) {
        line(x(v), 165, x(v), y(ys[i]), 1.5, false, '5 6');
        line(63, y(ys[i]), x(v), y(ys[i]), 1.5, false, '5 6');
      }
      if (i && !missing) line(x(xs[i - 1]), y(ys[i - 1]), x(v), y(ys[i]), 4, guide);
      dot(x(v), y(ys[i]), 7);
    });
    if (guide && lift) {
      arrow(x(xs[0]), y(ys[0]), x(xs[1]), y(ys[0]));
      label((x(xs[0]) + x(xs[1])) / 2, y(ys[0]) - 10, 'Δt', 17, true);
      arrow(x(xs[1]), y(ys[0]), x(xs[1]), y(ys[1]) + 7);
    }
    return unit + ' against time. ' + xs.map((v, i) =>
      missing && i === 1 ? 'middle point to predict' : v + ' s at ' + ys[i] + ' m').join(', ');
  }
  function plot() {
    switch (week * 10 + board) {
      case 10: {
        const start = changed ? 8 : 4;
        const x = (v) => 39 + v * 30;
        line(x(0), 138, x(14), 138);
        for (let i = 0; i <= 14; i += 2) {
          line(x(i), 131, x(i), 146);
          if (i <= start || show) label(x(i), 171, i, 18);
        }
        label(x(0), 110, 'Base', 18);
        dot(x(start), 138);
        label(x(start), 110, 'Start', 18, true);
        if (guide) line(x(start), 138, x(start + 6), 138, 5, true);
        for (let i = 0; i < 3; i++) {
          const left = x(start + i * 2);
          arrow(left, 65, left + 56);
          label(left + 28, 49, '2 m', 18);
        }
        if (show) dot(x(start + 6), 138, 9, accent);
        return 'Start at ' + start + ' metres and take three forward steps of 2 metres.';
      }
      case 11: {
        const total = changed ? 20 : 17;
        for (let i = 0; i < 4; i++) {
          const x = 27 + i * 115;
          if (guide) block(x, 53, 100, 96, i * 5 + 5 <= total);
          for (let j = 0; j < 5; j++) {
            if (i * 5 + j >= total) continue;
            const left = x + j * 17 + 10;
            block(left, 76, 12, 53);
            line(left + 4, 71, left + 8, 71, 3);
          }
        }
        label(250, 189, total + ' cells · 5 per pack', 23, true);
        return total + ' cells arranged in groups of five.';
      }
      case 20:
        return chain(['First', 'Second', changed ? 'Sum' : 'Join'],
          [changed ? 12 : '"12"', changed ? 3 : '"3"', show ? (changed ? '15' : '"123"') : '?'],
          changed ? 'Integers' : 'Strings');
      case 21:
        return links(changed ? 'pressure' : 'saved', changed ? 'saved' : 'pressure', '8', '10', show);
      case 30:
        return chain(['Length', 'Area × 1', 'Area × 3'],
          [changed ? '5 m' : '4 m', guide ? (changed ? '10 m²' : '8 m²') : '?', show ? (changed ? '30 m²' : '24 m²') : '?'],
          'Call area(length) · width 2 m');
      case 31:
        return chain(['Outer load', 'Local load', 'Returned'], [6, changed ? '10 + 2' : '6 + 2', show ? (changed ? 12 : 8) : '?'], 'Caller → adjust → caller');
      case 40:
        cell(250, 40, 161, changed ? '3 > 3' : '3 ≥ 3', guide);
        arrow(210, 72, 124, 137);
        arrow(290, 72, 376, 137);
        label(124, 99, 'True', 19);
        label(379, 99, 'False', 19);
        cell(124, 169, 138, 'go', show && !changed);
        cell(376, 169, 138, 'stop', show && changed);
        return 'Test the clearance. True goes to go, false goes to stop.';
      case 41: {
        const vals = changed ? [2] : [9, 6, 3, 0];
        label(250, 32, 'Charge before each test', 22, true);
        row(83, vals.map((v, i) => i && !guide ? '?' : v));
        row(157, vals.map((v) => show ? (v >= 3 ? 'move' : 'stop') : '≥ 3 ?'), (i) => show && vals[i] < 3, 20);
        return 'Test the charge before every move. ' + (guide ? vals.join(', ') : 'Each move costs 3.');
      }
      case 50:
        return links('raw', 'clean', '[4, 7, 9]', '[0, 7, 9]', changed);
      case 51: {
        const end = changed ? 1 : 4;
        const x = (v) => 21 + v * 91.6;
        for (let i = 0; i < 5; i++) label(x(i + 0.5), 57, i, 20);
        row(102, [8, 3, 6, 2, 9], (i) => guide && i >= 1 && i < end);
        if (guide) {
          for (const i of [1, end]) line(x(i), 71, x(i), 148, 4, true);
          line(x(1), 148, x(end), 148, 4, true);
        }
        label(250, 188, 'v[1:' + end + ']', 24, true);
        return 'Indices zero to four hold 8, 3, 6, 2 and 9. The boundaries are 1 and ' + end + '.';
      }
      case 60:
      case 71:
      case 130:
      case 140:
      case 141: {
        const [title, inputs, values] = {
          60: [changed ? 'Reset each pass' : 'Running total', ['+4', '+1', '+3'], changed ? [4, 1, 3] : [4, 5, 8]],
          71: ['Test the current function', ['9', '10', '11'], ['False', 'False', 'True']],
          130: [changed ? 'Clamp at the end' : 'Clamp each step', ['Start', '−5', '+4'], [3, changed ? '−2' : 0, changed ? 2 : 4]],
          140: ['Energy after each request', ['Pay 3', 'Pay 6?', 'Pay 1?'], [4, changed ? 'skip' : 'stop', changed ? 3 : '—']],
          141: ['Inside total(xs)', ['Read 2', 'Read 5', 'Read 1'], changed ? [2, 7, 8] : ['return 2', '—', '—']],
        }[week * 10 + board];
        label(250, 34, title, 22, true);
        row(84, inputs, (i) => guide && week === 7 && (changed ? i === 1 : i === 2));
        const result = values.map((v, i) => show || (guide && i < 2 && week !== 7) ? v : '?');
        const focus = week === 7 && changed ? 1 : values.findLastIndex((v) => v !== '—');
        row(163, result, (i) => show && i === focus);
        return title + '. ' + inputs.join(', ') + '. Trace ' + result.join(', ');
      }
      case 61:
        return chain(['Line 1', 'Line 2', 'Line 3'], ['4', '?', '6'].map((s, i) =>
          guide && !changed ? '“' + s + '”' : '“' + (i ? '' : ' ') + s + '\\n”'), guide && !changed ? 'After strip()' : 'Raw file lines');
      case 70:
        label(250, 34, 'Events in arrival order', 22, true);
        row(83, ['A', 'B', 'A'], (i) => guide && i !== 1);
        row(163, [(changed ? 'A starts at 1' : 'A starts at 0'), 'A ends at ' + (show ? (changed ? 3 : 2) : '?')], (i) => show && i === 1, 20);
        return 'A, B and A arrive. Start A at ' + Number(changed) + '.';
      case 80:
      case 81: {
        const csv = board === 1;
        const data = csv ? [[0, 6], [1, 8], [2, 4]] : [[1, 8], [2, 5], [3, 9]];
        const selected = (r, c) => changed ? (csv ? c === 0 : r === 1) : c === 1;
        label(160, 26, csv ? 's' : 'col 0', 19);
        label(258, 26, csv ? 'V' : 'col 1', 19);
        data.forEach((pair, r) => {
          const y = 61 + r * 56;
          label(60, y + 7, 'row ' + r, 19);
          pair.forEach((v, c) => cell(160 + 98 * c, y, 86, v, guide && selected(r, c)));
        });
        arrow(312, 116, 350);
        label(412, 82, changed ? (csv ? '[:, 0]' : '[1, :]') : '[:, 1]', 23, true);
        const values = data.flatMap((pair, r) => pair.filter((_, c) => selected(r, c)));
        const list = csv ? guide : show;
        label(412, 134, list ? '[' + values.join(', ') + ']' : '?', 21);
        return 'Array with rows ' + data.map((v) => v.join(', ')).join(' then ') +
          (list ? '. Selected values ' + values.join(', ') : '.');
      }
      case 90:
      case 131: {
        const mask = week === 9;
        const data = mask ? [28, 30, 33, 29] : [0.32, 0.15, 0.65, 0.07];
        const test = (x) => mask ? (changed ? x > 30 : x >= 30) : x < (changed ? 0.2 : 0.5);
        const testName = mask ? (changed ? '> 30 °C' : '≥ 30 °C') : changed ? '< 0.2' : '< 0.5';
        label(250, 33, (mask ? 'Temperature ' : 'Draw ') + testName, 22, true);
        row(85, data, (i) => guide && test(data[i]));
        const flags = data.map((x) => guide ? (test(x) ? 'True' : 'False') : '?');
        row(162, flags, (i) => guide && test(data[i]), 20);
        return 'Compare ' + data.join(', ') + ' with ' + testName + '. ' + flags.join(', ');
      }
      case 91:
        return axis([0, changed ? 2 : 1, 4], [0, 4, 8], 4, 8, 'Position (m)');
      case 100:
        for (const [i, v] of [40, 36].entries()) {
          const y = 60 + 79 * i;
          label(80, y + 8, i ? 'Actual' : 'Model', 20);
          block(157, y - 20, v * 7.6, 42, i === Number(changed));
          label(264, y + 9, v + ' m', 22, true);
        }
        if (guide) line(431, 90, 461, 90, 5, true);
        label(250, 197, 'Reference · ' + (changed ? 'measurement' : 'prediction'), 19);
        return 'Predicted 40 metres. Measured 36 metres. Reference is the ' + (changed ? 'measurement' : 'prediction');
      case 101:
        label(250, 32, changed ? 'Absolute distances' : 'Signed differences', 22, true);
        line(46, 106, 454, 106);
        for (let i = 0; i < 3; i++) {
          const x = 82 + i * 168;
          dot(x, 106, 7);
          label(x, 143, 8 + i * 2, 22, true);
          label(x, 174, i === 1 ? 'Target' : 'Reading', 17);
          if (i !== 1 && guide) {
            arrow(250, 88, x, 88);
            label((250 + x) / 2, 73, i === 0 && !changed ? '−2' : '2', 21);
          }
        }
        return 'Two observations, 8 and 12, on either side of target 10.';
      case 110:
        return axis([2, changed ? 8 : 5], [3, 15], 8, 15, 'Position (m)', true);
      case 111: {
        const middle = changed ? 4 : 7;
        const end = changed ? 3 : 5;
        const x = (i) => 54 + i * 55;
        line(39, 162, 459, 162);
        for (let i = 0; i <= 7; i++) label(x(i), 189, i, 17);
        label(250, 28, (changed ? 1 : 2) + ' s per interval', 20, true);
        dot(x(1), 162);
        label(x(1), 135, 'Start', 18);
        if (guide) {
          arrow(x(1), 73, x(middle));
          label((x(1) + x(middle)) / 2, 59, '+3 m/s', 18);
          arrow(x(middle), 110, x(end));
          label((x(middle) + x(end)) / 2, 98, '−1 m/s', 18);
          line(x(middle), 73, x(middle), 159, 1.5, false, '4 5');
          if (show) dot(x(end), 162, 9, accent);
        }
        return 'From position 1 move at 3 m/s, then −1 m/s. Each interval lasts ' + (changed ? 'one second.' : 'two seconds.');
      }
      case 120:
        return links('a', 'b', 'charge = 9', 'charge = 7', changed);
      case 121:
        for (let i = 0; i < 2; i++) {
          const x = 133 + i * 234;
          const target = i === Number(changed);
          const value = (i ? 8 : 1) + (show && target ? 3 : 0);
          label(x, 38, i ? 'Rover b' : 'Rover a', 21, true);
          block(x - 84, 64, 168, 65, guide && target);
          label(x, 106, 'x = ' + value, 24, true);
          for (const d of [-56, 56]) dot(x + d, 136, 14);
          if (target) label(x, 188, 'move()', 22, true);
        }
        return 'Two separate instances. Call move on ' + (changed ? 'b.' : 'a.');
    }
  }
  svg.setAttribute('aria-label', plot());
  return svg;
}
