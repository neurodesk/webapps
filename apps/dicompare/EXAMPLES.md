# DICOM comparison example

The example contains 6 anonymized Enhanced MR DICOM files across 5 distinct
acquisitions (scout, 3D T1w MPRAGE, AP & PA spin-echo EPI fieldmaps, and BOLD
fMRI; ~11.9 MB total) derived from the public-domain 3 T Siemens XA60 ReproIn
session in `neurodeskorg/webapps` at Hugging Face commit
`6f80d6d7790bc000afe0b6e59d165cd7d8b60730`, under
`examples-wave2/dicompare/xa60-multiseries-protocol/`. All patient, date,
institution, and UID tags were deterministically de-identified while preserving
MR physics and Enhanced Functional Group metadata.

The ordinary DICOM parser imports the series as a reference acquisition. The
same files are then attached as test data to provide a matching baseline.
Users can inspect matching fields and use Print to save a comparison report.
Detach the test data before editing reference parameters, then attach a
user-supplied series to compare a different acquisition. This exercise demonstrates
protocol comparison; matching a copy of the same data is not evidence of
clinical protocol compliance.

Cancellation after parsing begins discards its pending workspace update.
The parser itself runs to completion before it can accept another import.
