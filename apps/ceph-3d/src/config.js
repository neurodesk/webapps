// DOM-independent configuration and 3D cephalometric landmark catalog for Ceph 3D.
import automation from "../automation.json" with { type: "json" };
import examples from "../examples.json" with { type: "json" };
import packageJson from "../package.json" with { type: "json" };
import { DENTAL_DISCLAIMER } from "@neurodesk/dental-core/report";

export const APP = Object.freeze({
  id: "ceph-3d",
  title: automation.title,
  version: packageJson.version,
  disclaimer: DENTAL_DISCLAIMER,
});

const cbctAsset = examples[0]?.files?.find((f) => f.role === "cbct");
export const PHANTOM_GUARD = Object.freeze({
  name: cbctAsset?.name ?? "synthetic-ceph3d-cbct.nii.gz",
  sha256: cbctAsset?.sha256 ?? "",
});

export const LANDMARK_DEFS = Object.freeze([
  { id: "S", label: "Sella (S)", group: "Midline" },
  { id: "N", label: "Nasion (N)", group: "Midline" },
  { id: "Ba", label: "Basion (Ba)", group: "Midline" },
  { id: "PoR", label: "Porion Right (PoR)", group: "Frankfort" },
  { id: "PoL", label: "Porion Left (PoL)", group: "Frankfort" },
  { id: "OrR", label: "Orbitale Right (OrR)", group: "Frankfort" },
  { id: "OrL", label: "Orbitale Left (OrL)", group: "Frankfort" },
  { id: "ANS", label: "Anterior Nasal Spine (ANS)", group: "Midline" },
  { id: "PNS", label: "Posterior Nasal Spine (PNS)", group: "Midline" },
  { id: "A", label: "Subspinale (A)", group: "Midline" },
  { id: "B", label: "Supramentale (B)", group: "Midline" },
  { id: "Pg", label: "Pogonion (Pg)", group: "Midline" },
  { id: "Me", label: "Menton (Me)", group: "Midline" },
  { id: "CoR", label: "Condylion Right (CoR)", group: "Bilateral" },
  { id: "CoL", label: "Condylion Left (CoL)", group: "Bilateral" },
  { id: "GoR", label: "Gonion Right (GoR)", group: "Bilateral" },
  { id: "GoL", label: "Gonion Left (GoL)", group: "Bilateral" },
  { id: "U6R", label: "Upper First Molar Right (U6R)", group: "Dental" },
  { id: "U6L", label: "Upper First Molar Left (U6L)", group: "Dental" },
  { id: "U1", label: "Upper Incisor Midline (U1)", group: "Dental" },
]);

export function isVerifiedCeph3dPhantom(filename, sha256) {
  return Boolean(filename === PHANTOM_GUARD.name && sha256 === PHANTOM_GUARD.sha256);
}
