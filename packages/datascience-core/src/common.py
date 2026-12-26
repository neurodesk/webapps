"""Shared numerical worker boundary. All method sources define analyze()."""

import json
import warnings
import numpy as np

data = json.loads(payload)
p = data["parameters"]
headers = data["headers"]
records = data["rows"]
absent = {"", "na", "n/a", "nan", "null", "?"}
warnings.simplefilter("always")
messages = []


def record_warning(message, category, *args, **kwargs):
    if issubclass(category, (RuntimeWarning, UserWarning)) and str(message) not in messages:
        messages.append(str(message))


warnings.showwarning = record_warning


def require(ok, message):
    if not ok:
        raise ValueError(message)


def complete(names, minimum=2, maximum=100000):
    require(len(names) == len(set(names)), "Choose distinct columns.")
    indices = [headers.index(name) for name in names]
    positions, values = [], []
    missing_counts = [0] * len(indices)
    for i, row in enumerate(records):
        chosen = [row[j] for j in indices]
        row_missing = [cell.strip().lower() in absent for cell in chosen]
        if any(row_missing):
            for k, is_absent in enumerate(row_missing):
                if is_absent:
                    missing_counts[k] += 1
        else:
            positions.append(i)
            values.append(chosen)
    if len(values) < minimum and len(records) >= minimum and max(missing_counts, default=0) > 0:
        worst_idx = max(range(len(names)), key=lambda k: missing_counts[k])
        raise ValueError(
            f"Only {len(values):,} of {len(records):,} rows are complete across the selected columns "
            f"(need at least {minimum:,}). Most missing: {names[worst_idx]} ({missing_counts[worst_idx]:,} missing)."
        )
    require(minimum <= len(values) <= maximum,
            f"Choose between {minimum:,} and {maximum:,} complete observations.")
    return np.array(positions), values


def numeric(values):
    try:
        result = np.asarray(values, dtype=float)
    except (TypeError, ValueError) as error:
        raise ValueError("Choose finite numeric measurements.") from error
    require(np.isfinite(result).all(), "Choose finite numeric measurements.")
    return result


def matrix(names, minimum=3, maximum=100000):
    pos, values = complete(names, minimum, maximum)
    x = numeric(values)
    if p.get("standardize"):
        scale = x.std(axis=0, ddof=1)
        x = (x - x.mean(axis=0)) / np.where(scale > 0, scale, 1)
    require(np.ptp(x, axis=0).max() > 0, "Include at least one varying feature.")
    return pos, x


def binary(labels):
    classes = sorted(set(labels))
    require(len(classes) == 2, "Choose a response with exactly two distinct classes.")
    positive = p.get("positive")
    if not positive:
        labels_by_name = {value.strip().lower(): value for value in classes}
        for negative, event in [("0", "1"), ("no", "yes"), ("false", "true"),
                                ("control", "case"), ("negative", "positive")]:
            if set(labels_by_name) == {negative, event}:
                positive = labels_by_name[event]
                break
        require(positive, "Enter the positive class explicitly. Choose from " + " or ".join(classes)[:200] + ".")
    require(positive in classes, "Positive class does not occur in the selected column.")
    return np.array(labels) == positive, positive


def two_groups():
    _, values = complete([p["group"], p.get("column", p.get("x"))], 4)
    groups = sorted({row[0] for row in values})
    require(len(groups) == 2, "Choose a column with exactly two groups.")
    samples = [numeric([r[1] for r in values if r[0] == group]) for group in groups]
    require(min(map(len, samples)) >= 2, "Include at least two observations in each group.")
    return groups, samples


def series():
    pos, values = complete([p["column"]], 4)
    require(len(pos) == len(records), "A time series cannot contain gaps. Fill missing values first.")
    return numeric(values).ravel()


def result(names, rows, stats, note, plot=None, **details):
    return dict(headers=names, rows=rows, stats=stats, note=note, plot=plot, details=details)


def subtable(names, rows):
    return dict(headers=names, rows=rows)


def sample(items, limit=2000):
    if len(items) <= limit:
        return items
    return [items[i] for i in np.linspace(0, len(items)-1, limit, dtype=int)]


def scatter(points, x, y, **kwargs):
    return dict(type="scatter", points=sample(points), x=x, y=y, **kwargs)


def chart(values, x, y, labels=None, kind="line"):
    if labels is None:
        labels = np.arange(1, len(values)+1)
    return dict(type=kind, values=sample(values), labels=sample(labels), x=x, y=y)


def scalar(value):
    if isinstance(value, np.ndarray):
        return value.tolist()
    if isinstance(value, np.generic):
        return value.item()
    raise TypeError(f"Unexpected value of type {type(value).__name__}")


def encode(output):
    if messages:
        output["details"]["warnings"] = messages[:5]
        output["note"] += " Check warnings in Summary. " + messages[0][:160]
    try:
        return json.dumps(output, default=scalar, allow_nan=False)
    except ValueError as error:
        raise ValueError("Undefined result. Check variation, group sizes and numeric ranges.") from error
