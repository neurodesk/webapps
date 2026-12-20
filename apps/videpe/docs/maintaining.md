# Maintaining VIDEPE

This guide is for whoever maintains VIDEPE. It explains how changes get in, how to release a version, what to do when something goes wrong, and what is still open. To install and run VIDEPE locally, see [Development](../README.md#development) in the main README.

## Who manages what

| What                                                                            | Who                                                                       |
| ------------------------------------------------------------------------------- | ------------------------------------------------------------------------- |
| Main contact for issues                                                         | Nicolas Roehri                                                            |
| Contact with the Shanoir team                                                   | Nicolas Roehri                                                            |
| GitHub organisation [VIDEPE](https://github.com/VIDEPE) (members, branch rules) | Managed by Nicolas Roehri; Jeroen Buil and Isotta Rigoni also have access |
| [Zenodo record](https://doi.org/10.5281/zenodo.23312820)                        | Jeroen Buil (Owner) Nicolas Roehri (Manager rights)                       |

This file is public, so don't put passwords, tokens or private contact details in it.

## Branching strategy

`main` holds what's released, and everything on it goes live ([what does that mean?](#what-going-live-means)). `develop` holds the work for the next release. Both only change through pull requests.

```
feat/…, fix/…, docs/…  ──squash──▶  develop  ──merge commit──▶  main  ──▶  live
                                              hotfix/…  ──merge commit──▶  main
```

| Branch                                      | Branch off | Merge into                 | For                                              |
| ------------------------------------------- | ---------- | -------------------------- | ------------------------------------------------ |
| `feat/…`                                    | `develop`  | `develop`                  | A new feature                                    |
| `fix/…`                                     | `develop`  | `develop`                  | A bug fix that can wait for the next release     |
| `docs/…`, `refactor/…`, `test/…`, `chore/…` | `develop`  | `develop`                  | Changes that don't add a feature or fix a bug    |
| `chore/release-vX.Y.Z`                      | `develop`  | `develop`                  | Preparing a release: the version number and docs |
| `hotfix/…`                                  | `main`     | `main`, then `develop` too | An urgent fix for a bug in the released version  |

- **Start from the latest `develop`:** `git fetch origin`, then `git switch -c feat/my-feature --no-track origin/develop`. ([Why `--no-track`?](#why---no-track))
- **Test first.** For a feature or bug fix, write a failing test first, then the code.
- **Bring a hotfix into `develop` too,** or the next release loses it.

## Pull requests

The tests run on every pull request and must pass before you can merge. Pull requests into `develop` are squashed, those into `main` are merged with a merge commit ([why?](#what-squashing-is-and-why-we-do-it)). Delete your branch after merging, and start a new one for the next change.

### Title and description

The title starts with the type in lowercase, then a capital: `feat:`, `fix:`, `docs:`, `refactor:`, `test:`, `style:`, `perf:` or `chore:`. Only a release has a different title: `vX.Y.Z - Short description`, see [Releasing a version](#releasing-a-version).

The description has three parts:

- **Summary:** what it does and why, in a few sentences.
- **Changes:** the concrete changes, without listing every file or function.
- **Test plan:** steps a reviewer can try in the app, with what should happen.

### Template: feature or bug fix

GitHub fills in an empty version of this description when you open a pull request, from [`.github/pull_request_template.md`](../.github/pull_request_template.md). This is a filled-in example.

Title:

```
feat: Add scene files to save and reopen a view
```

Description:

```markdown
## Summary

Users can save how their files are shown and open the same view again later. Until now, they had to set up the view again every time.

## Changes

- Add a Save Scene button that saves the open files and their settings as a `.videpe.json` file
- List the scenes of a dropped dataset, so the user can pick one to open
- Explain scenes in `docs/scenes.md`

## Test plan

- [ ] Full test suite passes: X/X
- [ ] Drop a dataset, change the time window and click Save Scene: a `.videpe.json` file is downloaded
- [ ] Put that file in the dataset and drop it again: the scene is listed, and opening it restores the time window
```

## Releasing a version

Every merge into `main` is a release: within about a minute, it becomes the live version that users open at <https://videpe.github.io/videpe/> ([how?](#what-going-live-means)). That's why each one needs its own version number, which matters to:

- **Users of the website** always get the newest version, and can see which one at the bottom of the page.
- **Shanoir and host apps** use the Docker image of a version, e.g. `ghcr.io/videpe/videpe:1.0.0`. They can stay on a version they have tested, and update when they're ready.
- **Researchers** cite the version they used, and can find exactly that version on Zenodo.
- **You** can see which version a reported problem is in.

**Never merge into `main` without a new version number.** The Docker image of the existing version would be replaced by different code, also for Shanoir and host apps that chose that version on purpose.

### Steps

<pre>
<ins>EVERY step is mandatory, for every release, in this order.</ins>

They depend on each other, and nothing warns you when you skip one. For example:
- Without a new version number, you overwrite the Docker image that Shanoir and
  host apps use.
- Without the GitHub release, the version never appears on Zenodo, so nobody can
  cite it properly.
</pre>

1. **Prepare the release** on a branch `chore/release-vX.Y.Z` off `develop`:
   - Set the version in `package.json`, then run `npm install` to update `package-lock.json`.
   - Set the same version in the badge at the top of `README.md` and in `src/components/Footer.jsx`.
   - Check that the README and the About page (`src/pages/AboutPage.jsx`) describe the new features.
   - Update the version and year under [How to cite VIDEPE](../README.md#how-to-cite-videpe).
2. **Merge it into `develop`** with a normal pull request.
3. **Open a pull request from `develop` to `main`**, with the [template below](#template-pull-request-into-main). Try the main features in the app first.
4. **Merge it.** GitHub then updates the [website](#what-going-live-means) and publishes the [Docker image](#what-the-docker-image-is-for) automatically. If the website still shows the old version after a few minutes, see [When something goes wrong](#when-something-goes-wrong).
5. **[Create the GitHub release](#creating-the-github-release).** This also creates the Zenodo release automatically.
6. **Tell the Shanoir team** ([contact page](https://project.inria.fr/shanoir/contact-us/)) about the new version and what changed. Shanoir doesn't update VIDEPE by itself, so they decide when to switch.

**For a hotfix,** the same steps are mandatory, with one difference: make the version changes of step 1 on the `hotfix/…` branch itself, skip step 2, and open the pull request of step 3 from that branch to `main`. Afterwards, bring the hotfix into `develop` too.

### Template: pull request into `main`

For step 3. Replace the description GitHub fills in with this one. The list in the Summary can be reused for the GitHub release.

Title:

```
vX.Y.Z - Scene files and BIDS file selection
```

Description:

```markdown
## Summary

Release vX.Y.Z

- **Scenes:** save how your files are shown and open the same view again later
- **BIDS datasets:** choose which files to load from a dropped dataset
- **Bug fix:** what went wrong before, and what happens now
- Updated dependencies.

## Changes

- Add scene files (#123)
- Add a file selection window for BIDS datasets (#124)
- Bump the version to X.Y.Z and update the docs (#125)

## Test plan

- [ ] Full test suite passes: X/X
- [ ] The footer shows version X.Y.Z
- [ ] Open the EEG Demo: the EEG, topography and MRI load
- [ ] Open the iEEG Demo: the EEG and the electrodes in the 3D view load
- [ ] Try each new feature from the summary: it works as described
```

### Creating the GitHub release

The merge into `main` has already updated the website and published the Docker image. The GitHub release completes it: it marks the exact code of this version with a tag, tells users what's new, and **automatically creates a Zenodo release with its own DOI** ([how?](#how-zenodo-works-with-github-releases)). Without it, the version can't be found on Zenodo.

1. Go to [**Releases → Draft a new release**](https://github.com/VIDEPE/videpe/releases/new).
2. Under the tag, type `vX.Y.Z` and choose to create it as a new tag. Set the target to `main`.
3. Use the title of the pull request: `vX.Y.Z - Short description`.
4. Paste the text below as the description. Keep the introduction, and fill in what's new and the two versions in the link. Zenodo shows this text too, so write it for people who don't know VIDEPE yet.
5. Leave **pre-release** off, and click **Publish release**.
6. Check the [Zenodo page](https://doi.org/10.5281/zenodo.23312820) after a few minutes: it should show the new version. You don't have to do anything on Zenodo yourself.

```markdown
VIDEPE (**V**isualization & **I**ntegration of **D**ata for **E**pilepsy **P**resurgical **E**valuation) is an open-source web application for reviewing EEG and neuroimaging data (MRI, PET, SPECT) side by side, developed at the Epilepsy and Brain Networks Lab, University of Geneva. It runs entirely in the browser: no installation, and no data is uploaded. Try it at https://videpe.github.io/videpe/

This work was funded by:

- the CIBM Center for Biomedical Imaging
- a grant from the Private Foundation of the Geneva University Hospitals (HUG)
- the Pépite Award from the Innovation Center of the Geneva University Hospitals (HUG)
- the Swiss National Science Foundation (Ambizione grant 209120), supporting Dr. Nicolas Roehri

## What's new in vX.Y.Z

- **Feature:** what it does for the user

**Full changelog**: https://github.com/VIDEPE/videpe/compare/vPREVIOUS...vX.Y.Z
```

## When something goes wrong

- **The website isn't updated.** Open [Actions](https://github.com/VIDEPE/videpe/actions) on GitHub and look at the latest "Deploy to GitHub Pages" run. If `build` succeeds but `deploy` stays on `deployment_queued` until it times out, the problem is usually at GitHub. Use **Re-run failed jobs**, and check [githubstatus.com](https://www.githubstatus.com/) if it keeps failing.
- **A release is broken.** Fix it on a `hotfix/…` branch off `main` and release it as a new patch version. Don't reuse a version number: the Docker image and the Zenodo record of that version already exist.
- **Every test file fails with `Cannot read properties of undefined (reading 'config')`** in Git Bash on Windows. The folder was opened with a lowercase drive letter. Run `cd "C:/…"` with a capital `C` and try again.

## Things to know before you update something

- **Node.js** is version 24 in all three workflows that build or test VIDEPE. Change it in all of them and on your own computer together.
- **`incremental-convex-hull` is patched** (`patches/`, applied by `npm install`). The original creates code at runtime, which a strict Content Security Policy blocks, such as the one recommended for Shanoir. Keep the patch when you update this package, and avoid other packages that use `eval` or `new Function`.
- **NiiVue is patched too.** The original copies the colors of connectome nodes in a way that changes them in Firefox: white and light blue nodes turn strong blue. This affects the 3D electrodes, the electrodes in the topography and the ESI spheres. A patch only fits one version, so when you update NiiVue, check whether it still has the copy (`Float32Array.from(posNormClr)` in `nvconnectome.ts`) and make a new patch if it does. `niivueConnectomeColors.test.js` fails if the copy is back.
- **NiiVue** is on 0.69. Version 1 was still a release candidate in December 2026, and changes much more than names: connectomes, building meshes and removing layers work differently. The branch `chore/niivue-v1-migration` only updates the dependency so far. Wait for the stable version, and start with WebGL2 before trying WebGPU.

## Open points

### Known issues to fix

[known-issues.md](known-issues.md) tells users what goes wrong and how to avoid it. This is where to fix each one. Once it's fixed, remove it from both pages, and from the guides that mention it.

- **[Some recordings with a dash in their channel names can't be opened](known-issues.md#some-recordings-with-a-dash-in-their-channel-names-cant-be-opened).** `normalizeChannelName` in `src/utils/eegTopographyUtils.js` could remove only endings that can't be an electrode, such as `-Ref`, `-Avg` and `-LE`. The downside is that names like `Fp1-A1` and `Fp1-Cz` then no longer match the caps and 10-20 montages. Adding `A1` and `A2` to the list doesn't solve that, because they can also be depth electrode contacts. Best done once someone has such a recording to test with.
- **[Filtered traces fade in and out](known-issues.md#filtered-traces-fade-in-and-out-at-the-start-and-end-of-a-recording).** Adding mirrored signal at the edges, and tapering only that part, would solve it. See `applyMontageRowFilter` in `src/utils/eegFilters.js`.
- **[ESI sources on the cortical surface are drawn in the wrong place](known-issues.md#esi-sources-on-the-cortical-surface-are-drawn-in-the-wrong-place).** At least check for a regular grid in `findSourceGridBasis` (`src/utils/electricalSourceImagingUtils.js`). Showing these sources as a surface needs another way to draw them.
- **[Scenes don't work when VIDEPE is opened from Shanoir or another app](known-issues.md#scenes-dont-work-when-videpe-is-opened-from-shanoir-or-another-app).** For Shanoir: recognize `.videpe.json` files in `src/shanoir/shanoirFiles.js` and `bidsDatasets.js`, and use the scene in `fetchShanoirExamination.js` to choose the recording and its files. The main work is matching the paths in the scene to Shanoir's datasets, which only have file names. As a first step, list a scene in the extra data as skipped. For host apps: the session (`src/hostApp/`) would also need each file's path, which is a change to the contract in [host-app-integration.md](host-app-integration.md).

### Limits and ideas

None of these are promised.

- **SEEG uses one average for all electrodes** as the reference for the 3D electrodes. An average per electrode shaft would make more sense.
- **The electrodes and ESI cards don't show the active filters**, while the topography does.
- **EGI 128 and ANT Waveguard caps have no montages yet**, because nobody has verified which electrodes match the 10-20 names. See [channel-mapping.md](channel-mapping.md).
- **The word "layer" means two things in the code**: a whole card in the imaging panel, and only its data (`entry.layer`, `electrodeLayer`, `esiLayer`). Renaming the second to "data" would make it clearer.

Some guides have their own list of smaller limits: [EEG viewer](eeg-viewer.md#known-limits) and [channel mapping](channel-mapping.md#known-limits).

## Where to find more

The [list of guides](README.md) covers each part of the app. Most guides for developers also explain why something works the way it does, so read the one for a part before you change it.

## Background

### What "going live" means

VIDEPE's website, <https://videpe.github.io/videpe/>, is hosted on GitHub Pages, GitHub's free hosting for websites. Every time something is merged into `main`, GitHub builds the app from the code and replaces the website with the new version. The workflow [`deploy.yml`](../.github/workflows/deploy.yml) does this automatically, usually within about a minute. Nobody has to upload anything.

From then on, everyone who opens or reloads VIDEPE gets the new version. There is no test version of the website in between, so try your changes before you merge into `main`. Merging into `develop` doesn't change the website.

The same merge also publishes a new Docker image, see [What the Docker image is for](#what-the-docker-image-is-for).

### What squashing is, and why we do it

**Squashing** combines all commits of a branch into one new commit. While working, you often make many small commits, such as "fix typo" or "try again". They help you, but not someone who reads the history later. That's why pull requests into `develop` are squashed:

- `develop` has one commit per feature or fix, named after the pull request, so it's easy to see what changed.
- A change that causes problems can be undone by reverting one commit.
- You can commit as often and as messily as you like on your own branch. The separate commits stay visible in the pull request.

**Why delete the branch after merging?** Git doesn't recognise the squashed commit as your old commits, so continuing on the old branch often gives merge conflicts.

**Pull requests into `main` are not squashed,** but merged with a merge commit. A release would otherwise become one big commit, and `main` and `develop` would no longer share the same commits, which gives merge conflicts at the next release.

### Why `--no-track`

A branch made from `origin/develop` is linked to `develop` by default. A plain `git push` can then put your commits directly on `develop`, without a pull request. With `--no-track`, the branch isn't linked to anything yet. The first time you push, use `git push -u origin feat/my-feature`.

### How Zenodo works with GitHub releases

Zenodo archives every GitHub release and gives it its own DOI. There is also one DOI for all versions together, [10.5281/zenodo.23312820](https://doi.org/10.5281/zenodo.23312820), which always opens the latest one. That's the DOI in the README and in `CITATION.cff`, so it doesn't need to change for a release.

- **Description:** the text of the GitHub release.
- **Authors, keywords and licence:** from [`CITATION.cff`](../CITATION.cff). Don't add an `abstract` there, because Zenodo would show it instead of the release text.

### What the Docker image is for

The image `ghcr.io/videpe/videpe` contains the built app, for servers that host VIDEPE themselves, such as Shanoir. The workflow [`docker.yml`](../.github/workflows/docker.yml) builds and publishes it automatically on every merge into `main`, tagged with the version from `package.json` and `latest`.

Shanoir uses a fixed version, which the Shanoir team raises after testing. See [shanoir-integration.md](shanoir-integration.md).
