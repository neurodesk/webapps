// Four short, connected cells per project. Each cell has its own output and
// contract. Fixtures are invented for practice, not measurements or advice.
const make = (title, weeks, mission, data, stages) => ({
  title,
  weeks,
  mission,
  data,
  stages: stages.map(([goal, hint, answer, check, display]) => ({
    goal,
    hint,
    check,
    start: '# ' + goal + '\n# Write Python here\nprint(' + display + ')',
    answer: answer + '\nprint(' + display + ')',
  })),
});
export const studios = [
  make(
    'Brisbane flood model',
    [1, 3, 5, 8],
    'Estimate runoff into a fictional Brisbane detention basin. Steady rain, no outflow. Use SI units.',
    'rain_mm = 60\narea_m2 = 2000\nrunoff = 0.7\ncapacity = 70',
    [
      [
        'Convert rain_mm to depth in metres.',
        'Divide by 1000.',
        'depth = rain_mm / 1000',
        'abs(depth - .06) < 1e-9',
        'depth',
      ],
      [
        'Define volume(d) for runoff in cubic metres.',
        'Multiply d by catchment area and runoff fraction.',
        'def volume(d):\n    return d * area_m2 * runoff',
        'abs(volume(depth)-84)<1e-6 and abs(volume(.05)-70)<1e-6',
        'volume(depth)',
      ],
      [
        'Find excess above capacity, never below zero.',
        'Use max with zero.',
        'excess = max(0, volume(depth) - capacity)',
        'abs(excess - 14)<1e-6',
        'excess',
      ],
      [
        'Calculate spills for 20, 50 and 80 mm as a NumPy vector.',
        'Apply np.maximum to volumes minus capacity.',
        'import numpy as np\nspills = np.maximum(volume(np.array([20,50,80])/1000) - capacity, 0)',
        'isinstance(spills,__import__("numpy").ndarray) and spills.shape==(3,) and __import__("numpy").allclose(spills,[0,0,42])',
        'spills',
      ],
    ],
  ),
  make(
    'Solar farm optimisation',
    [2, 4, 6, 9],
    'Choose the best tilt for four equal one-hour daylight periods. Compare total energy in kWh.',
    'panels = "20"\nflat = [1, 2, 3, 1]\ntilted = [1, 3, 3, 2]\nlimit = 45',
    [
      [
        'Convert panels to an integer count.',
        'Use int before multiplying.',
        'count = int(panels)',
        'type(count)==int and count==20',
        'count',
      ],
      [
        'Define export_kw(x) to cap count times x at limit.',
        'Return the smaller of two powers.',
        'def export_kw(x):\n    return min(count*x, limit)',
        'export_kw(1)==20 and export_kw(4)==45',
        'export_kw(3)',
      ],
      [
        'Find flat_kwh by adding the capped hourly powers.',
        'Accumulate once per entry in flat.',
        'flat_kwh = sum(export_kw(x) for x in flat)',
        'flat_kwh==125',
        'flat_kwh',
      ],
      [
        'Find gain in kWh for tilted over flat. Plot both capped curves on axes named ax.',
        'Compare sums, then plot both against hour.',
        'import matplotlib.pyplot as plt\na = [export_kw(x) for x in flat]\nb = [export_kw(x) for x in tilted]\ngain = sum(b)-flat_kwh\nax = plt.gca()\nplt.plot(a,label="Flat")\nplt.plot(b,label="Tilted")\nplt.ylabel("Power (kW)")\nplt.xlabel("Hour")\nplt.legend()',
        'gain==25 and len(ax.lines)>=2 and any(list(line.get_ydata())==[20,40,45,20] for line in ax.lines) and any(list(line.get_ydata())==[20,45,45,40] for line in ax.lines)',
        'gain',
      ],
    ],
  ),
  make(
    'Medical imaging and signals',
    [5, 8, 9, 10],
    'Inspect a synthetic image strip sampled at three instants. Pixel values are arbitrary. No patient data or diagnosis.',
    'strip = [[0,2,4,0], [0,4,6,0], [0,8,10,0]]\nreference = 6',
    [
      [
        'Slice the two inner pixels of the first row into core.',
        'Exclude both zero borders.',
        'core = strip[0][1:-1]',
        'core==[2,4]',
        'core',
      ],
      [
        'Make a NumPy array roi of both inner pixels at every instant.',
        'Slice both axes.',
        'import numpy as np\nroi = np.array(strip)[:,1:-1]',
        '__import__("numpy").array_equal(roi,[[2,4],[4,6],[8,10]])',
        'roi',
      ],
      [
        'Get the mean signal over the pixels at each instant.',
        'Average across columns with axis=1.',
        'signal = roi.mean(axis=1)',
        '__import__("numpy").array_equal(signal,[3,5,9])',
        'signal',
      ],
      [
        'Find the peak percentage above reference as rise.',
        'Scale the difference by the reference.',
        'rise = 100 * (max(signal)-reference)/reference',
        'abs(rise-50)<1e-6',
        'rise',
      ],
    ],
  ),
  make(
    'Autonomous vehicle',
    [3, 4, 7, 12],
    'Program a virtual cart at walking speed. One tick moves one grid square. A missing reading stops it.',
    'grid = {0: 3, 1: 2, 2: 1, 3: 0}\nmargin = 1',
    [
      [
        'Define safe(x) as the distance beyond margin.',
        'Return a difference.',
        'def safe(x):\n    return x-margin',
        'safe(5)==4 and safe(0)==-1',
        'safe(2)',
      ],
      [
        'Define move(x) to return 1 for positive clearance or 0 otherwise.',
        'Check safe(x) before moving.',
        'def move(x):\n    if safe(x)>0:\n        return 1\n    return 0',
        'move(0)==0 and move(1)==0 and move(3)==1',
        'move(1)',
      ],
      [
        'Define command(i) with a safe fallback for a missing grid key.',
        'Read the grid with get, then call move.',
        'def command(i):\n    return move(grid.get(i, 0))',
        'command(0)==1 and command(2)==0 and command(15)==0',
        'command(5)',
      ],
      [
        'Create Cart with x initially 0 and tick() using command.',
        'Update self.x from its current location.',
        'class Cart:\n    def __init__(self):\n        self.x = 0\n    def tick(self):\n        self.x += command(self.x)',
        '(lambda a,b: ([a.tick() for _ in range(4)], a.x, b.x)[1:]==(2,0))(Cart(),Cart())',
        'Cart().x',
      ],
    ],
  ),
  make(
    'Bridge vibrations',
    [3, 6, 8, 11],
    'Estimate oscillation frequency from successive positive peaks in simulated displacement data, in millimetres.',
    'raw = [" 0","3","0","-3","0","3","0","-3","0"]\ndt = 0.1',
    [
      [
        'Define seconds(i) from the sample index and dt.',
        'Spacing is constant.',
        'def seconds(i):\n    return i * dt',
        'abs(seconds(3)-.3)<1e-8 and seconds(0)==0',
        'seconds(3)',
      ],
      [
        'Create integer list y from raw.',
        'Strip and convert every value.',
        'y = [int(x.strip()) for x in raw]',
        'y==[0,3,0,-3,0,3,0,-3,0]',
        'y',
      ],
      [
        'Use NumPy to find peak indices where y equals its maximum.',
        'np.flatnonzero finds matching positions.',
        'import numpy as np\na = np.array(y)\npeaks = np.flatnonzero(a == a.max())',
        '__import__("numpy").array_equal(peaks,[1,5])',
        'peaks',
      ],
      [
        'Calculate frequency in Hz from the time between peaks.',
        'Use the reciprocal of one period.',
        'frequency = 1 / seconds(peaks[1]-peaks[0])',
        'abs(frequency-2.5)<1e-6',
        'frequency',
      ],
    ],
  ),
  make(
    'Satellite telemetry',
    [5, 6, 7, 9],
    'Decode a fictional orbiter feed. One packet was retransmitted. Keep the latest voltage per channel.',
    'packets = ["B,4", "C,2", "B,3", "A,5"]',
    [
      [
        'Copy the last two packets into recent.',
        'Slice from the right.',
        'recent = packets[-2:]',
        'recent==["B,3","A,5"] and len(packets)==4',
        'recent',
      ],
      [
        'Split packets into a list of two-field rows.',
        'Keep both fields as strings.',
        'rows = [p.split(",") for p in packets]',
        'rows==[["B","4"],["C","2"],["B","3"],["A","5"]]',
        'rows',
      ],
      [
        'Build volts mapping each channel to its latest integer value.',
        'Later writes to the same key replace earlier values.',
        'volts = {}\nfor name,value in rows:\n    volts[name] = int(value)',
        'volts=={"A":5,"B":3,"C":2}',
        'volts',
      ],
      [
        'Find the mean of valid readings at or above 3 V as average.',
        'Mask a NumPy array made from the dictionary values.',
        'import numpy as np\na = np.array(list(volts.values()))\naverage = a[a >= 3].mean()',
        'abs(average-4)<1e-7',
        'average',
      ],
    ],
  ),
  make(
    'Battery degradation',
    [2, 4, 10, 13],
    'Study a simplified battery that loses a fixed fraction of remaining capacity each cycle. Compare with a test bench.',
    'rated = "100"\nloss = 0.05\nmeasured = 84',
    [
      [
        'Convert rated to an integer capacity.',
        'Use int.',
        'capacity = int(rated)',
        'type(capacity)==int and capacity==100',
        'capacity',
      ],
      [
        'Define predict(n) giving capacity after n cycles.',
        'Repeat multiplication by 1-loss, starting at capacity.',
        'def predict(n):\n    value = capacity\n    while n>0:\n        value *= 1-loss\n        n -= 1\n    return value',
        'predict(0)==100 and abs(predict(3)-85.7375)<1e-6',
        'predict(3)',
      ],
      [
        'Find absolute percentage error pct after 3 cycles relative to the model.',
        'Use predict(3) as the denominator.',
        'pct = abs(predict(3)-measured) / predict(3) * 100',
        'abs(pct-100*1.7375/85.7375)<1e-6',
        'pct',
      ],
      [
        'Compute the first cycle below 80 as crossing.',
        'Stop once the model falls strictly below 80.',
        'crossing = 0\nwhile predict(crossing)>=80:\n    crossing += 1',
        'crossing==5',
        'crossing',
      ],
    ],
  ),
];

