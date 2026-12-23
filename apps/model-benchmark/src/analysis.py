from sklearn.dummy import DummyClassifier, DummyRegressor
from sklearn.ensemble import RandomForestClassifier, RandomForestRegressor
from sklearn.model_selection import KFold, StratifiedKFold, cross_val_score
from sklearn.neighbors import KNeighborsClassifier, KNeighborsRegressor
from sklearn.tree import DecisionTreeClassifier, DecisionTreeRegressor


def analyze():
    _, x, y, classes = training_data(10000)
    folds, seed = p["folds"], p["seed"]
    require(len(y) >= folds, "Use fewer folds than observations.")
    if classes:
        require(np.unique(y, return_counts=True)[1].min() >= folds, "Each class needs at least one row per fold.")
    splitter = StratifiedKFold if classes else KFold
    splits = list(splitter(n_splits=folds, shuffle=True, random_state=seed).split(x, y))
    model_list = [
        ("Baseline", DummyClassifier(strategy="most_frequent") if classes else DummyRegressor()),
        ("Tree", (DecisionTreeClassifier if classes else DecisionTreeRegressor)(max_depth=4, random_state=seed)),
        ("Forest", (RandomForestClassifier if classes else RandomForestRegressor)(n_estimators=30, n_jobs=1, random_state=seed)),
        ("Neighbours", make_pipeline(StandardScaler(), (KNeighborsClassifier if classes else KNeighborsRegressor)(n_neighbors=3))),
    ]
    rows = []
    for name, model in model_list:
        metric = "accuracy" if classes else "neg_root_mean_squared_error"
        scores = cross_val_score(model, x, y, cv=splits, scoring=metric, n_jobs=1, error_score="raise")
        if not classes:
            scores = -scores
        rows.append([name, scores.mean(), scores.std(ddof=1), *scores])
    rows.sort(key=lambda row: row[1], reverse=classes)
    metric = "Accuracy" if classes else "RMSE"
    plot = {
        **chart([r[1] for r in rows], "Model", metric, [r[0] for r in rows], "bar"),
        "errors": [[r[1] - r[2], r[1] + r[2]] for r in rows],
    }
    return result(["model", "mean_score", "sd", *[f"fold_{i+1}" for i in range(folds)]], rows,
                  {"Folds": folds, "Metric": metric, "Best mean": rows[0][0]},
                  "Best mean on these folds only. Confirm the selected model on independent data.",
                  plot)
