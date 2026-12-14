from scipy.cluster.hierarchy import linkage, cut_tree, leaves_list


def analyze():
    pos, matrix_values = complete([p["group"], *p["features"]], p["clusters"], 1000)
    names = [r[0] for r in matrix_values]
    groups = sorted(set(names))
    require(len(groups) <= 20, "Choose an annotation column with at most 20 categories.")
    x = numeric([r[1:] for r in matrix_values])
    if p["standardize"]:
        sd = x.std(axis=0, ddof=1)
        x = (x-x.mean(axis=0))/np.where(sd > 0, sd, 1)
    hierarchy = linkage(x, method="ward")
    order = leaves_list(hierarchy)
    cluster = cut_tree(hierarchy, n_clusters=p["clusters"]).ravel()+1
    rows = [[pos[i]+1, cluster[i], names[i], *x[i]] for i in order]
    plot = dict(type="heatmap", matrix=x[order], features=p["features"], categories=groups,
                groups=[groups.index(names[i]) for i in order], clusters=cluster[order])
    return result(["record", "cluster", "annotation", *p["features"]], rows,
                  {"Observations": len(pos), "Features": x.shape[1], "Clusters": len(set(cluster))},
                  "Rows follow Ward linkage. The first strip denotes group and the next denotes cluster. Blue is negative and orange positive.", plot)
