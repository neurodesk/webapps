# Public example review, 15 December 2026

This review covers the 16 apps that offered only simulated inputs. One now has
an acquired example. Fifteen accept local files while a suitable public study
remains unavailable. The [upload-only register](../../registry/upload-only.json)
records the missing evidence for each. Apps that already paired a public case
with an optional simulation were outside this review.

## CBCT QA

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

## Six dental workflows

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
