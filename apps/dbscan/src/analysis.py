from sklearn.cluster import DBSCAN


def analyze():
    pos, x = matrix(p["features"], 3, 4000)
    model = DBSCAN(eps=p["radius"], min_samples=p["minimum"], n_jobs=1).fit(x)
    labels = model.labels_
    core = set(model.core_sample_indices_)
    rows = [[row+1, label, "Noise" if label == -1 else "Core" if i in core else "Border"]
            for i, (row, label) in enumerate(zip(pos, labels))]
    points = [[row[0], row[1], 7 if label < 0 else label % 6] for row, label in zip(x, labels)]
    return result(["record", "cluster", "role"], rows,
                  {"Clusters": len(set(labels)-{-1}), "Noise": np.sum(labels == -1), "Core": len(core)},
                  "Noise is grey. Colours repeat after six clusters. All selected features contribute to distances.",
                  scatter(points, *p["features"][:2]))
