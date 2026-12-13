from sklearn.ensemble import RandomForestClassifier, RandomForestRegressor


def analyze():
    def factory(classes):
        forest = RandomForestClassifier if classes else RandomForestRegressor
        return forest(n_estimators=p["trees"], random_state=p["seed"], n_jobs=1)
    return evaluate(factory)
