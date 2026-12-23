from sklearn.cluster import DBSCAN


def analyze():
    pos, raw_values = complete(p["features"], 3, 4000)
    raw = numeric(raw_values)
    x = raw.copy()
    if p.get("standardize"):
        scale = x.std(axis=0, ddof=1)
        x = (x - x.mean(axis=0)) / np.where(scale > 0, scale, 1)
    require(np.ptp(x, axis=0).max() > 0, "Include at least one varying feature.")
    model = DBSCAN(eps=p["radius"], min_samples=p["minimum"], n_jobs=1).fit(x)
    labels = model.labels_
    core = set(model.core_sample_indices_)
    rows = [[row+1, label, "Noise" if label == -1 else "Core" if i in core else "Border"]
            for i, (row, label) in enumerate(zip(pos, labels))]
    cluster_ids = sorted(int(c) for c in set(labels) - {-1})
    if len(cluster_ids) <= 6:
        legend = [f"Cluster {c}" for c in cluster_ids]
        cluster_map = {c: i for i, c in enumerate(cluster_ids)}
    else:
        legend = [f"Cluster {c}" for c in cluster_ids[:5]] + ["Other clusters"]
        cluster_map = {c: (i if i < 5 else 5) for i, c in enumerate(cluster_ids)}
    has_noise = bool(np.any(labels == -1))
    noise_group = len(legend)
    if has_noise:
        legend.append("Noise")
    points = [
        [raw[i, 0], raw[i, 1], noise_group if label < 0 else cluster_map[int(label)], int(pos[i]) + 1]
        for i, label in enumerate(labels)
    ]
    note = (
        "Axes show raw feature values. Distances use standardized values across all selected features."
        if p.get("standardize")
        else "Axes show raw feature values. All selected features contribute to distances."
    )
    return result(["record", "cluster", "role"], rows,
                  {"Clusters": len(cluster_ids), "Noise": np.sum(labels == -1), "Core": len(core)},
                  note,
                  scatter(points, *p["features"][:2], labels=legend))
