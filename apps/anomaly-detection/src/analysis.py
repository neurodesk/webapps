from sklearn.ensemble import IsolationForest
from sklearn.covariance import EllipticEnvelope


def analyze():
    pos, x = matrix(p["features"], 8, 20000)
    if p["method"] == "Robust covariance":
        require(len(x) > x.shape[1]**2 and np.linalg.matrix_rank(x-x.mean(axis=0)) == x.shape[1],
                "Use independent features with more rows than the squared feature count.")
        detector = EllipticEnvelope(contamination=p["fraction"], random_state=p["seed"])
    else:
        detector = IsolationForest(contamination=p["fraction"], random_state=p["seed"], n_jobs=1)
    detector.fit(x)
    scores = -detector.decision_function(x)
    rows = [[pos[i]+1, scores[i], int(scores[i] > 0)] for i in np.argsort(-scores)]
    points = [[x[i, 0], x[i, 1], 1 if scores[i] > 0 else 0, int(pos[i]) + 1] for i in range(len(x))]
    return result(["record", "score", "anomaly"], rows,
                  {"Flagged": np.sum(scores > 0), "Observations": len(x)},
                  "Positive scores flag observations. Ties may reduce the count. All selected features contribute.",
                  scatter(points, *p["features"][:2], labels=["Normal", "Flagged"]))
