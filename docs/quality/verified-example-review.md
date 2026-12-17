# Public example review, 16 December 2026

The 213 application manifests contain 288 choices across 212 apps. The
[upload-only register](../../registry/upload-only.json) has one entry, Plasmid
Verify. This review removed 48 simulated choices from 47 apps, including
optional ones. Missing Data now demonstrates gaps in the observations of 344
Palmer penguins. Fourteen previously upload-only apps gained a measured example.
A scan of a physical quality-control object counts as measured data.

The numerical regression suite still has test-only fixtures. The catalogue
tests check their URLs and file digests against every public example and
the offline lock. They also reject generated cases and simulation labels.
Source review is still required for each new study.

## Measurements and provenance

Thirteen examples read the [publisher files](../../packages/components/src/worker/publisherExample.js)
directly. The dental sources in this group use [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/).
The web app requests the individual files or necessary archive ranges, checks lengths and
SHA-256 digests, and creates the inputs in memory. It skips persistent
caching and checks the resulting file digests against the manifest. The
desktop and disconnected pickers keep local file selection. No clinical
volumes or crops were redistributed. All coordinates below use zero-based
voxel indices and exclusive upper bounds. Guide points are editable estimates
for demonstrating the software. They have no clinical adjudication.

### Mandibular Canal Tracer, Third Molar Risk and Airway & Sinus Volumetry

