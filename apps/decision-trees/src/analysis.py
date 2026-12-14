from sklearn.tree import DecisionTreeClassifier, DecisionTreeRegressor


def analyze():
    def factory(classes):
        tree = DecisionTreeClassifier if classes else DecisionTreeRegressor
        return tree(max_depth=p["depth"], random_state=p["seed"])
    return evaluate(factory, draw_tree=True)
