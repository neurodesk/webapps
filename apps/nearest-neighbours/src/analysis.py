from sklearn.neighbors import KNeighborsClassifier, KNeighborsRegressor


def analyze():
    def factory(classes):
        model = KNeighborsClassifier if classes else KNeighborsRegressor
        return model(n_neighbors=p["neighbours"], n_jobs=1)
    return evaluate(factory, maximum=10000, scale=True)
