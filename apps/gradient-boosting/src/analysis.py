from sklearn.ensemble import GradientBoostingClassifier, GradientBoostingRegressor


def analyze():
    def factory(classes):
        model = GradientBoostingClassifier if classes else GradientBoostingRegressor
        return model(n_estimators=p["trees"], learning_rate=p["rate"], max_depth=p["depth"], random_state=p["seed"])
    return evaluate(factory, maximum=10000)