// A visit or an abandoned blank cell isn't evidence of an unfinished project.
export function unfinishedStudio(data) {
  return studios.findIndex((project, i) => {
    const row = data['studio-' + (i + 1)];
    if (!row || row.medals === 15) return false;
    return Boolean(row.medals) || project.stages.some((_, j) => row['cell' + j]?.trim());
  });
}

export function notebookExport(data, selected = studios.map((_, i) => i)) {
  const cells = [];
  for (const i of selected) {
    const project = studios[i];
    const row = data['studio-' + (i + 1)] || {};
    const text = (source) => cells.push({ cell_type: 'markdown', metadata: {}, source });
    const code = (source) =>
      cells.push({ cell_type: 'code', execution_count: null, outputs: [], metadata: {}, source });
    text(
      '## ' + project.title + '\n' + project.mission + '\n\nSynthetic exercise. Inspect code before running.',
    );
    code(project.data);
    project.stages.forEach((cell, j) => {
      text('### Week ' + project.weeks[j] + '\n' + cell.goal);
      code(row['cell' + j] ?? cell.start);
    });
  }
  return {
    nbformat: 4,
    nbformat_minor: 4,
    metadata: { kernelspec: { name: 'python3', display_name: 'Python 3', language: 'python' } },
    cells,
  };
}
