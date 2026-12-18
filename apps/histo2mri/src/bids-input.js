import { discoverBids } from "@neurodesk/histo2mri/bids";
import { createFileField } from "@neurodesk/webapp-components/ui";

const $ = id => document.getElementById(id);

/**
 * Folder discovery only reads sidecars. Selecting a section opens its images. Another subject or
 * section of the same dataset keeps the MRIs prepared so far (`reset({ keepPrepared: true })`).
 */
export function createBidsInput({ run, reset, load, maskFor }) {
  const folder = createFileField({
    id: "bidsFolderInput", directory: true, kind: "metadata", text: "Choose a BIDS folder",
  });
  $("bidsFolderField").append(folder);
  let dataset;
  let section;
  let selectedMode;
  const enabled = () => $("inputMode").value === "bids";
  const subject = () => dataset?.subjects.find(item => item.id === $("bidsSubject").value);

  function listSections() {
    $("bidsSection").replaceChildren(new Option("Choose a section", ""),
      ...(subject()?.sections ?? []).map(item => new Option(item.id, item.id)));
    section = null;
    $("bidsIssue").hidden = true;
  }

  function clear() {
    dataset = null;
    $("bidsSummary").hidden = true;
    $("bidsSubject").replaceChildren();
    $("bidsSelectors").hidden = true;
    listSections();
  }

  function showMode() {
    $("bidsControls").hidden = !enabled();
    for (const id of ["exampleControl", "mriGroup", "histologyGroup", "tissueMaskGroup"]) {
      $(id).hidden = enabled();
      $(id).inert = enabled();
    }
    $("brainMaskGroup").hidden = $("preprocessMri").checked || (enabled() && (!section || section.hasBrainMask));
    $("brainMaskGroup").inert = $("brainMaskGroup").hidden;
  }

  function showIssue(hasMask) {
    if (!section) {
      $("bidsIssue").hidden = true;
      return;
    }
    const hint = !hasMask && !section.hasBrainMask && !$("preprocessMri").checked ? "Load a brain mask for this subject." : "";
    const problem = section.issues.find(issue => !issue.startsWith("Missing brain mask")
      && !section[selectedMode === "raw" ? "cleaned" : "raw"]?.issues.includes(issue));
    $("bidsIssue").textContent = hint || (problem?.length > 90 ? "See the technical log for section input details." : problem) || "";
    $("bidsIssue").hidden = !section || !$("bidsIssue").textContent;
  }

  function select(mode, signal, manualMask) {
    showMode();
    if (!section) {
      $("bidsIssue").hidden = true;
      return;
    }
    const variant = section[mode];
    selectedMode = mode;
    showIssue(Boolean(manualMask));
    return load(section, variant, mode, signal, manualMask);
  }

  $("inputMode").addEventListener("change", () => run("Changing input mode", async () => {
    clear();
    showMode();
    await reset();
  }));
  folder.onFiles(files => {
    if (!enabled()) return;
    return run("Reading BIDS folder", async signal => {
      clear();
      showMode();
      await reset();
      dataset = await discoverBids(await files, { signal });
      const subjects = dataset.subjects;
      const count = subjects.reduce((total, item) => total + item.sections.length, 0);
      $("bidsSubject").replaceChildren(...subjects.map(item => new Option(item.id, item.id)));
      listSections();
      $("bidsSummary").textContent = `${subjects.length} subject${subjects.length === 1 ? "" : "s"} · ${count} section${count === 1 ? "" : "s"}`;
      $("bidsSummary").hidden = false;
      $("bidsSelectors").hidden = !count;
    });
  });
  $("bidsSubject").addEventListener("change", () => run("Changing subject", async () => {
    listSections();
    showMode();
    await reset({ keepPrepared: true });
  }));
  $("bidsSection").addEventListener("change", () => run("Loading BIDS section", async signal => {
    section = subject()?.sections.find(item => item.id === $("bidsSection").value);
    showMode();
    const mask = section?.mri ? maskFor(section.mri) : null;
    await reset({ keepPrepared: true });
    await select(section?.defaultMode, signal, mask);
  }));

  return {
    enabled, clear, showMode, showIssue,
    get dataset() { return dataset; },
    get section() { return section; },
    changeSource(manualMask, mounting, settings) {
      const mode = $("cleanslide").checked ? "raw" : "cleaned";
      run("Changing section source", async signal => {
        const preprocess = $("preprocessMri").checked;
        await reset({ keepPrepared: true });
        await select(mode, signal, manualMask);
        for (const [id, value] of Object.entries({ ...mounting, ...settings })) $(id).value = value;
        if ($("preprocessMri").checked !== preprocess) {
          $("preprocessMri").checked = preprocess;
          $("preprocessMri").dispatchEvent(new Event("change"));
        }
        $("orientation").dispatchEvent(new Event("change"));
      });
    },
    setBusy(busy) {
      folder.disabled = busy || !enabled();
      for (const id of ["inputMode", "bidsSubject", "bidsSection"]) $(id).disabled = busy;
      if (enabled()) $("cleanslide").disabled = busy || !(section?.hasRaw && section?.hasCleaned);
    },
  };
}
