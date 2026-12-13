from sklearn.svm import SVC, SVR


def analyze():
    def factory(classes):
        model = SVC if classes else SVR
        return model(C=p["cost"], kernel="rbf" if p["kernel"] == "Radial" else "linear", cache_size=64)
    return evaluate(factory, maximum=5000, scale=True)
