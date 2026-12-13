from sklearn.metrics import roc_curve, roc_auc_score, average_precision_score


def analyze():
    _, values = complete([p["target"], p["score"]])
    y, label = binary([r[0] for r in values])
    score = numeric([r[1] for r in values])
    fpr, tpr, thresholds = roc_curve(y, score, drop_intermediate=False)
    tp = tpr*y.sum()
    fp = fpr*(len(y)-y.sum())
    precision = np.divide(tp, tp+fp, out=np.ones_like(tp), where=(tp+fp) > 0)
    rows = [[threshold if np.isfinite(threshold) else None, sensitivity, 1-false_rate, prec, round(a), round(b)]
            for threshold, sensitivity, false_rate, prec, a, b in zip(thresholds, tpr, fpr, precision, tp, fp)]
    roc = p["curve"] == "ROC"
    points = np.column_stack([fpr, tpr] if roc else [tpr, precision])
    return result(["threshold", "recall", "specificity", "precision", "true_positive", "false_positive"], rows,
                  {"Positive": label, "ROC AUC": roc_auc_score(y, score), "Average precision": average_precision_score(y, score)},
                  "Predict positive at or above the threshold. The initial blank threshold predicts no positives, with precision defined as one.",
                  dict(type="curve", points=sample(points), x="False positive rate" if roc else "Recall",
                       y="Sensitivity" if roc else "Precision"))