[Zhou, Xu and Tarce, DentVoxel v4](https://doi.org/10.6084/m9.figshare.31239889.v4)
provides matching 0.3 mm volumes and anatomical masks. The extractor reverses
the two negative axes for RAS, preserves spacing and region position and
writes a fresh header without patient metadata.

| App | Case and source region (i, j, k) | Browser check |
| --- | --- | --- |
| Canal Tracer | 1, `[274:390,80:284,40:202]` | Average each 2 × 2 × 2 block. Trace from mask-derived endpoints and check the exported 69 samples. Changing side clears the guides. |
| Third Molar | 1, `[278:371,136:248,68:179]` | Use native voxels, guides on the adjacent molars and a sampled canal path. Changing tooth clears the guides. |
| Dental Airway | 37, `[248:354,106:258,210:344]` | Grow from the interior of the sinus label. The selected bounds isolate a pocket of 217,491 air voxels. This is a partial region. |

### CBCT–IOS Fuse

[Xiang Li, paired CBCT and oral scans v3](https://doi.org/10.6084/m9.figshare.26965903.v3)
provides both inputs from one record. The example takes the volume region
`[156:474,290:516,44:162]`, reverses the negative first axis, and removes
the free-text header from the lower arch STL. It retains all 196,614 triangles.
Four approximate matches between the measured surface and the thresholded
volume initialize the fit. The browser test checks both input hashes,
convergence and the exported surface discrepancy. Fit residuals alone
cannot establish registration accuracy.

### CBCT-to-Ceph, Ceph 3D and PA Ceph

[Thomas Kirchner, A micro-CT of a human skull](https://zenodo.org/records/6108435)
includes a corrected bone segmentation, detector exposures and scanner
geometry. This ex vivo specimen lacks a mandible.

- CBCT-to-Ceph and Ceph 3D aggregate each 10 × 10 × 10 block of 0.125 mm
  voxels to a count of bone voxels per thousand. An independent NumPy
  calculation agreed at every output voxel and retained all 179,318,081
  labelled voxels. The 115 × 170 × 140 volume has 1.25 mm spacing. It
  describes bone occupancy. It cannot provide calibrated attenuation.
- CBCT-to-Ceph uses an orthogonal ray sum with a zero background. Ceph 3D
  establishes a reference frame from six guides read from the sections.
  The points S, N, PoR, PoL, OrR and OrL are at (55,104,56), (55,155,69),
  (98,89,44), (14,80,43), (83,149,44) and (26,145,42) in the reduced grid.
  The report leaves mandibular measurements empty.
- PA Ceph reads the acquired `halle_skull_1251.tif` exposure. Its 0.2 mm
  detector pitch, 626.111785888672 mm source-to-object distance and
  1001.8 mm source-to-detector distance give 8.00017 px/mm at isocenter.
  Magnification varies with depth. Comparing the measured image with the
  segmentation under both beam directions and both horizontal orientations
  gave the closest match for a posterior source and anatomical right on
  viewer left (correlation 0.990, rotation 4.96°). The browser test checks
  that the X-ray renders, six upper facial guides load and the missing jaw
  contributes no width.

### Smile Design

[Adult human teeth](https://commons.wikimedia.org/wiki/File:Adult_human_teeth.jpg)
by Genusfotografen (Tomas Gunnarsson) / Wikimedia is available under
[CC BY-SA 4.0](https://creativecommons.org/licenses/by-sa/4.0/). The
[offline copy](https://huggingface.co/datasets/neurodeskorg/webapps/tree/706d18511cfcee5bc219b8da98e498f17a1e1057/education/wikimedia-adult-teeth)
preserves Wikimedia’s 500 × 333 preview byte for byte. The 13 guides use
visible lip corners and tooth outlines. The photograph has no ruler or
pupil reference. The test verifies the exported ratios and absence of
millimetre offsets and pupil-based cant.

### Ceph Superimpose and Root Resorption

- [Vishnani et al., figures 3 and 12](https://pmc.ncbi.nlm.nih.gov/articles/PMC11070212/)
  show lateral cephalograms before and after treatment. The 19 starting points
  on each figure are manual estimates. The overlay reports distances in pixels.
- [Deepanjan et al., figures 15 and 16](https://pmc.ncbi.nlm.nih.gov/articles/PMC12588763/)
  show the six- and twelve-month follow-ups. The right panel of each figure
  has three initial guides on tooth 21. The ratio depends on projection and
  guide placement. These figures establish neither a physical scale nor a
  reference amount of shortening.

The browser checks both source hashes and the absence of millimetre calibration
for each pair. Users can edit all starting points.

### Prep Checker

[He et al., Figshare v1](https://doi.org/10.6084/m9.figshare.34067511.v1)
provide a scan of a printed mandibular molar after robotic preparation.
The example uses the optically measured 15,058-triangle tooth surface
`36/G1-R-1-A-36.stl` in the region archive. The initial insertion axis
approximates the area-weighted surface normal. The test checks undercuts
and confirms that clearance stays unavailable without an opposing arch.

### Periapical CBCT and TMJ Joint Space

Both crops keep the source spacing of 0.3 mm, stored in increasing RAS order
with a fresh NIfTI header. Independent reads with pydicom and NiBabel matched
every output voxel.

- [Deep Agrawal, Zenodo](https://doi.org/10.5281/zenodo.16738223) provides
  the case 1 preoperative series. The browser reads only the ZIP range for
  the selected planes. It uses the original intensities with the series
  intercept and keeps `[24:134,48:148,65:175]`. The editable seed and
  thresholds produce 1,750 voxels. The test checks the exported binary STL
  length and triangle count. No second visit or healing estimate is supplied.
- [DentVoxel v4](https://doi.org/10.6084/m9.figshare.31239889.v4), case 3,
  supplies the posterior region `[0:440,220:390,220:344]`. The mandible mask
  guided the initial centers and angles. At the initial threshold the left
  medial ray has no bounded joint space. Its distance stays unavailable.
  The bite position is undocumented, so the example withholds z-scores and
  position classifications.

### NeSVoR

The [PVR example command and files](https://github.com/bkainz/fetalReconstruction/tree/9918e88717c2665f2f668cf584b5a992476e724c)
supply four independently acquired fetal MRI stacks in order 14, 10, 21 and
23. PVR lists the MIT project licence without separate data terms. The web
example links directly to the upstream files and excludes them from offline
bundles. The headers establish a slice spacing of 1.25 mm. PVR defaults to
twice that spacing, so the table labels 2.5 mm as an editable estimate.

The browser test opens all four stacks, checks the slice counts and edits
the estimates locally. Full reconstruction validation requires a hardware
GPU or the real compute backend and independently confirmed thicknesses.
Loading the stacks alone establishes no reconstruction accuracy.

## Earlier review, 15 December 2026

This review covers the 16 apps that offered only simulated inputs. One now has
an acquired example. Fifteen accept local files while a suitable public study
remains unavailable. The [upload-only register](../../registry/upload-only.json)
records the missing evidence for each. Apps that already paired a public case
with an optional simulation were outside this review.

### CBCT QA

Hatamikia and colleagues published [RadRepro CBCT v2](https://doi.org/10.5281/zenodo.16943510)
under [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/). A radiotherapy
scanner acquired the physical Catphan. The example demonstrates software
measurements and establishes no clinical thresholds or scanner calibration.

The input is the Elekta Linac B test-retest 9, Chest-M20 acquisition in
`CBCT_Study.zip`. Extraction verified the relevant members' sizes and CRCs
using ZIP byte ranges. The full archive checksum was not assessed. The
[mirror and attribution](https://huggingface.co/datasets/neurodeskorg/webapps/tree/26e8cfc412cc693f0c71199f701825b48e6635fb/dental/radrepro-v2)
preserve the original compressed scan, renamed to `radrepro-catphan.nii.gz`.
The public download matched the 14,195,094 original bytes with SHA-256
`c98fbc316b580e077afff641dbe872a347d08256e80ca77779c3b54889dee572`.

The seven LinacB material masks matched the image affine and 410 × 410 × 132
grid at 1 × 1 × 2 mm. For each mask, transform its mean voxel index to RAS
millimetres and round to three decimal places. Sample a cylinder with 3 mm
radius and 3 mm axial half-span about that centre. Every sampled voxel lay
inside the corresponding mask. The [protocol](../../apps/cbct-qa/src/config.js)
uses an outer radius of 4.5 mm because the sampler removes a 1.5 mm margin.

The following additional regions were selected for the demonstration.

- The background cylinder at (0, −2.5, 29) mm has radius 5 mm and axial
  half-span 3 mm. It sampled 234 voxels with mean −176.2 and sample SD 16.8.
- The uniformity plane at z = −71 mm uses the same x and y centre. It
  includes a 6 mm central circle and four 5 mm circles displaced 55 mm
  along the positive and negative x and y axes. All five regions and the
  background avoided all insert masks across the five inspected slices
  around each centre. Central mean was −100.5, sample SD 17.3 and mean
  peripheral minus central intensity −35.5, all in stored scanner units.

An independent NumPy calculation used the absolute difference in insert
and background means divided by the average of their sample SDs. The
[browser and offline tests](../../test-utils/public-dental.mjs) check each
insert count, mean, SD and contrast-to-noise ratio at report precision.
There is no nominal HU assignment, slanted-edge measurement or bead-spacing
measurement for this protocol.

### Six dental workflows

[DentVoxel v4](https://doi.org/10.6084/m9.figshare.31239889.v4) provides
100 paired scans and segmentations. The screen used public labels and
selected image headers. It did not publish patient images or crops.

- **Mandibular Canal Tracer.** All 20 canal masks in the first ten cases
  were connected with 26-neighbour connectivity and clear of the volume
  edges. Mask connectivity alone cannot verify the endpoints.
- **Airway & Sinus Volumetry.** Two of 200 sinus masks passed those checks.
  Both corresponding image headers agreed with their masks. The masks had
  interior distances up to 8.03 and 7.21 mm. Completeness and the seed
  location need review against the acquired image.
- **Third Molar Risk.** Seven of the first ten cases had a candidate side
  with adjacent molars and a canal. The labels do not verify tooth axes,
  the relevant ramus anatomy or clinical risk.

All three rechecked candidate headers were 440 × 440 × 344 at 0.3 mm
isotropic spacing, with matching affine and shape. At 66,598,400 voxels
they exceed the dental decoder's 64 million voxel limit. Any proposed
crop needs a recorded transform and privacy and anatomical review.

[Birklein and colleagues](https://zenodo.org/records/17879108) provide
a real Morita dry-skull acquisition in `Skull.zip`. Its two reconstructions
are 922 × 922 × 650. The archive's transform metadata describes the
projection cameras. The inspected DICOM headers did not establish voxel
spacing and patient orientation for the reconstructed volumes. The
decoder limit also precludes using them directly.

- **CBCT-to-Ceph** needs verified physical axes, coverage and laterality
  before projection.
- **PA Ceph** also needs a calibrated frontal view and reviewed landmarks.
- **Ceph 3D** needs reviewed 3D landmarks in the reconstructed frame.

The remaining nine workflows lack a verified source meeting the specific
requirements in the register. The regression manifests stay in the test
tree. Checks on those inputs exercise software behaviour only.
