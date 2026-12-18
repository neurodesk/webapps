import { traceCard, topic, writing } from './study-bank.js';

export const $ = id => document.getElementById(id);
export function node(tag, text = '', cls = '') {
  const root = document.createElement(tag);
  root.textContent = text;
  root.className = cls;
  return root;
}
// The output is private to this browser. Replacing it also drops the previous figure.
export function renderCellOutput(target, result) {
  target.textContent = result.error || result.text || (result.image ? '' : 'Python finished.');
  if (result.error || !result.image) return;
  const plot = node('img', '', 'rover-plot');
  plot.alt = 'Plot from the Python cell above';
  plot.src = 'data:image/png;base64,' + result.image;
  target.append(plot);
}
export const codeBlock = text => node('pre', text, 'rover-code rover-choice');
export const note = text => node('div', text, 'rover-meta');
export const group = (...nodes) => {
  const el = node('div', '', 'rover-choices');
  el.append(...nodes);
  return el;
};
export function action(id, title, handler) {
  const b = node('button', title, 'nd-btn nd-btn-secondary');
  if (id) b.id = id;
  b.type = 'button';
  b.onclick = handler;
  return b;
}
export function field(id, label, values, initial, handler) {
  const root = node('div', '', 'nd-field');
  const title = node('label', label);
  const select = node('select');
  title.htmlFor = select.id = id;
  select.replaceChildren(...values.map(([value, name]) => new Option(name, value)));
  select.value = String(initial);
  select.onchange = () => handler(select.value);
  root.append(title, select);
  return root;
}
export function box(...children) {
  const el = node('div', '', 'rover-cell rover-block');
  el.append(...children);
  return el;
}
export function status(id) {
  const result = node('div', '', 'rover-reward');
  result.id = id;
  result.setAttribute('role', 'status');
  return result;
}
export function disclose(label, ...children) {
  const detail = node('details', '', 'rover-stack');
  detail.append(node('summary', label), ...children);
  return detail;
}

export function paperBody(weeks, version, key, paper) {
  const body = node('article', '', 'rover-stack');
  body.append(node('strong', 'ENGG1001 · ' + paper + ' · Set ' + version + (key ? ' · Marking guide' : ' · Questions'), 'rover-title'),
    note('Practice only · Allow 5 minutes per topic. Credit sound logic in pseudocode separately from Python syntax. These guides are unofficial.'));
  weeks.forEach((w, i) => {
    const q = traceCard(w, version);
    const written = writing(w, version);
    const row = node('section', '', 'rover-badge');
    row.append(node('strong', (i + 1) + ' · ' + topic(w) + ' · 4 marks'));
    if (key) {
      row.append(node('p', 'A · ' + q.answer + ' (1 mark)'), node('p', q.steps.map(s => s[1]).join(' ')),
        node('strong', 'B · One possible answer'), codeBlock(written.code));
      for (const mark of written.marks) row.append(node('p', '□ 1 mark · ' + mark));
    } else {
      row.append(node('p', 'A · What is printed? Show your reasoning.'), codeBlock(q.code),
        node('p', 'Output _______________________'), node('p', 'B · ' + written.prompt),
        node('pre', '\n\n\n\n\n\n\n', 'rover-code'));
    }
    body.append(row);
  });
  return body;
}

export function printSheet(body) {
  const tab = window.open('about:blank', '_blank');
  if (!tab) return false;
  tab.opener = null;
  const doc = tab.document;
  doc.title = body.firstChild.textContent;
  const style = doc.createElement('style');
  style.textContent = '@page { margin: 18mm } body { font: 12pt/1.4 system-ui } section { break-inside: avoid; margin: 2em 0 } pre { white-space: pre-wrap; font-size: 11pt }';
  if (body.classList.contains('numpy-pilot')) {
    style.textContent += `
      @page { size: A4; margin: 15mm 16mm }
      body { font: 11pt/1.33 system-ui, sans-serif; color: #132c43 }
      h1 { font-size: 21pt; margin: 0 0 2mm; border-top: 5px solid #be5127; padding-top: 4mm }
      article > div { font-weight: 600; font-size: 9pt; white-space: pre-wrap }
      section { margin: 5mm 0 }
      strong { color: #963812 }
      p, pre { margin: 2mm 0 }
      pre { font: 10pt/1.45 Consolas, monospace }`;
  }
  doc.head.append(style);
  doc.body.replaceChildren(body.cloneNode(true));
  tab.print();
  return true;
}

export const testCases = [
  ['A battery is ready at 10 units or above. Return a Boolean.', 'x > 10', 'x >= 10', '10', 'True'],
  ['Report the number of readings, including repeated readings.', 'len(set(x))', 'len(x)', '[4, 4]', '2'],
  ['Return the absolute difference from the target of 5.', 'x - 5', 'abs(x - 5)', '3', '2'],
  ['Strip surrounding spaces and normalise a radio tag to uppercase.', 'x.upper()', 'x.strip().upper()', '" ok "', '"OK"'],
  ['Return the sum of strictly positive readings.', 'sum(x)', 'sum(v for v in x if v > 0)', '[-5, 1]', '1'],
  ['Return a fresh sorted list without changing the input.', 'x', 'sorted(x)', '[2, 1]', '[1, 2]'],
  ['Count the exact string "OK" in a list of status messages.', 'int("OK" in x)', 'x.count("OK")', '["OK","OK"]', '2'],
  ['Round travel time up to whole hours for x ≥ 0 km at 10 km/h. x is an integer.', 'x // 10', '(x + 9) // 10', '11', '2'],
];

// A counterexample must make a true claim about the reference AND fail
// for the suggested implementation. Restrict the assertion to literal data.
export function testProgram(i, assertion) {
  const [, wrong, right] = testCases[i];
  return `import ast
def proposed(x):
    return ${wrong}
def reference(x):
    return ${right}
def evaluate(source):
    tree = ast.parse(source.strip())
    if len(tree.body) != 1 or not isinstance(tree.body[0], ast.Assert):
        raise ValueError("Write one assert statement.")
    t = tree.body[0].test
    if not (isinstance(t, ast.Compare) and len(t.ops) == 1 and isinstance(t.ops[0], ast.Eq)
            and isinstance(t.left, ast.Call) and isinstance(t.left.func, ast.Name)
            and t.left.func.id == 'solve' and len(t.left.args) == 1 and not t.left.keywords):
        raise ValueError("Use assert solve(input) == expected with literal values.")
    x = ast.literal_eval(t.left.args[0])
    expected = ast.literal_eval(t.comparators[0])
    def integer(v):
        return type(v) is int
    def array(v, kind):
        return isinstance(v, list) and all(type(item) is kind for item in v)
    allowed = [integer(x), array(x, int), integer(x), type(x) is str, array(x, int), array(x, int), array(x, str), integer(x) and x >= 0]
    if not allowed[${i}]:
        raise ValueError("Check the input type and range in the brief.")
    return reference(x) == expected, proposed(x) != expected
valid, exposed = evaluate(${JSON.stringify(assertion)})`;
}
