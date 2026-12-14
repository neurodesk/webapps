from sklearn.manifold import TSNE


def analyze():
    pos, x = matrix(p["features"], 4, 3000)
    require(p["perplexity"] < len(x), "Choose perplexity below the number of complete observations.")
    model = TSNE(init="pca", random_state=p["seed"], perplexity=p["perplexity"], n_jobs=1)
    coords = model.fit_transform(x)
    return result(["record", "tsne_1", "tsne_2"], np.column_stack([pos+1, coords]),
                  {"Embedded": len(x), "KL divergence": model.kl_divergence_, "Seed": p["seed"]},
                  "Distances and apparent cluster sizes depend on perplexity. Row numbers start at one.",
                  scatter(coords, "t-SNE 1", "t-SNE 2"))
