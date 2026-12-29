from sklearn.neighbors import KNeighborsClassifier, KNeighborsRegressor


def analyze():
    k = p["neighbours"]

    def factory(classes):
        base = KNeighborsClassifier if classes else KNeighborsRegressor

        class CheckedNeighbors(base):
            def fit(self, x, y):
                require(k <= len(x), f"Use at most {len(x)} neighbours: this split has {len(x)} training rows.")
                return super().fit(x, y)

        return CheckedNeighbors(n_neighbors=k, n_jobs=1)

    return evaluate(factory, maximum=10000, scale=True)
