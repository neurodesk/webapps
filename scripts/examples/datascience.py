"""Rebuild the small synthetic Data Science teaching tables outside the repository."""

import csv
from math import sin, pi
from pathlib import Path
from random import Random
import sys


def write(name, headings, rows):
    with (output / (name + ".csv")).open("w", newline="", encoding="utf8") as stream:
        writer = csv.writer(stream, lineterminator="\n")
        writer.writerow(headings.split())
        writer.writerows(rows)


output = Path(sys.argv[1])
output.mkdir(exist_ok=True, parents=True)
random = Random(1729)
observations, events, gaps, labels = [], [], [], []
for i in range(96):
    arm = i % 2
    identifier = f"S{i+1:03}"
    group = "B" if arm else "A"
    x = round(random.gauss(arm, 1), 4)
    y = round(0.65 * x + random.gauss(arm / 2, 0.65), 4)
    z = round(random.gauss(0, 1), 4)
    outcome = int(x + z / 3 + random.gauss(-0.5, 1) > 0)
    observations.append([identifier, group, x, y, z, outcome])
    gaps.append([identifier, group, x if i % 8 else "", y if i % 12 else "", z])
    events.append([identifier, round(random.expovariate(0.02 + arm * 0.01), 4),
                   int(random.random() < 0.75), group, x])
    labels.append([identifier, "North" if i % 4 < 2 else "South"])

write("measurements", "id group x y z outcome", observations)
write("sites", "id site", labels)
write("missing", "id group x y z", gaps)
write("followup", "id time event group x", events)
write("batch-a", "id group x y z outcome", observations[:48])
write("batch-b", "id group x y z outcome", observations[48:])
write("studies", "study effect se", [
    [f"Study {i+1}", round(random.gauss(0.5, 0.35), 3), round(random.uniform(0.08, 0.3), 3)]
    for i in range(10)
])
write("monthly", "value month", [
    [round(10 + i / 15 + 3 * sin(2 * pi * i / 12) + random.gauss(0, 0.3), 5), i + 1]
    for i in range(96)
])
write("wave", "amplitude sample", [
    [round(sin(2 * pi * i / 16) + 0.3 * sin(2 * pi * i / 4), 8), i]
    for i in range(256)
])
write("edges", "source destination", [
    ("A", "B"), ("C", "A"), ("B", "C"), ("A", "D"), ("E", "D"), ("F", "G"),
])
