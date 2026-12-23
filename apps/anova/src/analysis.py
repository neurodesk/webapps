import pandas as pd
from statsmodels.formula.api import ols
from statsmodels.stats.anova import anova_lm, AnovaRM


def analyze():
    mode = p["method"]
    names = [p["column"], p["group"]]
    if mode != "One-way":
        names.append(p["second"])
    _, values = complete(names, 4, 20000)
    # Use fixed internal column names, never user-supplied formula syntax.
    frame = pd.DataFrame(values, columns=["value", "factor", "second"][:len(names)])
    frame["value"] = numeric(frame["value"])
    counts = frame.groupby("factor").size()
    require(2 <= len(counts) <= 40, "Use a factor with 2–40 levels.")
    if mode == "Repeated measures":
        cells = pd.crosstab(frame.factor, frame.second)
        require(2 <= cells.shape[1] <= 100 and (cells.to_numpy() == 1).all(),
                "Use 2–100 subjects and exactly one observation per subject and condition.")
        fit = AnovaRM(frame, "value", "second", within=["factor"]).fit().anova_table.iloc[0]
        rows = [[p["group"], *[fit[k] for k in ["Num DF", "Den DF", "F Value", "Pr > F"]]]]
        note = "Within-subject test assumes sphericity. No correction has been applied."
    else:
        formula = "value ~ C(factor)"
        if mode == "Factorial":
            require(2 <= frame.second.nunique() <= 40 and len(counts) * frame.second.nunique() <= 100,
                    "Choose two factors with 2–40 levels each and at most 100 combinations.")
            require((pd.crosstab(frame.factor, frame.second).to_numpy() > 0).all(), "Every factor combination needs an observation.")
            formula += " * C(second)"
        model = ols(formula, data=frame).fit()
        require(model.df_resid > 0, "Include replication to estimate residual variance.")
        tests = anova_lm(model, typ=2)
        labels = [p["group"], p["second"], "Interaction"]
        rows = [[labels[i], row["df"], model.df_resid, row["F"], row["PR(>F)"]]
                for i, (_, row) in enumerate(tests.iloc[:-1].iterrows())]
        note = "Type II tests. Interpret main effects in light of any interaction." if mode == "Factorial" else "Type II test for group mean differences."
    means = frame.groupby("factor").value.mean()
    levels = list(means.index)
    try:
        parsed = [float(v) for v in levels]
        if all(np.isfinite(parsed)):
            levels = [v for _, v in sorted(zip(parsed, levels))]
    except ValueError:
        pass
    means = means.reindex(levels)
    return result(["term", "df", "residual_df", "F", "p_value"], rows,
                  {"Observations": len(values), "First F": rows[0][3], "First p": rows[0][4]}, note,
                  chart(means.to_numpy(), p["group"], "Mean " + p["column"], list(means.index), "bar"))
