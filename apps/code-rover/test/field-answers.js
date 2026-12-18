// Alternative implementations to cross-check the JS simulations in the shipped Python interpreter.
const answers = [
  {
    body: 'b = 0\nout = []\nfor pv, load in rows:\n    b = min(setting, max(0, b + pv - load))\n    out.append(b)\nreturn out',
    alternate: 'return [0.95 * b for b in greedy(rows, setting)]',
  },
  { expression: 'y - setting * (x - 20)' },
  {
    expression: 'min(y, (x * setting) ** 0.5)',
    alternate: 'return [0.95 * min(posted, (setting * radius)**0.5) for radius, posted in rows]',
  },
  {
    body: 'depth = 0\nout = []\nfor rain, flow in rows:\n    depth = max(0, depth + rain + flow - setting)\n    out.append(depth)\nreturn out',
    alternate:
      'out = [0]\nfor a, b in rows:\n    out.append(max(0, out[-1] + a + b - setting))\nreturn out[1:]',
  },
  {
    body: 'a = [x-y for x,y in rows]\nreturn [sum(a[max(0,k-setting):k]) / min(setting,k) for k in range(1,len(a)+1)]',
    alternate:
      'q = []\nout = []\nfor x,y in rows:\n    q = (q + [x-y])[-setting:]\n    out.append(sum(q)/len(q))\nreturn out',
  },
  {
    body: 'q = 0\nout = []\nfor a, lost in rows:\n    q = max(0, q+a-(setting-lost)//2)\n    out.append(q)\nreturn out',
    alternate:
      'out = [0]\nfor a, lost in rows:\n    count = out[-1]+a\n    out.append(count-min(count, (setting-lost)//2))\nreturn out[1:]',
  },
  {
    body: 'out=[]\nfails=0\nfor i,(load,shift) in enumerate(rows,1):\n    fails += load > setting+shift\n    out.append(100*fails/i)\nreturn out',
    alternate: 'a = [int(x>setting+y) for x,y in rows]\nreturn [sum(a[:k])*100/k for k in range(1,len(a)+1)]',
  },
];
export function labAnswer(id, alternate = false) {
  const { body, expression, alternate: alt } = answers[id];
  const normal = body || 'return [' + expression + ' for x,y in rows]';
  const fn = (name, text) =>
    'def ' + name + '(rows, setting):\n    ' + text.replaceAll('\n', '\n    ') + '\n';
  if (!alternate) return fn('solve', normal);
  return (
    (id === 0 ? fn('greedy', normal) : '') +
    fn('solve', alt || 'out=[]\nfor x,y in rows:\n    out.append(' + expression + ')\nreturn out')
  );
}
