"""Common held-out evaluation. Preprocessing is fitted on training data only."""

from sklearn.model_selection import train_test_split
from sklearn.metrics import accuracy_score, mean_absolute_error, mean_squared_error
from sklearn.pipeline import make_pipeline
from sklearn.preprocessing import StandardScaler


def training_data(maximum):
    pos, values = complete([p["target"], *p["features"]], 8, maximum)
    x = numeric([row[1:] for row in values])
    classes = p["task"] == "Classification"
    labels = [row[0] for row in values]
    y = np.asarray(labels) if classes else numeric(labels)
    if classes:
        counts = np.unique(y, return_counts=True)[1]
        require(2 <= len(counts) <= 50 and counts.min() >= 2, "Use 2–50 classes with at least two rows each.")
    else:
        require(np.ptp(y) > 0, "Choose a varying numeric target.")
    return pos, x, y, classes


def evaluate(factory, maximum=20000, scale=False, draw_tree=False):
    pos, x, y, classes = training_data(maximum)
    train, test = train_test_split(np.arange(len(y)), test_size=p["testFraction"],
                                   stratify=y if classes else None, random_state=p["seed"])
    if classes:
        require(len(np.unique(y[train])) == len(np.unique(y)) == len(np.unique(y[test])),
                "Every class must occur in training and test data. Adjust the split or add rows.")
    test.sort()
    estimator = factory(classes)
    model = make_pipeline(StandardScaler(), estimator) if scale else estimator
    model.fit(x[train], y[train])
    predictions = model.predict(x[test])
    rows = [[pos[i]+1, y[i], pred] for i, pred in zip(test, predictions)]
    stats = {"Training": len(train), "Test": len(test)}
    details = {"trainingRecords": (pos[train]+1).tolist()}
    if classes:
        stats["Accuracy"] = accuracy_score(y[test], predictions)
        labels, counts = np.unique(y[test], return_counts=True)
        correct = [(predictions[y[test] == value] == value).mean() for value in labels]
        plot = chart(correct, "Observed class", "Recall", labels, "bar")
        details["table"] = subtable(["Class", "Test rows", "Recall"], list(zip(labels, counts, correct)))
    else:
        stats["RMSE"] = np.sqrt(mean_squared_error(y[test], predictions))
        stats["MAE"] = mean_absolute_error(y[test], predictions)
        plot = scatter(np.column_stack([y[test], predictions]), "Observed", "Predicted")
    note = "One random holdout. Related rows should be split by group before modelling. Exclude leakage and identifier columns."
    if hasattr(estimator, "feature_importances_"):
        importance = estimator.feature_importances_
        details["table"] = subtable(["Feature", "Impurity importance"], list(zip(p["features"], importance)))
        plot = chart(importance, "Feature", "Impurity importance", p["features"], "bar")
        note += " Impurity importance can favour continuous variables."
    if draw_tree:
        tree = estimator.tree_
        nodes = []
        for i, feature in enumerate(tree.feature):
            if feature >= 0:
                label = f"{p['features'][feature]} ≤ {tree.threshold[i]:.4g}"
            else:
                label = str(estimator.classes_[tree.value[i, 0].argmax()]) if classes else f"{tree.value[i, 0, 0]:.4g}"
            nodes.append([label, tree.children_left[i], tree.children_right[i], tree.n_node_samples[i]])
        plot = dict(type="tree", nodes=nodes)
        details["table"] = subtable(["Node", "Split or prediction", "Yes", "No", "Training rows"],
                                    [[i, name, left if left >= 0 else None, right if right >= 0 else None, n]
                                     for i, (name, left, right, n) in enumerate(nodes)])
        note += " The diagram shows up to four levels. Full splits are in the node table."
    return result(["record", "observed", "prediction"], rows, stats, note, plot, **details)
