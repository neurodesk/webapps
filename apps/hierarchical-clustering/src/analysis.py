from scipy.cluster.hierarchy import linkage, cut_tree, leaves_list


def analyze():
    pos, x = matrix(p["features"], p["clusters"], 1000)
    method = p["linkage"].lower()
    hierarchy = linkage(x, method=method)
    clusters = cut_tree(hierarchy, n_clusters=p["clusters"]).ravel() + 1
    # Linkage rows are already in child-before-parent order. Draw the tree
    # iteratively so a single-linkage chain can span the entire input limit.
    leaves = leaves_list(hierarchy)
    nodes = {node: (5 + 10*i, 0) for i, node in enumerate(leaves)}
    segments = []
    for node, (left, right, height, _) in enumerate(hierarchy, start=len(leaves)):
        a, b = nodes[int(left)], nodes[int(right)]
        segments.append([a, (a[0], height), (b[0], height), b])
        nodes[node] = ((a[0]+b[0])/2, height)
    rows = [[pos[i]+1, clusters[i], j+1] for j, i in enumerate(leaves)]
    plot = dict(type="dendrogram", segments=segments, labels=[pos[i]+1 for i in leaves],
                groups=clusters[leaves], x="Record", y="Merge distance")
    return result(["record", "cluster", "leaf_order"], rows,
                  {"Observations": len(x), "Clusters": len(set(clusters)), "Linkage": method},
                  "Rows follow the dendrogram from left to right. Colours show the selected cut.", plot,
                  linkage=hierarchy)
