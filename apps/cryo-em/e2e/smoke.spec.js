// The built app against the Node reference compute server in single-owner mode
// (simulated relion tool, see e2e/compute-server.mjs): the tutorial example from
// import to post-processing, class selection by clicking, downloads, a failing
// step and its retry, cancellation, and deletion rules.
import { test, expect } from "@playwright/test";
import { readdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { COMPUTE_PORT, COMPUTE_TOKEN, E2E_ROOT } from "../playwright.config.js";
import { writeMrc } from "../../../test-utils/relion-simulator.mjs";
import { waitForExampleReady } from "../../../test-utils/example-ready.mjs";
import { downloadedBytes, selectExample } from "../../../test-utils/load-example.mjs";

const example = JSON.parse(readFileSync(new URL("../examples.json", import.meta.url), "utf8")).find((item) => item.id === "relion-tutorial");
const COMPUTE_URL = `http://127.0.0.1:${COMPUTE_PORT}`;
const STEP_TIMEOUT = 30000;
const LABELS = {
  import: "Import movies", motioncorr: "Motion correction", ctffind: "CTF estimation", autopick: "Particle picking",
  extract: "Particle extraction", class2d: "2D classification", select: "Class selection", initialmodel: "Initial model",
  refine3d: "3D refinement", maskcreate: "Mask creation", postprocess: "Post-processing",
};

async function connect(page) {
  await page.goto("/");
  await connectServer(page);
}

async function connectServer(page) {
  const panel = page.locator("#computeConnection");
  await panel.locator('input[type="text"]').fill(COMPUTE_URL);
  await panel.locator('input[type="password"]').fill(COMPUTE_TOKEN);
  await panel.getByRole("button", { name: "Connect", exact: true }).click();
  await expect(panel).toHaveAttribute("data-state", "simulated");
  await expect(page.locator("#projectSelect")).toBeEnabled();
}

async function createProject(page, name) {
  await page.locator("#projectName").fill(name);
  await page.locator("#createProject").click();
  await expect(page.locator("#projectSelect option:checked")).toHaveText(name);
  return page.locator("#projectSelect").inputValue();
}

async function loadExample(page) {
  await selectExample(page, example.id);
}

async function run(page, command, outcome = "finished") {
  await page.locator("#stepSelect").selectOption(command);
  await expect(page.locator("#runButton")).toBeEnabled();
  await page.locator("#runButton").click();
  await expect(page.locator("#formMessage")).toBeHidden();
  await expect(page.locator("#statusText")).toContainText(`${LABELS[command]} ${outcome}`, { timeout: STEP_TIMEOUT });
  await expect(page.locator("#runButton")).toBeEnabled({ timeout: STEP_TIMEOUT });
}

async function download(page, name) {
  const pending = page.waitForEvent("download");
  await page.locator(`#resultList [data-stage$="/${name}"] .nd-download-btn`).click();
  const item = await pending;
  return { filename: item.suggestedFilename(), bytes: readFileSync(await item.path()) };
}

function projectDir(id) {
  return join(E2E_ROOT, "data/projects", id);
}

const COMMANDS = { MotionCorr: "motioncorr", Class2D: "class2d", InitialModel: "initialmodel", PostProcess: "postprocess" };

/**
 * Projects with jobs that already ran, answered in place of the server's own:
 * `{ [project]: { [directory]: { status, files: { [name]: bytes } } } }`. A job of
 * status "running" ends when the test calls `finish(directory)`. `projectRead`
 * can hold or fail reading a project, and `submitted()` gives the specs sent; the
 * server refuses each, so no job follows.
 */
async function serveProjects(page, contents) {
  await page.addInitScript(() => {
    window.submittedSpecs = [];
    const append = FormData.prototype.append;
    FormData.prototype.append = function (name, value, ...rest) {
      if (name === "spec") window.submittedSpecs.push(value.text());
      return append.call(this, name, value, ...rest);
    };
  });
  const endings = new Map();
  const server = {
    projectRead: null,
    finish: directory => endings.get(directory)(),
    submitted: () => page.evaluate(async () => (await Promise.all(window.submittedSpecs)).map(text => JSON.parse(text))),
  };
  const id = number => number.toString(16).padStart(32, "0");
  const projects = Object.entries(contents).map(([name, jobs], index) => ({
    id: id(index + 1),
    name,
    jobs: Object.entries(jobs).map(([directory, { status = "succeeded", files, large = [] }], position) => ({
      id: id((index + 1) * 100 + position),
      directory,
      command: COMMANDS[directory.split("/")[0]],
      status,
      files,
      large,
    })),
  }));
  const summary = ({ files, large, ...job }) => job;
  const detail = job => ({ ...summary(job), outputs: job.status === "running" ? [] : Object.keys(job.files).map(name => ({ name: `${job.directory}/${name}`, download: !job.large.includes(name) })) });
  const ended = new Map(projects.flatMap(project => project.jobs).filter(job => job.status === "running").map(job => [job.id, new Promise(resolve => {
    endings.set(job.directory, () => {
      job.status = "succeeded";
      resolve();
    });
  })]));
  await page.route(`${COMPUTE_URL}/api/v1/**`, async route => {
    const [kind, key, , output] = new URL(route.request().url()).pathname.replace("/api/v1/", "").split("/").map(decodeURIComponent);
    const method = route.request().method();
    if (kind === "projects" && method === "GET") {
      if (!key) return route.fulfill({ json: { projects: projects.map(({ id: project, name }) => ({ id: project, name })) } });
      const project = projects.find(item => item.id === key);
      if (await server.projectRead?.() === "fail") return route.fulfill({ status: 500, json: { error: { code: "internal", message: "Project not readable" } } });
      return route.fulfill({ json: { ...project, jobs: project.jobs.map(summary) } });
    }
    if (kind === "jobs" && method === "POST") return route.fulfill({ status: 400, json: { error: { code: "invalid-spec", message: "Refused by the test" } } });
    const owner = kind === "jobs" && projects.find(item => item.jobs.some(job => job.id === key));
    if (!owner) return route.fallback();
    const job = owner.jobs.find(item => item.id === key);
    if (method === "DELETE") {
      owner.jobs = owner.jobs.filter(item => item !== job);
      return route.fulfill({ status: 204 });
    }
    if (output) return route.fulfill({ body: Buffer.from(job.files[output.slice(job.directory.length + 1)]) });
    if (route.request().url().endsWith("/events")) {
      await ended.get(job.id);
      return route.fulfill({ contentType: "text/event-stream", body: `event: done\ndata: ${JSON.stringify(detail(job))}\n\n` });
    }
    return route.fulfill({ json: detail(job) });
  });
  return server;
}

/** Holds the next image the app hands NiiVue while `window.holdImage` is set, until `window.releaseImage()`. */
async function holdImages(page) {
  await page.addInitScript(() => {
    const OriginalWorker = window.Worker;
    window.Worker = class extends OriginalWorker {
      postMessage(...args) {
        if (window.holdImage && args[0]?.url instanceof File && args[0].url.name.endsWith(".nii")) {
          window.holdImage = false;
          window.releaseImage = () => {
            window.releaseImage = null;
            window.imageDecoded = false;
            this.addEventListener("message", () => { window.imageDecoded = true; }, { once: true });
            super.postMessage(...args);
          };
          return;
        }
        return super.postMessage(...args);
      }
    };
  });
}

async function releaseImage(page) {
  await page.waitForFunction(() => window.releaseImage);
  await page.evaluate(() => window.releaseImage());
  await page.waitForFunction(() => window.imageDecoded);
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
}

/** Loads a 12 × 10 × 8 NIfTI as the agent tool does: NiiVue gets the bytes under a local address, then released. */
async function loadAgentImage(page) {
  await page.evaluate(async () => {
    const [nx, ny, nz] = [12, 10, 8];
    const bytes = new ArrayBuffer(352 + nx * ny * nz * 4);
    const header = new DataView(bytes);
    header.setInt32(0, 348, true);
    [3, nx, ny, nz, 1, 1, 1, 1].forEach((value, index) => header.setInt16(40 + 2 * index, value, true));
    header.setInt16(70, 16, true);
    header.setInt16(72, 32, true);
    [1, 1, 1, 1].forEach((value, index) => header.setFloat32(76 + 4 * index, value, true));
    header.setFloat32(108, 352, true);
    header.setFloat32(112, 1, true);
    header.setInt16(254, 1, true);
    [[1, 0, 0, 0], [0, 1, 0, 0], [0, 0, 1, 0]].flat().forEach((value, index) => header.setFloat32(280 + 4 * index, value, true));
    header.setUint32(344, 0x6e2b3100, false);
    for (let index = 0; index < nx * ny * nz; index += 1) header.setFloat32(352 + 4 * index, index % 9, true);
    const url = URL.createObjectURL(new Blob([bytes]));
    await window.neurodeskAutomation.dispatch("viewers.niivue", { viewerId: "main", method: "load_volume", params: { url, name: "agent.nii" } });
    URL.revokeObjectURL(url);
  });
}

const shownVolumes = async page => (await dispatch(page, "viewers.volumes", { viewerId: "main" })).map(({ name }) => name);

async function openOutput(page, directory, name) {
  await page.getByRole("button", { name: `View ${directory}`, exact: true }).click();
  await page.locator(`#resultList [data-stage="${directory}/${name}"] .nd-view-btn`).click();
}

/** The files of one 2D classification iteration, by default with its particles. */
function classification(iteration, { classes = 4, particles = true } = {}) {
  const root = `run_it${String(iteration).padStart(3, "0")}`;
  return {
    [`${root}_classes.mrcs`]: writeMrc({ nx: 8, ny: 8, nz: classes, data: Float32Array.from({ length: classes * 64 }, (_, index) => index % 5), stack: "whole" }),
    [`${root}_optimiser.star`]: "",
    ...(particles && { [`${root}_data.star`]: "" }),
  };
}

const mapFile = size => writeMrc({ nx: size, ny: size, nz: size, data: Float32Array.from({ length: size ** 3 }, (_, index) => index % 7) });

const FSC_STAR = `
data_general

_rlnFinalResolution 4.5
_rlnBfactorUsedForSharpening -60

data_fsc

loop_
_rlnSpectralIndex #1
_rlnResolution #2
_rlnAngstromResolution #3
_rlnFourierShellCorrelationCorrected #4
_rlnCorrectedFourierShellCorrelationPhaseRandomizedMaskedMaps #5
0 0.0 999.0 1.0 1.0
1 0.1 10.0 0.9 0.1
2 0.2 5.0 0.1 0.0
`;

const dispatch = (page, command, request) => page.evaluate(([name, args]) => window.neurodeskAutomation.dispatch(name, args), [command, request]);

test("boots on the workspace with the shared bar and a disabled run", async ({ page }) => {
  await page.goto("/");
  await expect(page.locator(".nd-app-bar:visible")).toHaveCount(1);
  await expect(page.locator("#statusText")).toHaveText("Drag and drop files");
  await expect(page.locator("#runButton")).toBeDisabled();
  await expect(page.locator("#stepSelect option")).toHaveCount(11);
  await expect(page.locator("#option-angpix")).toBeVisible();
  await expect(page.locator("#technicalLog")).toHaveClass(/collapsed/);
  const bar = page.locator(".nd-app-bar:visible");
  await bar.getByRole("button", { name: "About", exact: true }).click();
  await expect(page.locator("#infoDialog")).toContainText("RELION 5.1.1");
  await page.locator("#infoDialog").getByRole("button", { name: "Close" }).click();
  await bar.getByRole("button", { name: "Privacy", exact: true }).click();
  await expect(page.locator("#infoDialog")).toContainText("stay on the cluster");
});

test("a server without single-owner projects is named as unsuitable", async ({ page }) => {
  await page.route(`${COMPUTE_URL}/api/v1/info`, async route => {
    const response = await route.fetch();
    const info = await response.json();
    await route.fulfill({ response, json: { ...info, ownership: "pairing", features: [] } });
  });
  await page.goto("/");
  const panel = page.locator("#computeConnection");
  await panel.locator('input[type="text"]').fill(COMPUTE_URL);
  await panel.locator('input[type="password"]').fill(COMPUTE_TOKEN);
  await panel.getByRole("button", { name: "Connect", exact: true }).click();
  await expect(panel).toHaveAttribute("data-state", "simulated");
  await expect(page.locator("#serverNeeds")).toBeVisible();
  await expect(page.locator("#projectSelect")).toBeDisabled();
  await expect(page.locator("#runButton")).toBeDisabled();
});

test("the RELION tutorial runs from import to post-processing", async ({ page }) => {
  test.setTimeout(300000);
  await connect(page);
  const project = await createProject(page, "Tutorial chain");
  const checksums = downloadedBytes(page, example.files[0].url);
  await loadExample(page);
  expect((await checksums).length).toBe(example.files[0].bytes);
  await expect(page.locator("#option-angpix")).toHaveValue("0.885");
  await expect(page.locator("#input-movies-pattern")).toHaveValue("*.tiff");
  await expect(page.locator("#stepForm .nd-file-info")).toContainText("24 of 25 files match");
  await expect(page.locator("footer#status #statusText")).toHaveText("24 tutorial movies found on the server. Ready to import into this project.");
  await expect(page.locator("nd-example-selector [role=status]")).toBeHidden();

  await run(page, "import");
  await page.locator("#stepSelect").selectOption("motioncorr");
  await expect(page.locator("#input-movies")).toHaveValue(/^Import\/job001\/movies\.star$/);
  await expect(page.locator("#input-gain")).toHaveValue("@dataFile");
  await expect(page.locator("#option-dosePerFrame")).toHaveValue("1.277");
  await run(page, "motioncorr");
  await expect(page.locator("#imageLabel")).toContainText("MotionCorr/job002/Import/job001/data/20170629_00021_frameImage.mrc · 64 × 64", { timeout: STEP_TIMEOUT });
  for (const command of ["ctffind", "autopick", "extract", "class2d"]) await run(page, command);

  await expect(page.locator("#classView")).toBeVisible();
  await expect(page.locator("#classGrid button[data-class]")).toHaveCount(50);
  await page.locator('#classGrid button[data-class="1"]').click();
  await page.locator('#classGrid button[data-class="3"]').click();
  await expect(page.locator('#classGrid button[data-class="3"]')).toHaveAttribute("aria-pressed", "true");
  await page.locator("#stepSelect").selectOption("select");
  await expect(page.locator("#option-classes")).toHaveValue("1, 3");
  await expect(page.locator("#input-particles")).toHaveValue("Class2D/job006/run_it200_data.star");
  await run(page, "select");
  const particles = readFileSync(join(projectDir(project), "Select/job007/particles.star"), "utf8");
  expect(particles).toContain("@Extract/job005/");

  await run(page, "initialmodel");
  await page.locator("#stepSelect").selectOption("refine3d");
  await expect(page.locator("#input-reference")).toHaveValue("InitialModel/job008/initial_model.mrc");
  expect(await page.locator("#input-reference option").allTextContents()).toEqual([
    "InitialModel/job008/initial_model.mrc",
    expect.stringMatching(/^InitialModel\/job008\/run_it\d{3}_class001\.mrc$/),
    "InitialModel/job008/run_it000_class001.mrc",
  ]);
  await expect(page.locator('#resultList [data-stage$="_1moment001.mrc"]')).toHaveCount(2);
  await run(page, "refine3d");
  await expect(page.locator("#imageLabel")).toContainText("Refine3D/job009/run_class001.mrc · 32 × 32 × 32");
  await page.locator("#stepSelect").selectOption("maskcreate");
  await expect(page.locator("#input-map")).toHaveValue("Refine3D/job009/run_class001.mrc");
  await expect(page.locator('#input-map option[value="Refine3D/job009/run_it005_half1_class001.mrc"]')).toHaveCount(1);
  await run(page, "maskcreate");
  await expect(page.locator("#imageLabel")).toContainText("MaskCreate/job010/mask.mrc");
  await page.locator("#stepSelect").selectOption("postprocess");
  await expect(page.locator("#input-halfMap")).toHaveValue("Refine3D/job009/run_half1_class001_unfil.mrc");
  await expect(page.locator("#input-mask")).toHaveValue("MaskCreate/job010/mask.mrc");
  await run(page, "postprocess");

  await expect(page.locator("#fscView")).toBeVisible();
  const star = readFileSync(join(projectDir(project), "PostProcess/job011/postprocess.star"), "utf8");
  const resolution = Number(star.match(/_rlnFinalResolution\s+(\S+)/)[1]);
  await expect(page.locator("#fscLead")).toContainText(`Final resolution ${resolution.toFixed(2)} Å`);
  await expect(page.locator("#fscChart svg.nd-chart .nd-chart-marker")).toHaveCount(1);
  await expect(page.locator("#jobList .nd-volume-toggle")).toHaveCount(11);

  const map = await download(page, "postprocess_masked.mrc");
  expect(map.filename).toBe("postprocess_masked.mrc");
  expect(map.bytes.toString("latin1", 208, 212)).toBe("MAP ");
  expect(map.bytes).toEqual(readFileSync(join(projectDir(project), "PostProcess/job011/postprocess_masked.mrc")));
  await page.locator('#resultList [data-stage$="/postprocess.mrc"] .nd-view-btn').click();
  await expect(page.locator("#imageLabel")).toContainText("× 32 × 32");
});

test("open-map shows a local .mrcs stack as a grid and a 3D map without a space group as a volume", async ({ page }) => {
  await page.goto("/");
  await page.waitForFunction(() => window.neurodeskAutomation);
  const open = async (name, bytes) => {
    await page.locator("#neurodesk-input-transfer").setInputFiles({ name, mimeType: "application/octet-stream", buffer: bytes });
    await dispatch(page, "adopt", { role: "map" });
    await dispatch(page, "start", { operation: "open-map" });
    await page.waitForFunction(() => !window.neurodeskAutomation.running());
    const { state, error, report } = await dispatch(page, "snapshot");
    expect(state, error?.message).toBe("succeeded");
    return report.summary;
  };
  const tabs = async () => (await dispatch(page, "viewers.state", { viewerId: "main" })).tabs;
  const size = 16;
  const averages = writeMrc({ nx: size, ny: size, nz: 10, data: new Float32Array(10 * size * size), stack: "whole" });
  expect(averages.readInt32LE(36)).toBe(10);
  expect(await open("run_it040_classes.mrcs", averages)).toMatchObject({ nz: 10, stack: true });
  await expect(page.locator("#classView")).toBeVisible();
  await expect(page.locator("#classGrid img")).toHaveCount(10);
  expect(await tabs()).toEqual([{ id: "classes", label: "Classes", active: true }]);

  // RELION 5.0 and older leave ISPG 0 in every header.
  const map = writeMrc({ nx: size, ny: size, nz: size, data: Float32Array.from({ length: size ** 3 }, (_, index) => index % 7) });
  map.writeInt32LE(0, 88);
  expect(await open("run_class001.mrc", map)).toMatchObject({ nz: size, stack: false });
  await expect(page.locator("#imageLabel")).toContainText("run_class001.mrc · 16 × 16 × 16");
  await expect(page.locator("#classView")).toBeHidden();
  expect(await dispatch(page, "viewers.volumes", { viewerId: "main" })).toMatchObject([{ name: "run_class001.mrc.nii" }]);
  expect((await dispatch(page, "viewers.canvas", { viewerId: "main" })).width).toBeGreaterThan(0);

  await dispatch(page, "viewers.tab", { viewerId: "main", tabId: "classes" });
  await expect(page.locator("#classGrid img").first()).toBeVisible();
  expect(await tabs()).toEqual([{ id: "image", label: "Image", active: false }, { id: "classes", label: "Classes", active: true }]);
});

for (const [change, reason, act] of [
  ["another project opens", "the project or connection changed", page => page.locator("#projectSelect").selectOption({ label: "Second" })],
  ["the server disconnects", "the project or connection changed", page => page.locator("#computeConnection").getByRole("button", { name: "Disconnect", exact: true }).click()],
  ["their job is deleted", "the job that wrote these averages was deleted", async page => {
    await page.locator("#deleteJob").click();
    await page.locator("#confirmDialog").getByRole("button", { name: "Delete job", exact: true }).click();
  }],
]) {
  test(`class averages on show choose no classes once ${change}`, async ({ page }) => {
    const averages = { "Class2D/job006": { files: classification(200) } };
    await serveProjects(page, { First: averages, Second: averages });
    await connect(page);
    await page.locator("#projectSelect").selectOption({ label: "First" });
    await openOutput(page, "Class2D/job006", "run_it200_classes.mrcs");
    await expect(page.locator("#classGrid button[data-class]")).toHaveCount(4);
    await act(page);
    await expect(page.locator("#classSummary")).toContainText(`View only: ${reason}`);
    await expect(page.locator("#classGrid button")).toHaveCount(0);
    await expect(page.locator("#classGrid img")).toHaveCount(4);
    await page.locator("#classGrid .cryoem-class").nth(1).click();
    // Clicking a class that can be chosen sets how Class selection chooses.
    await page.locator("#stepSelect").selectOption("select");
    await expect(page.locator("#option-mode")).toHaveValue("");
  });
}

test("classes chosen in one project are not kept for another with the same job numbers", async ({ page }) => {
  const averages = { "Class2D/job006": { files: { ...classification(100), ...classification(200) } } };
  await serveProjects(page, { First: averages, Second: averages });
  await connect(page);
  await page.locator("#projectSelect").selectOption({ label: "First" });
  await openOutput(page, "Class2D/job006", "run_it100_classes.mrcs");
  await page.locator('#classGrid button[data-class="2"]').click();
  await page.locator("#stepSelect").selectOption("select");
  await expect(page.locator("#option-classes")).toHaveValue("2");
  await expect(page.locator("#input-particles")).toHaveValue("Class2D/job006/run_it100_data.star");

  await page.locator("#projectSelect").selectOption({ label: "Second" });
  await expect(page.locator("#runButton")).toBeEnabled();
  await expect(page.locator("#option-classes")).toHaveValue("");
  await expect(page.locator("#input-particles")).toHaveValue("Class2D/job006/run_it200_data.star");
  await openOutput(page, "Class2D/job006", "run_it100_classes.mrcs");
  await expect(page.locator('#classGrid button[aria-pressed="false"]')).toHaveCount(4);
});

test("choices stay when the same project is opened again after a disconnect", async ({ page }) => {
  await serveProjects(page, { Kept: {
    "Class2D/job006": { files: { ...classification(100), ...classification(200) } },
    "InitialModel/job008": { files: { "initial_model.mrc": "", "run_it010_class001.mrc": "" } },
  } });
  await connect(page);
  await page.locator("#projectSelect").selectOption({ label: "Kept" });
  await openOutput(page, "Class2D/job006", "run_it100_classes.mrcs");
  await page.locator('#classGrid button[data-class="2"]').click();
  await page.locator("#stepSelect").selectOption("refine3d");
  await page.locator("#input-reference").selectOption("InitialModel/job008/run_it010_class001.mrc");
  await page.locator("#computeConnection").getByRole("button", { name: "Disconnect", exact: true }).click();
  await expect(page.locator("#projectSelect")).toBeDisabled();

  await connectServer(page);
  await expect(page.locator("#projectSelect option:checked")).toHaveText("Kept");
  await expect(page.locator("#runButton")).toBeEnabled();
  await expect(page.locator("#input-reference")).toHaveValue("InitialModel/job008/run_it010_class001.mrc");
  await page.locator("#stepSelect").selectOption("select");
  await expect(page.locator("#option-classes")).toHaveValue("2");
  await expect(page.locator("#input-particles")).toHaveValue("Class2D/job006/run_it100_data.star");
});

test("classes edited while disconnected stay with the file they were chosen for", async ({ page }) => {
  await serveProjects(page, { Kept: { "Class2D/job006": { files: { ...classification(100), ...classification(200) } } } });
  await connect(page);
  await page.locator("#projectSelect").selectOption({ label: "Kept" });
  await openOutput(page, "Class2D/job006", "run_it100_classes.mrcs");
  await page.locator('#classGrid button[data-class="2"]').click();
  await page.locator("#stepSelect").selectOption("select");
  await page.locator("#computeConnection").getByRole("button", { name: "Disconnect", exact: true }).click();
  await expect(page.locator("#projectSelect")).toBeDisabled();
  await page.locator("#option-classes").fill("2, 3");
  await page.locator("#option-classes").blur();

  await connectServer(page);
  await expect(page.locator("#runButton")).toBeEnabled();
  await expect(page.locator("#input-particles")).toHaveValue("Class2D/job006/run_it100_data.star");
  await expect(page.locator("#option-classes")).toHaveValue("2, 3");
});

test("classes first typed while disconnected belong to the file the form still shows", async ({ page }) => {
  await serveProjects(page, { Kept: { "Class2D/job006": { files: classification(200) } } });
  await connect(page);
  await page.locator("#projectSelect").selectOption({ label: "Kept" });
  await page.locator("#stepSelect").selectOption("select");
  await page.locator("#option-mode").selectOption("classes");
  await expect(page.locator("#input-particles")).toHaveValue("Class2D/job006/run_it200_data.star");
  await page.locator("#computeConnection").getByRole("button", { name: "Disconnect", exact: true }).click();
  await expect(page.locator("#projectSelect")).toBeDisabled();
  await page.locator("#option-classes").fill("2");
  await page.locator("#option-classes").blur();

  await connectServer(page);
  await expect(page.locator("#runButton")).toBeEnabled();
  await expect(page.locator("#input-particles")).toHaveValue("Class2D/job006/run_it200_data.star");
  await expect(page.locator("#option-classes")).toHaveValue("2");
});

test("classes typed for one project's form do not count for the project opened next", async ({ page }) => {
  const averages = { "Class2D/job006": { files: classification(200) } };
  const server = await serveProjects(page, { First: averages, Second: averages });
  await connect(page);
  await page.locator("#projectSelect").selectOption({ label: "First" });
  await page.locator("#stepSelect").selectOption("select");
  await page.locator("#option-mode").selectOption("classes");
  await expect(page.locator("#input-particles")).toHaveValue("Class2D/job006/run_it200_data.star");
  await expect(page.locator("#runButton")).toBeEnabled();
  await page.locator("#option-classes").fill("1");
  await page.locator("#option-classes").blur();
  await expect(page.locator("#option-classes")).toHaveValue("1");
  await page.locator("#projectSelect").selectOption({ label: "Second" });
  await expect(page.locator("#option-classes")).toHaveValue("");
  let release;
  const held = new Promise(resolve => { release = resolve; });
  server.projectRead = () => held;
  await page.locator("#projectSelect").selectOption({ label: "First" });
  await page.locator("#option-classes").fill("3");
  await page.locator("#option-classes").blur();
  release();
  await expect(page.locator("#runButton")).toBeEnabled();
  await expect(page.locator("#input-particles")).toHaveValue("Class2D/job006/run_it200_data.star");
  await expect(page.locator("#option-classes")).toHaveValue("");
  await expect(page.locator("#formMessage")).toContainText("Classes cleared");
});

test("classes being typed while another project opens leave that project on its own files", async ({ page }) => {
  const averages = { "Class2D/job006": { files: { ...classification(100), ...classification(200) } } };
  const server = await serveProjects(page, { First: averages, Second: averages });
  await connect(page);
  await page.locator("#projectSelect").selectOption({ label: "First" });
  await page.locator("#stepSelect").selectOption("select");
  await page.locator("#option-mode").selectOption("classes");
  await page.locator("#input-particles").selectOption("Class2D/job006/run_it100_data.star");
  let release;
  const held = new Promise(resolve => { release = resolve; });
  server.projectRead = () => held;
  await page.locator("#projectSelect").selectOption({ label: "Second" });
  await page.locator("#option-classes").pressSequentially("2");
  release();
  await expect(page.locator("#runButton")).toBeEnabled();
  await expect(page.locator("#input-particles")).toHaveValue("Class2D/job006/run_it200_data.star");
  await expect(page.locator("#option-classes")).toHaveValue("");
  await expect(page.locator("#formMessage")).toContainText("Classes cleared");
});

test("typed classes stay with the particles they were typed for when a newer classification ends", async ({ page }) => {
  test.setTimeout(120000);
  await connect(page);
  await createProject(page, "Typed classes");
  await loadExample(page);
  for (const command of ["import", "motioncorr", "ctffind", "autopick", "extract", "class2d"]) await run(page, command);
  await page.locator("#stepSelect").selectOption("select");
  await page.locator("#option-mode").selectOption("classes");
  await page.locator("#option-classes").fill("1, 3");
  await page.locator("#option-classes").blur();
  await run(page, "class2d");
  await expect(page.locator("#jobList")).toContainText("Class2D/job007 · succeeded");

  await run(page, "select");
  const submitted = page.locator("#technicalLog").getByText("Submitted Class selection");
  await expect(submitted).toContainText('"particles":"Class2D/job006/run_it200_data.star"');
  await expect(submitted).toContainText('"classes":[1,3]');
  await page.locator("#option-mode").selectOption("ranker");
  await expect(page.locator("#input-optimiser")).toHaveValue("Class2D/job006/run_it200_optimiser.star");
});

test("another particle file clears the classes chosen for the one before", async ({ page }) => {
  const server = await serveProjects(page, { Two: {
    "Class2D/job006": { files: classification(200) },
    "Class2D/job007": { files: classification(200) },
  } });
  await connect(page);
  await page.locator("#projectSelect").selectOption({ label: "Two" });
  await openOutput(page, "Class2D/job006", "run_it200_classes.mrcs");
  await page.locator('#classGrid button[data-class="2"]').click();
  await page.locator("#stepSelect").selectOption("select");
  await expect(page.locator("#option-classes")).toHaveValue("2");
  await page.locator("#input-particles").selectOption("Class2D/job007/run_it200_data.star");
  await expect(page.locator("#option-classes")).toHaveValue("");
  await expect(page.locator("#formMessage")).toHaveText("Classes cleared: they were chosen for another particle file.");
  await expect(page.locator('#classGrid button[aria-pressed="true"]')).toHaveCount(0);
  await page.locator("#runButton").click();
  await expect(page.locator("#formMessage")).toContainText("classes");
  expect(await server.submitted()).toEqual([]);

  // At the end of the sidebar, a message hidden by the click itself would move the button away from it.
  await page.locator("#option-classes").fill("4");
  await page.locator("#controls").evaluate(node => node.scrollTo(0, node.scrollHeight));
  await page.locator("#runButton").click();
  await expect.poll(server.submitted).toMatchObject([{ inputs: { particles: "Class2D/job007/run_it200_data.star" }, options: { classes: [4] } }]);
});

test("a run submits the files its form shows while a newer job's refresh is pending", async ({ page }) => {
  const server = await serveProjects(page, { Busy: {
    "Class2D/job006": { files: classification(200) },
    "Class2D/job007": { status: "running", files: classification(200) },
  } });
  await connect(page);
  await page.locator("#projectSelect").selectOption({ label: "Busy" });
  await expect(page.locator("#cancelButton")).toBeVisible();
  await page.locator("#stepSelect").selectOption("select");
  await page.locator("#option-mode").selectOption("classes");
  let release;
  const held = new Promise(resolve => { release = resolve; });
  server.projectRead = () => held;
  server.finish("Class2D/job007");
  await expect(page.locator("#statusText")).toContainText("(Class2D/job007) finished");
  await expect(page.locator("#input-particles")).toHaveValue("Class2D/job006/run_it200_data.star");
  await page.locator("#option-classes").fill("1, 3");
  await page.locator("#runButton").click();
  await expect.poll(server.submitted).toMatchObject([{ inputs: { particles: "Class2D/job006/run_it200_data.star" }, options: { classes: [1, 3] } }]);
  release("fail");
  await expect(page.locator("#input-particles")).toHaveValue("Class2D/job006/run_it200_data.star");
});

test("classes typed before there is a particle file do not attach to a later one", async ({ page }) => {
  const server = await serveProjects(page, { Empty: { "Class2D/job006": { status: "running", files: classification(200) } } });
  await connect(page);
  await page.locator("#projectSelect").selectOption({ label: "Empty" });
  await expect(page.locator("#cancelButton")).toBeVisible();
  await page.locator("#stepSelect").selectOption("select");
  await page.locator("#option-mode").selectOption("classes");
  await page.locator("#option-classes").fill("1");
  await page.locator("#option-classes").blur();
  server.finish("Class2D/job006");
  await expect(page.locator("#input-particles")).toHaveValue("Class2D/job006/run_it200_data.star");
  await expect(page.locator("#option-classes")).toHaveValue("");
  await expect(page.locator("#formMessage")).toContainText("Classes cleared");
});

test("classes still being typed when a job ends keep the file they were typed for", async ({ page }) => {
  const server = await serveProjects(page, { Typing: {
    "Class2D/job006": { files: classification(200) },
    "Class2D/job007": { status: "running", files: classification(200) },
  } });
  await connect(page);
  await page.locator("#projectSelect").selectOption({ label: "Typing" });
  await expect(page.locator("#cancelButton")).toBeVisible();
  await page.locator("#stepSelect").selectOption("select");
  await page.locator("#option-mode").selectOption("classes");
  await page.locator("#option-classes").pressSequentially("1, 3");
  server.finish("Class2D/job007");
  await expect(page.locator('#input-particles option[value="Class2D/job007/run_it200_data.star"]')).toHaveCount(1);
  await expect(page.locator("#statusText")).toContainText("(Class2D/job007) finished");
  await expect(page.locator("#elapsed")).toHaveText(/^\d+:\d\d$/);
  await expect(page.locator("#input-particles")).toHaveValue("Class2D/job006/run_it200_data.star");
  await expect(page.locator("#option-classes")).toHaveValue("1, 3");
  await page.locator("#runButton").click();
  await expect.poll(server.submitted).toMatchObject([{ inputs: { particles: "Class2D/job006/run_it200_data.star" }, options: { classes: [1, 3] } }]);
});

test("the reason a step was refused stays although text was typed while it was submitted", async ({ page }) => {
  await serveProjects(page, { Refused: { "Class2D/job006": { files: classification(200) } } });
  let release;
  const held = new Promise(resolve => { release = resolve; });
  await page.route(`${COMPUTE_URL}/api/v1/jobs`, async route => {
    if (route.request().method() === "POST") await held;
    await route.fallback();
  });
  await connect(page);
  await page.locator("#projectSelect").selectOption({ label: "Refused" });
  await page.locator("#stepSelect").selectOption("select");
  await page.locator("#option-mode").selectOption("classes");
  await expect(page.locator("#input-particles")).toHaveValue("Class2D/job006/run_it200_data.star");
  await expect(page.locator("#runButton")).toBeEnabled();
  await page.locator("#option-classes").fill("1");
  await page.locator("#option-classes").blur();
  await expect(page.locator("#option-classes")).toHaveValue("1");
  await page.locator("#runButton").click();
  await expect(page.locator("#statusText")).toContainText("Submitting Class selection");
  const field = await page.locator("#option-classes").elementHandle();
  await field.press("End");
  await page.keyboard.type(", 2");
  release();
  await expect(page.locator("#statusText")).toContainText("Class selection was not accepted: Refused by the test");
  await expect(page.locator("#option-classes")).not.toBeFocused();
  await expect(page.locator("#formMessage")).toHaveText("Refused by the test");
  await expect(page.locator("#formMessage")).toBeVisible();
  await expect(page.locator("#option-classes")).toHaveValue("1, 2");
});

test("the gain reference stays named while other folders are open, and is the one submitted", async ({ page }) => {
  const server = await serveProjects(page, { Gain: { "Import/job001": { files: { "movies.star": "" } } } });
  await connect(page);
  await page.locator("#projectSelect").selectOption({ label: "Gain" });
  await page.locator("#stepSelect").selectOption("motioncorr");
  await page.locator("#option-dosePerFrame").fill("1.277");
  await page.locator("#input-gain").selectOption("@dataFile");
  const entries = page.locator("#stepForm .nd-scroll-list");
  await entries.getByText("relion-tutorial/", { exact: true }).click();
  await entries.getByText("Movies/", { exact: true }).click();
  await expect(page.locator("#stepForm .nd-file-info")).not.toContainText("chosen");
  await entries.getByText("gain.mrc", { exact: true }).click();
  await expect(entries.locator('[aria-pressed="true"]')).toHaveText("gain.mrc");
  await entries.getByText(".. (up)", { exact: true }).click();
  await expect(entries.getByText("Movies/", { exact: true })).toBeVisible();
  await expect(page.locator("#stepForm .nd-file-info")).toContainText("relion-tutorial · chosen: relion-tutorial/Movies/gain.mrc");
  await page.locator("#runButton").click();
  await expect.poll(server.submitted).toMatchObject([{ inputs: { gain: { root: "examples", path: "relion-tutorial/Movies/gain.mrc" } } }]);
});

test("clicking a class adds to the classes typed in the form", async ({ page }) => {
  await serveProjects(page, { Mixed: { "Class2D/job006": { files: classification(200) } } });
  await connect(page);
  await page.locator("#projectSelect").selectOption({ label: "Mixed" });
  await openOutput(page, "Class2D/job006", "run_it200_classes.mrcs");
  const pressed = page.locator('#classGrid button[aria-pressed="true"]');
  await page.locator('#classGrid button[data-class="1"]').click();
  await expect(pressed).toHaveText(["1"]);
  await page.locator("#stepSelect").selectOption("select");
  await page.locator("#option-classes").fill("2");
  await page.locator("#option-classes").blur();
  await expect(pressed).toHaveText(["2"]);
  await page.locator('#classGrid button[data-class="3"]').click();
  await expect(page.locator("#option-classes")).toHaveValue("2, 3");
  await expect(pressed).toHaveText(["2", "3"]);
});

test("classes chosen in one classification give way to another's, and go with their job", async ({ page }) => {
  const averages = { files: classification(200) };
  await serveProjects(page, { Two: { "Class2D/job006": averages, "Class2D/job007": averages } });
  await connect(page);
  await page.locator("#projectSelect").selectOption({ label: "Two" });
  await page.locator("#stepSelect").selectOption("select");
  await openOutput(page, "Class2D/job006", "run_it200_classes.mrcs");
  await page.locator('#classGrid button[data-class="2"]').click();
  await expect(page.locator("#input-particles")).toHaveValue("Class2D/job006/run_it200_data.star");
  await openOutput(page, "Class2D/job007", "run_it200_classes.mrcs");
  await page.locator('#classGrid button[data-class="4"]').click();
  await expect(page.locator("#input-particles")).toHaveValue("Class2D/job007/run_it200_data.star");
  await expect(page.locator("#option-classes")).toHaveValue("4");

  await page.locator("#deleteJob").click();
  await page.locator("#confirmDialog").getByRole("button", { name: "Delete job", exact: true }).click();
  await expect(page.locator("#input-particles")).toHaveValue("Class2D/job006/run_it200_data.star");
  await expect(page.locator("#option-classes")).toHaveValue("");
  await expect(page.locator("#formMessage")).toContainText("Classes cleared");
});

test("a file chosen from a job that is then deleted is not submitted", async ({ page }) => {
  const models = { "initial_model.mrc": "", "run_it010_class001.mrc": "" };
  const server = await serveProjects(page, { Models: {
    "Extract/job005": { files: { "particles.star": "" } },
    "InitialModel/job008": { files: models },
    "InitialModel/job009": { files: models },
  } });
  await connect(page);
  await page.locator("#projectSelect").selectOption({ label: "Models" });
  await page.locator("#stepSelect").selectOption("refine3d");
  await page.locator("#input-reference").selectOption("InitialModel/job008/run_it010_class001.mrc");
  await page.getByRole("button", { name: "View InitialModel/job008", exact: true }).click();
  server.projectRead = () => "fail";
  await page.locator("#deleteJob").click();
  await page.locator("#confirmDialog").getByRole("button", { name: "Delete job", exact: true }).click();
  await expect(page.locator("#statusText")).toContainText("Project refresh failed");
  await expect(page.locator("#input-reference")).toHaveValue("InitialModel/job009/initial_model.mrc");
  await page.locator("#runButton").click();
  await expect.poll(server.submitted).toMatchObject([{ inputs: { reference: "InitialModel/job009/initial_model.mrc" } }]);
});

for (const [problem, reason, job] of [
  ["a failed job", "this 2D classification has not finished successfully", { status: "failed", files: classification(100) }],
  ["an iteration without its particle file", "the job has no particle file for this iteration", { files: { ...classification(75), ...classification(100, { particles: false }) } }],
]) {
  test(`class averages of ${problem} are view only`, async ({ page }) => {
    await serveProjects(page, { Mixed: { "Class2D/job006": { files: classification(200) }, "Class2D/job007": job } });
    await connect(page);
    await page.locator("#projectSelect").selectOption({ label: "Mixed" });
    await openOutput(page, "Class2D/job007", "run_it100_classes.mrcs");
    await expect(page.locator("#classGrid img")).toHaveCount(4);
    await expect(page.locator("#classGrid button")).toHaveCount(0);
    await expect(page.locator("#classSummary")).toHaveText(`View only: ${reason}.`);
    await openOutput(page, "Class2D/job006", "run_it200_classes.mrcs");
    await expect(page.locator("#classGrid button[data-class]")).toHaveCount(4);
  });
}

test("the average of a single class can be chosen and selected", async ({ page }) => {
  test.setTimeout(120000);
  await connect(page);
  await createProject(page, "One class");
  await loadExample(page);
  for (const command of ["import", "motioncorr", "ctffind", "autopick", "extract"]) await run(page, command);
  await page.locator("#stepSelect").selectOption("class2d");
  await page.locator("#stepSettings > summary").click();
  await page.locator("#option-nrClasses").fill("1");
  await run(page, "class2d");
  await expect(page.locator("#imageLabel")).toContainText("_classes.mrcs · 1 image of 32 × 32");
  await page.locator('#classGrid button[data-class="1"]').click();
  await page.locator("#stepSelect").selectOption("select");
  await expect(page.locator("#option-classes")).toHaveValue("1");
  await expect(page.locator("#input-particles")).toHaveValue(/^Class2D\/job006\/run_it\d{3}_data\.star$/);
  await run(page, "select");
  await expect(page.locator('#resultList [data-stage="Select/job007/particles.star"]')).toHaveCount(1);
});

for (const [first, directory, name, view] of [
  ["class averages", "Class2D/job006", "run_it200_classes.mrcs", "classes"],
  ["an FSC curve", "PostProcess/job011", "postprocess.star", "fsc"],
]) {
  test(`opening ${first} first registers the viewer, and a map can follow`, async ({ page }) => {
    await serveProjects(page, { Existing: {
      "Class2D/job006": { files: classification(200) },
      "InitialModel/job008": { files: { "initial_model.mrc": mapFile(16) } },
      "PostProcess/job011": { files: { "postprocess.star": FSC_STAR } },
    } });
    await connect(page);
    await page.locator("#projectSelect").selectOption({ label: "Existing" });
    await openOutput(page, directory, name);
    await expect(page.locator("#imageLabel")).toContainText(name);
    await expect.poll(async () => (await dispatch(page, "viewers.list")).map(({ id }) => id)).toEqual(["main"]);
    expect((await dispatch(page, "viewers.state", { viewerId: "main" })).tabs).toMatchObject([{ id: view, active: true }]);
    await openOutput(page, "InitialModel/job008", "initial_model.mrc");
    await expect(page.locator("#imageLabel")).toContainText("initial_model.mrc · 16 × 16 × 16", { timeout: STEP_TIMEOUT });
    const canvas = await dispatch(page, "viewers.canvas", { viewerId: "main" });
    expect(canvas.width).toBeGreaterThan(100);
    expect(canvas.height).toBeGreaterThan(100);
  });
}

test("the next image retries a viewer that could not start", async ({ page }) => {
  await page.addInitScript(() => {
    window.graphicsBlocked = true;
    const original = HTMLCanvasElement.prototype.getContext;
    HTMLCanvasElement.prototype.getContext = function (kind, ...rest) {
      return window.graphicsBlocked && kind !== "2d" ? null : original.call(this, kind, ...rest);
    };
  });
  await serveProjects(page, { Existing: {
    "InitialModel/job008": { files: { "initial_model.mrc": mapFile(16) } },
  } });
  await connect(page);
  await page.locator("#projectSelect").selectOption({ label: "Existing" });
  await openOutput(page, "InitialModel/job008", "initial_model.mrc");
  await expect(page.locator("#viewerError")).toContainText("Cannot show InitialModel/job008/initial_model.mrc");
  expect(await dispatch(page, "viewers.list")).toEqual([]);
  await page.evaluate(() => { window.graphicsBlocked = false; });
  await openOutput(page, "InitialModel/job008", "initial_model.mrc");
  await expect(page.locator("#imageLabel")).toContainText("initial_model.mrc · 16 × 16 × 16", { timeout: STEP_TIMEOUT });
  expect(await dispatch(page, "viewers.volumes", { viewerId: "main" })).toHaveLength(1);
});

for (const [shown, directory, name, view] of [
  ["class averages", "Class2D/job006", "run_it200_classes.mrcs", "#classView"],
  ["an FSC curve", "PostProcess/job011", "postprocess.star", "#fscView"],
  ["a view opened before", null, "Classes", "#classView"],
  ["the empty image view", null, "Image", "#emptyState"],
]) {
  test(`showing ${shown} clears an earlier display error`, async ({ page }) => {
    await serveProjects(page, { Existing: {
      "Class2D/job006": { files: classification(200) },
      "InitialModel/job008": { files: { "initial_model.mrc": "not an MRC file" } },
      "PostProcess/job011": { files: { "postprocess.star": FSC_STAR } },
    } });
    await connect(page);
    await page.locator("#projectSelect").selectOption({ label: "Existing" });
    if (!directory) await openOutput(page, "Class2D/job006", "run_it200_classes.mrcs");
    await openOutput(page, "InitialModel/job008", "initial_model.mrc");
    await expect(page.locator("#viewerError")).toContainText("Cannot show InitialModel/job008/initial_model.mrc");
    if (directory) await openOutput(page, directory, name);
    else await page.locator("nd-viewer-toolbar").getByRole("button", { name, exact: true }).click();
    await expect(page.locator(view)).toBeVisible();
    await expect(page.locator("#viewerError")).toBeHidden();
  });
}

for (const view of ["Image", "Classes"]) {
  test(`an image an agent loads from the ${view} view is shown under its own name`, async ({ page }) => {
    await holdImages(page);
    await serveProjects(page, { Existing: {
      "Class2D/job006": { files: classification(200) },
      "InitialModel/job008": { files: { "initial_model.mrc": mapFile(16) } },
    } });
    await connect(page);
    await page.locator("#projectSelect").selectOption({ label: "Existing" });
    await openOutput(page, "InitialModel/job008", "initial_model.mrc");
    await expect(page.locator("#imageLabel")).toContainText("initial_model.mrc", { timeout: STEP_TIMEOUT });
    if (view === "Classes") {
      await openOutput(page, "Class2D/job006", "run_it200_classes.mrcs");
      await expect(page.locator("#classView")).toBeVisible();
    }
    await loadAgentImage(page);
    expect(await shownVolumes(page)).toEqual(["agent.nii"]);
    await expect(page.locator("#imageLabel")).toHaveText("agent.nii · 12 × 10 × 8");
    await expect(page.locator("#gl1")).toBeVisible();
    await expect(page.locator("#classView")).toBeHidden();
    const { tabs } = await dispatch(page, "viewers.state", { viewerId: "main" });
    expect(tabs.filter(({ active }) => active)).toEqual([{ id: "image", label: "Image", active: true }]);

    // A map whose request ends while NiiVue decodes it gives the agent's image back.
    await page.evaluate(() => { window.holdImage = true; });
    await openOutput(page, "InitialModel/job008", "initial_model.mrc");
    await page.waitForFunction(() => window.releaseImage);
    await page.locator("#computeConnection").getByRole("button", { name: "Disconnect", exact: true }).click();
    await releaseImage(page);
    expect(await shownVolumes(page)).toEqual(["agent.nii"]);
    await expect(page.locator("#imageLabel")).toHaveText("agent.nii · 12 × 10 × 8");
  });
}

test("an image restored over one an agent loaded is shown under its own name", async ({ page }) => {
  await holdImages(page);
  await serveProjects(page, { Existing: { "InitialModel/job008": { files: { "initial_model.mrc": mapFile(16), "run_it010_class001.mrc": mapFile(8) } } } });
  await connect(page);
  await page.locator("#projectSelect").selectOption({ label: "Existing" });
  await openOutput(page, "InitialModel/job008", "initial_model.mrc");
  await expect(page.locator("#imageLabel")).toContainText("initial_model.mrc · 16 × 16 × 16", { timeout: STEP_TIMEOUT });
  await page.evaluate(() => { window.holdImage = true; });
  await openOutput(page, "InitialModel/job008", "run_it010_class001.mrc");
  await page.waitForFunction(() => window.releaseImage);
  await page.locator("#computeConnection").getByRole("button", { name: "Disconnect", exact: true }).click();
  // The abandoned map gives the first one back, which is held in turn.
  await page.evaluate(() => { window.holdImage = true; });
  await releaseImage(page);
  await page.waitForFunction(() => window.releaseImage);
  await loadAgentImage(page);
  await expect(page.locator("#imageLabel")).toHaveText("agent.nii · 12 × 10 × 8");
  await releaseImage(page);
  expect(await shownVolumes(page)).toEqual(["InitialModel_job008_initial_model.mrc.nii"]);
  await expect(page.locator("#imageLabel")).toContainText("initial_model.mrc · 16 × 16 × 16");
});

for (const [what, movies, large, shown] of [
  ["its first micrograph, wherever the movies were", ["20170629_00030_frameImage", "20170629_00031_frameImage"], [], "20170629_00030_frameImage"],
  ["a micrograph and not the gain, which sorts first", ["Grid1_it001_A"], [], "Grid1_it001_A"],
  ["the next micrograph when the first is too large to open", ["X", "Y"], ["X"], "Y"],
]) {
  test(`a finished motion correction shows ${what}`, async ({ page }) => {
    // RELION repeats the movie's own path under the job.
    const path = name => `Import/job001/data/${name}`;
    const micrograph = writeMrc({ nx: 16, ny: 12, nz: 1, data: Float32Array.from({ length: 192 }, (_, index) => index % 7) });
    const files = { "gain.mrc": mapFile(8), "corrected_micrographs.star": "" };
    for (const name of movies) Object.assign(files, { [path(`${name}_PS.mrc`)]: mapFile(8), [path(`${name}.mrc`)]: micrograph, [path(`${name}.star`)]: "" });
    const server = await serveProjects(page, { Real: { "MotionCorr/job002": { status: "running", files, large: large.map(name => path(`${name}.mrc`)) } } });
    await connect(page);
    await page.locator("#projectSelect").selectOption({ label: "Real" });
    await expect(page.locator("#cancelButton")).toBeVisible();
    server.finish("MotionCorr/job002");
    await expect(page.locator("#imageLabel")).toContainText(`MotionCorr/job002/${path(shown)}.mrc · 16 × 12`, { timeout: STEP_TIMEOUT });
  });
}

test("a step whose input file is gone fails, and runs again once the input is rebuilt", async ({ page }) => {
  test.setTimeout(120000);
  await connect(page);
  const project = await createProject(page, "Failure and retry");
  await loadExample(page);
  await run(page, "import");
  await run(page, "motioncorr");
  const movies = join(projectDir(project), "MotionCorr/job002/Import/job001/data");
  for (const name of readdirSync(movies).filter(name => name.endsWith(".mrc"))) rmSync(join(movies, name));

  await run(page, "ctffind", "failed");
  await expect(page.locator("#statusText")).toHaveClass(/error/);
  expect((await page.locator("#statusText").textContent()).length).toBeLessThanOrEqual(90);
  await expect(page.locator("#technicalLog")).toContainText("which does not exist");
  await expect(page.locator("#technicalLog")).not.toHaveClass(/collapsed/);
  await expect(page.locator("#jobList")).toContainText("CtfFind/job003 · failed");

  // The failed job's inputs belong to MotionCorr/job002, which a job now depends on.
  await page.locator('#jobList [aria-label="View MotionCorr/job002"]').click();
  await page.locator("#deleteJob").click();
  await page.locator("#confirmDialog").getByRole("button", { name: "Delete job" }).click();
  await expect(page.locator("#statusText")).toContainText("cannot be deleted");

  await run(page, "motioncorr");
  await page.locator("#stepSelect").selectOption("ctffind");
  await expect(page.locator("#input-micrographs")).toHaveValue("MotionCorr/job004/corrected_micrographs.star");
  await run(page, "ctffind");
  await expect(page.locator("#jobList")).toContainText("CtfFind/job005 · succeeded");

  await page.locator('#jobList [aria-label="View CtfFind/job003"]').click();
  await page.locator("#deleteJob").click();
  await page.locator("#confirmDialog").getByRole("button", { name: "Delete job" }).click();
  await expect(page.locator("#jobList")).not.toContainText("CtfFind/job003");

  await page.locator("#deleteProject").click();
  await page.locator("#confirmDialog").getByRole("button", { name: "Delete project" }).click();
  await expect(page.locator("#projectSelect option", { hasText: "Failure and retry" })).toHaveCount(0);
});

test("the footer × cancels a running step", async ({ page }) => {
  test.setTimeout(120000);
  await connect(page);
  await createProject(page, "Cancellation");
  await loadExample(page);
  await run(page, "import");
  await page.locator("#stepSelect").selectOption("motioncorr");
  await page.locator("#runButton").click();
  await expect(page.locator("#cancelButton")).toBeVisible();
  await expect(page.locator("select[data-neurodesk-example]")).toBeDisabled();
  await page.locator("#cancelButton").click();
  await expect(page.locator("#statusText")).toContainText("Motion correction cancelled", { timeout: STEP_TIMEOUT });
  await expect(page.locator("#cancelButton")).toBeHidden();
  await expect(page.locator("#jobList")).toContainText("MotionCorr/job002 · cancelled");
  await expect(page.locator("#runButton")).toBeEnabled();
});

test("a second Run click while the step is being submitted sends nothing", async ({ page }) => {
  test.setTimeout(120000);
  await connect(page);
  await createProject(page, "Double click");
  await loadExample(page);
  let submissions = 0;
  let release;
  const held = new Promise(resolve => { release = resolve; });
  await page.route(`${COMPUTE_URL}/api/v1/jobs`, async route => {
    if (route.request().method() !== "POST") return route.fallback();
    submissions += 1;
    await held;
    await route.fallback();
  });
  await page.locator("#stepSelect").selectOption("import");
  await page.locator("#runButton").evaluate(button => { button.click(); button.click(); });
  await expect(page.locator("#runButton")).toBeDisabled();
  await expect.poll(() => submissions).toBe(1);
  await expect(page.locator("#statusText")).toHaveText("Submitting Import movies…");
  release();
  await expect(page.locator("#statusText")).toContainText("Import movies finished", { timeout: STEP_TIMEOUT });
  expect(submissions).toBe(1);
  await expect(page.locator("#jobList")).not.toContainText("Import/job002");
});

test("a finishing step's late refresh does not reopen Run while the next step is being submitted", async ({ page }) => {
  test.setTimeout(120000);
  await connect(page);
  const projectId = await createProject(page, "Late refresh");
  await loadExample(page);
  // Step A's refreshes: the first (after submitting) passes, the second (after it ends) is held.
  let projectReads = 0;
  let releaseRefresh;
  const refreshHeld = new Promise(resolve => { releaseRefresh = resolve; });
  await page.route(`${COMPUTE_URL}/api/v1/projects/${projectId}`, async route => {
    if (route.request().method() !== "GET") return route.fallback();
    projectReads += 1;
    if (projectReads === 2) await refreshHeld;
    await route.fallback();
  });
  let submissions = 0;
  let releaseSubmit;
  const submitHeld = new Promise(resolve => { releaseSubmit = resolve; });
  await page.route(`${COMPUTE_URL}/api/v1/jobs`, async route => {
    if (route.request().method() !== "POST") return route.fallback();
    submissions += 1;
    if (submissions === 2) await submitHeld;
    await route.fallback();
  });
  await page.locator("#stepSelect").selectOption("import");
  await page.locator("#runButton").click();
  await expect(page.locator("#statusText")).toContainText("Import movies finished", { timeout: STEP_TIMEOUT });
  await expect.poll(() => projectReads).toBe(2);
  // Step B starts while A's handler still waits for its refresh.
  await expect(page.locator("#runButton")).toBeEnabled();
  await page.locator("#runButton").click();
  await expect.poll(() => submissions).toBe(2);
  const refreshed = page.waitForResponse(response => response.url() === `${COMPUTE_URL}/api/v1/projects/${projectId}` && response.request().method() === "GET");
  releaseRefresh();
  await refreshed;
  // Let A's handler run to its end; it must leave B's guard alone.
  await page.evaluate(() => new Promise(resolve => setTimeout(resolve, 300)));
  await expect(page.locator("#runButton")).toBeDisabled();
  releaseSubmit();
  await expect(page.locator("#statusText")).toContainText("Import movies finished", { timeout: STEP_TIMEOUT });
  await expect(page.locator("#runButton")).toBeEnabled({ timeout: STEP_TIMEOUT });
  expect(submissions).toBe(2);
});

for (const refreshFails of [false, true]) {
  test(`an older run's final refresh cannot replace a newer completion (${refreshFails ? "error" : "success"})`, async ({ page }) => {
    test.setTimeout(120000);
    await connect(page);
    const projectId = await createProject(page, "Superseded run refresh");
    await loadExample(page);
    let projectReads = 0;
    let release;
    const held = new Promise(resolve => { release = resolve; });
    await page.route(`${COMPUTE_URL}/api/v1/projects/${projectId}`, async route => {
      if (route.request().method() !== "GET" || ++projectReads !== 2) return route.fallback();
      const response = await route.fetch();
      await held;
      if (refreshFails) return route.fulfill({ status: 400, contentType: "application/json", body: JSON.stringify({ error: { code: "invalid", message: "Obsolete refresh error" } }) });
      await route.fulfill({ response });
    });
    await run(page, "import");
    await expect.poll(() => projectReads).toBe(2);
    await run(page, "import");
    await expect(page.locator("#jobSummary")).toContainText("Import/job002 · succeeded");
    const completed = page.waitForResponse(`${COMPUTE_URL}/api/v1/projects/${projectId}`);
    release();
    await completed;
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    await expect(page.locator("#jobSummary")).toContainText("Import/job002 · succeeded");
    await expect(page.locator("#statusText")).toContainText("Import movies finished");
    await expect(page.locator("#formMessage")).toBeHidden();
  });
}

test("a refresh that sees a just-submitted job leaves following it to the submit", async ({ page }) => {
  test.setTimeout(120000);
  await connect(page);
  const projectId = await createProject(page, "One follower");
  await loadExample(page);
  // Step A's second refresh (after it ends) is held until step B's job exists on the server.
  let projectReads = 0;
  let releaseRefresh;
  const refreshHeld = new Promise(resolve => { releaseRefresh = resolve; });
  await page.route(`${COMPUTE_URL}/api/v1/projects/${projectId}`, async route => {
    if (route.request().method() !== "GET") return route.fallback();
    projectReads += 1;
    if (projectReads === 2) await refreshHeld;
    await route.fallback();
  });
  // Step B is created on the server, but its receipt reaches the page only after that refresh.
  let submissions = 0;
  let releaseReceipt;
  const receiptHeld = new Promise(resolve => { releaseReceipt = resolve; });
  let created;
  const jobCreated = new Promise(resolve => { created = resolve; });
  await page.route(`${COMPUTE_URL}/api/v1/jobs`, async route => {
    if (route.request().method() !== "POST") return route.fallback();
    submissions += 1;
    if (submissions !== 2) return route.fallback();
    const response = await route.fetch();
    created();
    await receiptHeld;
    await route.fulfill({ response });
  });
  let streams = 0;
  page.on("request", request => { if (/\/api\/v1\/jobs\/[^/]+\/events$/.test(request.url())) streams += 1; });
  await page.locator("#stepSelect").selectOption("import");
  await page.locator("#runButton").click();
  await expect(page.locator("#statusText")).toContainText("Import movies finished", { timeout: STEP_TIMEOUT });
  await expect.poll(() => projectReads).toBe(2);
  await page.locator("#runButton").click();
  await jobCreated;
  const refreshed = page.waitForResponse(response => response.url() === `${COMPUTE_URL}/api/v1/projects/${projectId}` && response.request().method() === "GET");
  releaseRefresh();
  await refreshed;
  await page.evaluate(() => new Promise(resolve => setTimeout(resolve, 300)));
  const streamsBeforeReceipt = streams;
  releaseReceipt();
  await expect(page.locator("#statusText")).toContainText("Import movies finished", { timeout: STEP_TIMEOUT });
  await expect(page.locator("#runButton")).toBeEnabled({ timeout: STEP_TIMEOUT });
  // Only the submit handler followed step B, under the step's own label.
  expect(streamsBeforeReceipt).toBe(1);
  expect(streams).toBe(2);
});

test("when both submit responses fail, Run stays disabled until refresh and the message stays", async ({ page }) => {
  await connect(page);
  const projectId = await createProject(page, "Lost receipt no job");
  await loadExample(page);
  const keys = [];
  let releaseRefresh;
  let refreshHeld = false;
  await page.route(`${COMPUTE_URL}/api/v1/jobs`, async route => {
    if (route.request().method() !== "POST") return route.fallback();
    keys.push(route.request().headers()["idempotency-key"]);
    return route.abort("connectionreset");
  });
  await page.route(`${COMPUTE_URL}/api/v1/projects/${projectId}`, async route => {
    if (route.request().method() !== "GET") return route.fallback();
    refreshHeld = true;
    await new Promise(resolve => { releaseRefresh = resolve; });
    await route.fallback();
  });
  await page.locator("#stepSelect").selectOption("import");
  await page.locator("#runButton").click();
  await expect.poll(() => keys.length).toBe(2);
  await expect.poll(() => refreshHeld).toBe(true);
  expect(keys[0]).toBeTruthy();
  expect(keys[1]).toBe(keys[0]);
  await expect(page.locator("#formMessage")).toHaveText("No answer arrived. Check the job list before running this step again.");
  await expect(page.locator("#runButton")).toBeDisabled();

  releaseRefresh();
  await expect(page.locator("#runButton")).toBeEnabled();
  await expect(page.locator("#statusText")).toContainText("Import movies: no answer arrived. Check the job list before running again.");
  await expect(page.locator("#formMessage")).toHaveText("No answer arrived. Check the job list before running this step again.");
  expect(keys.length).toBe(2);
});

test("when both submit responses are lost after the job finishes, it appears in the list and the message stays", async ({ page }) => {
  test.setTimeout(120000);
  await connect(page);
  const projectId = await createProject(page, "Lost receipt finished");
  await loadExample(page);
  const paired = await page.request.post(`${COMPUTE_URL}/api/v1/pair`, { data: { code: COMPUTE_TOKEN } });
  const { token } = await paired.json();
  let submissions = 0;
  await page.route(`${COMPUTE_URL}/api/v1/jobs`, async route => {
    if (route.request().method() !== "POST") return route.fallback();
    submissions += 1;
    await route.fetch();
    return route.abort("connectionreset");
  });
  await page.route(`${COMPUTE_URL}/api/v1/projects/${projectId}`, async route => {
    if (route.request().method() !== "GET") return route.fallback();
    await expect.poll(async () => {
      const response = await page.request.get(`${COMPUTE_URL}/api/v1/projects/${projectId}`, { headers: { Authorization: `Bearer ${token}` } });
      return (await response.json()).jobs[0]?.status;
    }).toBe("succeeded");
    await route.fallback();
  });
  await page.locator("#stepSelect").selectOption("import");
  await page.locator("#runButton").click();
  await expect(page.locator("#jobList")).toContainText("Import/job001 · succeeded", { timeout: STEP_TIMEOUT });
  await expect(page.locator("#formMessage")).toBeVisible();
  await expect(page.locator("#formMessage")).toHaveText("No answer arrived. Check the job list before running this step again.");
  await expect(page.locator("#statusText")).toContainText("no answer arrived");
  await expect(page.locator("#jobSummary")).toBeHidden();
  await expect(page.locator("#runButton")).toBeEnabled();
  expect(submissions).toBe(2);
});

for (const order of ["recovery first", "deletion first"]) {
  test(`an overtaking refresh after a lost answer still waits and follows the active job (${order})`, async ({ page }) => {
    let submissions = 0;
    let streams = 0;
    let projectReads = 0;
    let releaseDelete;
    let deleteHeld = false;
    const reads = [];
    let finishActive;
    const ended = new Promise(resolve => { finishActive = resolve; });
    const project = { id: "0".repeat(31) + "1", name: `Overtaken ${order}` };
    const oldJob = { id: "0".repeat(30) + "63", directory: "Import/job001", command: "import", status: "succeeded", outputs: [{ name: "Import/job001/movies.star", download: true }] };
    const activeJob = { id: "0".repeat(30) + "64", directory: "Import/job002", command: "import", status: "running", outputs: [] };
    let jobs = [oldJob];
    let holdReads = false;
    await page.route(`${COMPUTE_URL}/api/v1/**`, async route => {
      const [kind, key] = new URL(route.request().url()).pathname.replace("/api/v1/", "").split("/").map(decodeURIComponent);
      const method = route.request().method();
      if (kind === "projects" && method === "GET") {
        if (!key) return route.fulfill({ json: { projects: [project] } });
        if (!holdReads) return route.fulfill({ json: { ...project, jobs } });
        projectReads += 1;
        await new Promise(resolve => { reads.push(resolve); });
        return route.fulfill({ json: { ...project, jobs } });
      }
      if (kind === "jobs" && method === "DELETE" && key === oldJob.id) {
        deleteHeld = true;
        await new Promise(resolve => { releaseDelete = resolve; });
        jobs = jobs.filter(job => job.id !== oldJob.id);
        return route.fulfill({ status: 204 });
      }
      if (kind === "jobs" && method === "POST") {
        submissions += 1;
        if (!jobs.some(job => job.id === activeJob.id)) jobs = [...jobs, activeJob];
        holdReads = true;
        return route.abort("connectionreset");
      }
      if (kind === "jobs" && key === oldJob.id) return route.fulfill({ json: oldJob });
      if (kind === "jobs" && key === activeJob.id) {
        if (route.request().url().endsWith("/events")) {
          streams += 1;
          await ended;
          activeJob.status = "succeeded";
          activeJob.outputs = [{ name: "Import/job002/movies.star", download: true }];
          return route.fulfill({ contentType: "text/event-stream", body: `event: done\ndata: ${JSON.stringify(activeJob)}\n\n` });
        }
        return route.fulfill({ json: activeJob });
      }
      return route.fallback();
    });

    await connect(page);
    await page.locator("#projectSelect").selectOption(project.id);
    await loadExample(page);
    await page.getByRole("button", { name: "View Import/job001", exact: true }).click();
    await page.locator("#deleteJob").click();
    await page.locator("#confirmDialog").getByRole("button", { name: "Delete job", exact: true }).click();
    await expect.poll(() => deleteHeld).toBe(true);

    await page.locator("#runButton").click();
    await expect.poll(() => projectReads).toBe(1);
    releaseDelete();
    await expect.poll(() => projectReads).toBe(2);

    if (order === "recovery first") {
      const answered = page.waitForResponse(`${COMPUTE_URL}/api/v1/projects/${project.id}`);
      reads[0]();
      await answered;
      await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
      await expect(page.locator("#runButton")).toBeDisabled();
      expect(streams).toBe(0);
      reads[1]();
    } else {
      const answered = page.waitForResponse(`${COMPUTE_URL}/api/v1/projects/${project.id}`);
      reads[1]();
      await answered;
      await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
      await expect(page.locator("#runButton")).toBeDisabled();
      reads[0]();
    }

    await expect.poll(() => streams).toBe(1);
    await expect(page.locator("#cancelButton")).toBeVisible();
    await expect(page.locator("#runButton")).toBeDisabled();
    await expect(page.locator("#formMessage")).toBeVisible();
    await expect(page.locator("#formMessage")).toHaveText("No answer arrived. Check the job list before running this step again.");

    holdReads = false;
    finishActive();
    await expect(page.locator("#statusText")).toContainText("Import movies (Import/job002) finished", { timeout: STEP_TIMEOUT });
    await expect(page.locator("#runButton")).toBeEnabled();
    expect(streams).toBe(1);
    expect(submissions).toBe(2);
  });
}

test("when the recovery refresh also fails after a lost answer, the message warns the list may be outdated", async ({ page }) => {
  await connect(page);
  const projectId = await createProject(page, "Lost receipt refresh fails");
  await loadExample(page);
  let submissions = 0;
  let projectReads = 0;
  await page.route(`${COMPUTE_URL}/api/v1/jobs`, async route => {
    if (route.request().method() !== "POST") return route.fallback();
    submissions += 1;
    return route.abort("connectionreset");
  });
  await page.route(`${COMPUTE_URL}/api/v1/projects/${projectId}`, async route => {
    if (route.request().method() !== "GET") return route.fallback();
    projectReads += 1;
    return route.abort("connectionreset");
  });
  await page.locator("#stepSelect").selectOption("import");
  await page.locator("#runButton").click();
  await expect(page.locator("#runButton")).toBeEnabled();
  await expect(page.locator("#formMessage")).toBeVisible();
  await expect(page.locator("#formMessage")).toHaveText("No answer arrived and the job list may be outdated. Reconnect before running again.");
  await expect(page.locator("#statusText")).toHaveText("Import movies: no answer arrived; the job list may be outdated. Reconnect first.");
  await expect(page.locator("#statusText")).toHaveClass(/error/);
  expect(submissions).toBe(2);
  expect(projectReads).toBe(1);
});

test("after a lost answer while another window has an active job, Run stays disabled and the message stays", async ({ page }) => {
  let submissions = 0;
  let streams = 0;
  let finish;
  const ended = new Promise(resolve => { finish = resolve; });
  const project = { id: "0".repeat(31) + "1", name: "Lost receipt active" };
  const job = { id: "0".repeat(30) + "64", directory: "Import/job001", command: "import", status: "running", outputs: [] };
  let active = false;
  await page.route(`${COMPUTE_URL}/api/v1/**`, async route => {
    const [kind, key] = new URL(route.request().url()).pathname.replace("/api/v1/", "").split("/").map(decodeURIComponent);
    const method = route.request().method();
    if (kind === "projects" && method === "GET") {
      if (!key) return route.fulfill({ json: { projects: [project] } });
      return route.fulfill({ json: { ...project, jobs: active ? [job] : [] } });
    }
    if (kind === "jobs" && method === "POST") {
      submissions += 1;
      active = true;
      return route.abort("connectionreset");
    }
    if (kind === "jobs" && key === job.id) {
      if (route.request().url().endsWith("/events")) {
        streams += 1;
        await ended;
        job.status = "succeeded";
        job.outputs = [{ name: "Import/job001/movies.star", download: true }];
        return route.fulfill({ contentType: "text/event-stream", body: `event: done\ndata: ${JSON.stringify(job)}\n\n` });
      }
      return route.fulfill({ json: job });
    }
    return route.fallback();
  });
  await connect(page);
  await page.locator("#projectSelect").selectOption(project.id);
  await loadExample(page);
  await page.locator("#runButton").click();
  await expect.poll(() => streams).toBe(1);
  await expect(page.locator("#cancelButton")).toBeVisible();
  await expect(page.locator("#runButton")).toBeDisabled();
  await expect(page.locator("#formMessage")).toHaveText("No answer arrived. Check the job list before running this step again.");
  expect(submissions).toBe(2);

  finish();
  await expect(page.locator("#statusText")).toContainText("Import movies (Import/job001) finished", { timeout: STEP_TIMEOUT });
  await expect(page.locator("#runButton")).toBeEnabled();
  await expect(page.locator("#formMessage")).toHaveText("No answer arrived. Check the job list before running this step again.");
  expect(submissions).toBe(2);
  expect(streams).toBe(1);
});

test("a real 400 refusal stays refused with one POST even when another window finishes a job of the same step", async ({ page }) => {
  test.setTimeout(120000);
  await connect(page);
  const projectId = await createProject(page, "Concurrent 400");
  await loadExample(page);
  const paired = await page.request.post(`${COMPUTE_URL}/api/v1/pair`, { data: { code: COMPUTE_TOKEN } });
  const { token } = await paired.json();
  let submissions = 0;
  await page.route(`${COMPUTE_URL}/api/v1/jobs`, async route => {
    if (route.request().method() !== "POST") return route.fallback();
    submissions += 1;
    // Another window submits and finishes an Import job in the same project while this request is refused.
    const spec = {
      tool: "relion",
      command: "import",
      project: projectId,
      inputs: { movies: { root: "examples", path: "relion-tutorial/Movies", pattern: "*.tiff" } },
      options: { angpix: 0.885, kV: 200, Cs: 1.4 },
    };
    const body = new FormData();
    body.append("spec", new Blob([JSON.stringify(spec)], { type: "application/json" }), "spec.json");
    const other = await fetch(`${COMPUTE_URL}/api/v1/jobs`, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Idempotency-Key": crypto.randomUUID() },
      body,
    });
    expect(other.status).toBe(202);
    await expect.poll(async () => {
      const response = await page.request.get(`${COMPUTE_URL}/api/v1/projects/${projectId}`, { headers: { Authorization: `Bearer ${token}` } });
      return (await response.json()).jobs[0]?.status;
    }).toBe("succeeded");
    await route.fulfill({
      status: 400,
      contentType: "application/json",
      body: JSON.stringify({ error: { code: "invalid-spec", message: "Refused by server" } }),
    });
  });
  await page.locator("#stepSelect").selectOption("import");
  await page.locator("#runButton").click();
  await expect(page.locator("#statusText")).toContainText("Import movies was not accepted: Refused by server");
  await expect(page.locator("#formMessage")).toHaveText("Refused by server");
  await expect(page.locator("#jobSummary")).toBeHidden();
  expect(submissions).toBe(1);
});

test("a project read from before a step ended does not follow that step again", async ({ page }) => {
  test.setTimeout(120000);
  await connect(page);
  const projectId = await createProject(page, "Stale read");
  await loadExample(page);
  // The submit handler's refresh reads the project while the step runs; its answer arrives after the step ended.
  let projectReads = 0;
  let releaseRead;
  const readHeld = new Promise(resolve => { releaseRead = resolve; });
  await page.route(`${COMPUTE_URL}/api/v1/projects/${projectId}`, async route => {
    if (route.request().method() !== "GET") return route.fallback();
    projectReads += 1;
    if (projectReads !== 1) return route.fallback();
    const response = await route.fetch();
    await readHeld;
    await route.fulfill({ response });
  });
  let streams = 0;
  page.on("request", request => { if (/\/api\/v1\/jobs\/[^/]+\/events$/.test(request.url())) streams += 1; });
  await page.locator("#stepSelect").selectOption("import");
  await page.locator("#runButton").click();
  await expect(page.locator("#statusText")).toContainText("Import movies finished", { timeout: STEP_TIMEOUT });
  // Let the follower render the final state before the older snapshot arrives.
  await expect(page.locator("#jobList")).toContainText("Import/job001 · succeeded");
  const previousField = await page.locator("#stepForm > :first-child").elementHandle();
  const lateResponse = page.waitForResponse(response => response.url().startsWith(COMPUTE_URL) && response.request().method() === "GET");
  releaseRead();
  await lateResponse;
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  expect(await previousField.evaluate(field => field.isConnected)).toBe(true);
  expect(streams).toBe(1);
  await expect(page.locator("#jobList")).toContainText("Import/job001 · succeeded");
  await expect(page.locator("#statusText")).not.toContainText("(Import/");
  await expect(page.locator("#runButton")).toBeEnabled();
});

test("job details read before a step ended cannot replace its final details", async ({ page }) => {
  test.setTimeout(120000);
  await connect(page);
  await createProject(page, "Stale job details");
  await loadExample(page);
  let jobReads = 0;
  let releaseRead;
  const readHeld = new Promise(resolve => { releaseRead = resolve; });
  let snapshotReady;
  const snapshotRead = new Promise(resolve => { snapshotReady = resolve; });
  // Queue the stale snapshot before delivering completion, even when the simulator finishes quickly.
  await page.route(`${COMPUTE_URL}/api/v1/jobs/*/events`, async route => {
    await snapshotRead;
    await route.continue();
  });
  await page.route(new RegExp(`${COMPUTE_URL}/api/v1/jobs/[^/]+$`), async route => {
    if (route.request().method() !== "GET") return route.fallback();
    jobReads += 1;
    if (jobReads !== 1) return route.fallback();
    const response = await route.fetch();
    const snapshot = { ...await response.json(), status: "running", outputs: [] };
    snapshotReady();
    await readHeld;
    await route.fulfill({ response, json: snapshot });
  });
  let streams = 0;
  page.on("request", request => { if (/\/api\/v1\/jobs\/[^/]+\/events$/.test(request.url())) streams += 1; });
  await page.locator("#stepSelect").selectOption("import");
  await page.locator("#runButton").click();
  await expect(page.locator("#jobSummary")).toContainText("Import/job001 · succeeded", { timeout: STEP_TIMEOUT });
  await expect(page.locator("#resultList")).toContainText("movies.star");
  const previousField = await page.locator("#stepForm > :first-child").elementHandle();
  const lateResponse = page.waitForResponse(response => response.url().startsWith(COMPUTE_URL) && response.request().method() === "GET");
  releaseRead();
  await lateResponse;
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  expect(await previousField.evaluate(field => field.isConnected)).toBe(true);
  await expect(page.locator("#jobSummary")).toContainText("Import/job001 · succeeded");
  await expect(page.locator("#resultList")).toContainText("movies.star");
  expect(streams).toBe(1);
});

test("tutorial guidance names a missing project only in the footer", async ({ page }) => {
  await connect(page);
  await loadExample(page);
  const status = page.locator("footer#status #statusText");
  await expect(status).toHaveText("24 tutorial movies found on the server · choose or create a project before importing.");
  expect((await status.textContent()).length).toBeLessThanOrEqual(90);
  await expect(page.locator("nd-example-selector [role=status]")).toBeHidden();
  await expect(page.locator("#runButton")).toBeDisabled();
  await createProject(page, "Tutorial guidance");
  await expect(page.locator("#runButton")).toBeEnabled();
  await expect(page.locator("nd-example-selector [role=status]")).toBeHidden();
  await expect(status).not.toContainText("choose or create a project");
});

test("tutorial guidance explains a missing server data root", async ({ page }) => {
  await page.route(`${COMPUTE_URL}/api/v1/info`, async route => {
    const response = await route.fetch();
    await route.fulfill({ response, json: { ...await response.json(), dataRoots: [] } });
  });
  await connect(page);
  await loadExample(page);
  const status = page.locator("footer#status #statusText");
  await expect(status).toHaveText("Fetch movies on the server: neurodesk-compute fetch-example relion-tutorial");
  expect((await status.textContent()).length).toBeLessThanOrEqual(90);
  await expect(page.locator("nd-example-selector [role=status]")).toBeHidden();
});

for (const change of ["clear project", "disconnect"]) {
  test(`tutorial readiness is cleared after ${change}`, async ({ page }) => {
    await connect(page);
    await createProject(page, `Tutorial ${change}`);
    await loadExample(page);
    const status = page.locator("footer#status #statusText");
    await expect(status).toContainText("Ready to import into this project");
    if (change === "clear project") await page.locator("#projectSelect").selectOption("");
    else await page.locator("#computeConnection").getByRole("button", { name: "Disconnect", exact: true }).click();
    await expect(page.locator("#runButton")).toBeDisabled();
    await expect(status).toContainText(change === "clear project" ? "choose or create a project" : "Connect a server");
    expect((await status.textContent()).length).toBeLessThanOrEqual(90);
    await expect(page.locator("nd-example-selector [role=status]")).toBeHidden();
  });
}

test("a tutorial check finishing after disconnect cannot claim server readiness", async ({ page }) => {
  await connect(page);
  await createProject(page, "Disconnect during example");
  let release;
  const held = new Promise(resolve => { release = resolve; });
  let checking = false;
  await page.route(`${COMPUTE_URL}/api/v1/roots/examples/entries*`, async route => {
    const response = await route.fetch();
    checking = true;
    await held;
    await route.fulfill({ response });
  });
  await page.locator("select[data-neurodesk-example]").selectOption(example.id);
  await expect.poll(() => checking).toBe(true);
  await page.locator("#computeConnection").getByRole("button", { name: "Disconnect", exact: true }).click();
  release();
  await waitForExampleReady(page, example.id, { retry: false });
  await expect(page.locator("#statusText")).toContainText("Connect a server");
  await expect(page.locator("#statusText")).not.toContainText("movies found on the server");
  await expect(page.locator("#runButton")).toBeDisabled();
});

test("a project read finishing after clear cannot restore project guidance", async ({ page }) => {
  await connect(page);
  const id = await createProject(page, "Clear during project read");
  await page.locator("#projectSelect").selectOption("");
  let release;
  const held = new Promise(resolve => { release = resolve; });
  let reading = false;
  await page.route(`${COMPUTE_URL}/api/v1/projects/${id}`, async route => {
    const response = await route.fetch();
    reading = true;
    await held;
    await route.fulfill({ response });
  });
  await page.locator("#projectSelect").selectOption(id);
  await expect.poll(() => reading).toBe(true);
  await page.locator("#projectSelect").selectOption("");
  const completed = page.waitForResponse(`${COMPUTE_URL}/api/v1/projects/${id}`);
  release();
  await completed;
  await expect(page.locator("#statusText")).toHaveText("No project selected · choose or create a project");
  await expect(page.locator("#runButton")).toBeDisabled();
});

test("opening an existing project and reconnecting replace the previous guidance", async ({ page }) => {
  await connect(page);
  const id = await createProject(page, "Existing project");
  await page.locator("#projectSelect").selectOption("");
  await page.locator("#projectSelect").selectOption(id);
  await expect(page.locator("#statusText")).toHaveText("Import movies selected · review its inputs");
  await loadExample(page);
  const panel = page.locator("#computeConnection");
  await panel.getByRole("button", { name: "Disconnect", exact: true }).click();
  await expect(page.locator("#statusText")).toContainText("Connect a server");
  await panel.locator('input[type="password"]').fill(COMPUTE_TOKEN);
  await panel.getByRole("button", { name: "Connect", exact: true }).click();
  await expect(page.locator("#statusText")).toHaveText("Tutorial settings ready. Load the example again to check this server’s movies.");
  await expect(page.locator("#runButton")).toBeEnabled();
});

test("changing the movie selection or step withdraws tutorial readiness", async ({ page }) => {
  await connect(page);
  await createProject(page, "Edited tutorial");
  await loadExample(page);
  await page.locator("#input-movies-pattern").fill("missing*.tiff");
  await page.locator("#input-movies-pattern").dispatchEvent("change");
  await expect(page.locator("#statusText")).toHaveText("Import movies selected · review its inputs");
  await loadExample(page);
  await page.locator("#stepSelect").selectOption("motioncorr");
  await expect(page.locator("#statusText")).toHaveText("Motion correction selected · review its inputs");
});

test("tutorial guidance follows the current selection rather than the last edit", async ({ page }) => {
  await connect(page);
  await createProject(page, "State-derived guidance");
  await loadExample(page);
  const pattern = page.locator("#input-movies-pattern");
  await pattern.fill("missing*.tiff");
  await pattern.dispatchEvent("change");
  await pattern.fill("*.tiff");
  await pattern.dispatchEvent("change");
  await expect(page.locator("#statusText")).toContainText("Ready to import into this project");
  await page.locator("#stepSelect").selectOption("motioncorr");
  await page.locator("#stepSelect").selectOption("import");
  await expect(page.locator("#statusText")).toContainText("Ready to import into this project");
});

test("a late project creation error cannot replace disconnected guidance", async ({ page }) => {
  await connect(page);
  await loadExample(page);
  let release;
  const held = new Promise(resolve => { release = resolve; });
  let creating = false;
  await page.route(`${COMPUTE_URL}/api/v1/projects`, async route => {
    if (route.request().method() !== "POST") return route.fallback();
    creating = true;
    await held;
    await route.fulfill({ status: 400, contentType: "application/json", body: JSON.stringify({ error: { code: "invalid", message: "Creation rejected" } }) });
  });
  await page.locator("#projectName").fill("Late creation");
  await page.locator("#createProject").click();
  await expect.poll(() => creating).toBe(true);
  await page.locator("#computeConnection").getByRole("button", { name: "Disconnect", exact: true }).click();
  const completed = page.waitForResponse(response => response.url().endsWith("/projects") && response.request().method() === "POST");
  release();
  await completed;
  await expect(page.locator("#statusText")).toContainText("Connect a server");
  await expect(page.locator("#runButton")).toBeDisabled();
});

test("editing the step supersedes a pending tutorial check", async ({ page }) => {
  await connect(page);
  await createProject(page, "Edit during example");
  let release;
  const held = new Promise(resolve => { release = resolve; });
  let checking = false;
  await page.route(`${COMPUTE_URL}/api/v1/roots/examples/entries*`, async route => {
    const response = await route.fetch();
    checking = true;
    await held;
    await route.fulfill({ response });
  });
  await page.locator("select[data-neurodesk-example]").selectOption(example.id);
  await expect.poll(() => checking).toBe(true);
  await page.locator("#stepSelect").selectOption("motioncorr");
  release();
  await expect(page.locator("nd-example-selector")).toHaveAttribute("data-example-state", "cancelled");
  await expect(page.locator("#stepSelect")).toHaveValue("motioncorr");
  await expect(page.locator("#statusText")).toHaveText("Motion correction selected · review its inputs");
});

test("a setting being typed when the tutorial check ends supersedes the tutorial", async ({ page }) => {
  await connect(page);
  await createProject(page, "Typing during example");
  await page.locator("#stepSelect").selectOption("extract");
  let release;
  const held = new Promise(resolve => { release = resolve; });
  let checking = false;
  await page.route(`${COMPUTE_URL}/api/v1/roots/examples/entries*`, async route => {
    const response = await route.fetch();
    checking = true;
    await held;
    await route.fulfill({ response });
  });
  await page.locator("select[data-neurodesk-example]").selectOption(example.id);
  await expect.poll(() => checking).toBe(true);
  await page.locator("#stepSettings > summary").click();
  await page.locator("#option-extractSize").fill("");
  await page.locator("#option-extractSize").pressSequentially("512");
  release();
  await expect(page.locator("nd-example-selector")).toHaveAttribute("data-example-state", "cancelled");
  await expect(page.locator("#stepSelect")).toHaveValue("extract");
  await expect(page.locator("#option-extractSize")).toHaveValue("512");
  await page.locator("#stepSelect").selectOption("import");
  await expect(page.locator("#option-angpix")).toHaveValue("");
});

test("an unavailable project replaces readiness and keeps Run disabled", async ({ page }) => {
  await connect(page);
  const id = await createProject(page, "Unavailable project");
  await loadExample(page);
  await page.locator("#projectSelect").selectOption("");
  await page.route(`${COMPUTE_URL}/api/v1/projects/${id}`, route => route.fulfill({
    status: 404, contentType: "application/json", body: JSON.stringify({ error: { code: "not_found", message: "Project removed" } }),
  }));
  await page.locator("#projectSelect").selectOption(id);
  await expect(page.locator("#statusText")).toContainText("Project unavailable:");
  await expect(page.locator("#runButton")).toBeDisabled();
});

for (const [change, phase] of [
  ["clear project", "submission"], ["clear project", "running"],
  ["disconnect", "submission"], ["disconnect", "running"],
]) {
  test(`${change} during ${phase} ignores the old job's completion`, async ({ page }) => {
    const errors = [];
    page.on("pageerror", error => errors.push(error.message));
    await connect(page);
    await createProject(page, `Disconnect during ${phase}`);
    await loadExample(page);
    let release;
    const held = new Promise(resolve => { release = resolve; });
    let receipt;
    await page.route(`${COMPUTE_URL}/api/v1/jobs`, async route => {
      if (route.request().method() !== "POST") return route.fallback();
      const response = await route.fetch();
      receipt = await response.json();
      if (phase === "submission") await held;
      await route.fulfill({ response });
    });
    await page.locator("#runButton").click();
    await expect.poll(() => receipt?.id).toBeTruthy();
    if (phase === "running") await expect(page.locator("#cancelButton")).toBeVisible();
    if (change === "clear project") await page.locator("#projectSelect").selectOption("");
    else await page.locator("#computeConnection").getByRole("button", { name: "Disconnect", exact: true }).click();
    release();
    const paired = await page.request.post(`${COMPUTE_URL}/api/v1/pair`, { data: { code: COMPUTE_TOKEN } });
    const { token } = await paired.json();
    await expect.poll(async () => {
      const response = await page.request.get(`${COMPUTE_URL}/api/v1/jobs/${receipt.id}`, { headers: { Authorization: `Bearer ${token}` } });
      return (await response.json()).status;
    }).toBe("succeeded");
    await expect(page.locator("#statusText")).toContainText(change === "disconnect" ? "Connect a server" : "choose or create a project");
    await expect(page.locator("#cancelButton")).toBeHidden();
    await expect(page.locator("#runButton")).toBeDisabled();
    expect(errors).toEqual([]);
  });
}

test("a rejected submission replaces readiness and stops progress", async ({ page }) => {
  await connect(page);
  await createProject(page, "Rejected submission");
  await loadExample(page);
  await page.route(`${COMPUTE_URL}/api/v1/jobs`, route => route.fulfill({
    status: 400, contentType: "application/json", body: JSON.stringify({ error: { code: "invalid_spec", message: "Movies unavailable" } }),
  }));
  await page.locator("#runButton").click();
  await expect(page.locator("#statusText")).toContainText("Import movies was not accepted:");
  await expect(page.locator("#progress")).toHaveAttribute("value", "0");
  await expect(page.locator("#cancelButton")).toBeHidden();
  await expect(page.locator("#runButton")).toBeEnabled();
});

test("a late cancel error cannot replace disconnected guidance", async ({ page }) => {
  test.setTimeout(120000);
  await connect(page);
  await createProject(page, "Disconnect during cancel");
  await loadExample(page);
  // An import can end before the click on a busy machine; motion correction runs longer.
  await run(page, "import");
  await page.locator("#stepSelect").selectOption("motioncorr");
  let release;
  const held = new Promise(resolve => { release = resolve; });
  let cancelling = false;
  await page.route(`${COMPUTE_URL}/api/v1/jobs/*/cancel`, async route => {
    cancelling = true;
    await held;
    await route.fulfill({ status: 400, contentType: "application/json", body: JSON.stringify({ error: { code: "invalid_state", message: "Job already ended" } }) });
  });
  await page.locator("#runButton").click();
  await expect(page.locator("#cancelButton")).toBeVisible();
  await page.locator("#cancelButton").click();
  await expect.poll(() => cancelling).toBe(true);
  await page.locator("#computeConnection").getByRole("button", { name: "Disconnect", exact: true }).click();
  const completed = page.waitForResponse(response => response.url().endsWith("/cancel"));
  release();
  await completed;
  await expect(page.locator("#statusText")).toContainText("Connect a server");
  await expect(page.locator("#cancelButton")).toBeHidden();
});

test("a superseded output error cannot replace the latest view or footer", async ({ page }) => {
  test.setTimeout(120000);
  await connect(page);
  await createProject(page, "Superseded output");
  await loadExample(page);
  await run(page, "import");
  await run(page, "motioncorr");
  await expect(page.locator("#imageLabel")).toContainText("MotionCorr/job002/Import/job001/data/");
  let release;
  const held = new Promise(resolve => { release = resolve; });
  let reads = 0;
  await page.route(`${COMPUTE_URL}/api/v1/jobs/*/outputs/*`, async route => {
    if (++reads !== 1) return route.fallback();
    await held;
    await route.fulfill({ status: 400, contentType: "application/json", body: JSON.stringify({ error: { code: "invalid", message: "Obsolete output error" } }) });
  });
  const view = page.locator('#resultList [data-stage$=".mrc"] .nd-view-btn').first();
  await view.click();
  await expect.poll(() => reads).toBe(1);
  const latest = page.waitForResponse(response => response.url().includes("/outputs/") && response.ok());
  await view.click();
  await latest;
  const obsolete = page.waitForResponse(response => response.status() === 400 && response.url().includes("/outputs/"));
  release();
  await obsolete;
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  await expect(page.locator("#viewerError")).toBeHidden();
  await expect(page.locator("#statusText")).not.toContainText("Obsolete output error");
});

test("output decoding finishing after disconnect cannot replace the view", async ({ page }) => {
  test.setTimeout(120000);
  await connect(page);
  await createProject(page, "Detached decoding");
  await loadExample(page);
  await run(page, "import");
  await run(page, "motioncorr");
  await expect(page.locator("#imageLabel")).toContainText("MotionCorr/job002/Import/job001/data/");
  const previousLabel = await page.locator("#imageLabel").textContent();
  // A stack renders synchronously after decoding, so completion needs no GPU timing assumption.
  const stack = writeMrc({ nx: 2, ny: 2, nz: 2, data: new Float32Array(8), stack: "appended" });
  await page.route(`${COMPUTE_URL}/api/v1/jobs/*/outputs/*`, route => route.fulfill({ body: stack }));
  await page.evaluate(() => {
    const original = File.prototype.arrayBuffer;
    File.prototype.arrayBuffer = async function () {
      File.prototype.arrayBuffer = original;
      const bytes = await original.call(this);
      window.decodingHeld = true;
      await new Promise(resolve => { window.releaseDecoding = resolve; });
      return bytes;
    };
  });
  await page.locator('#resultList [data-stage$=".mrc"] .nd-view-btn').nth(1).click();
  await expect.poll(() => page.evaluate(() => window.decodingHeld)).toBe(true);
  await page.locator("#computeConnection").getByRole("button", { name: "Disconnect", exact: true }).click();
  await page.evaluate(() => window.releaseDecoding());
  // Let the decode continuation and NiiVue's rendering complete before inspecting the view.
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  await expect(page.locator("#imageLabel")).toHaveText(previousLabel);
  await expect(page.locator("#statusText")).toContainText("Connect a server");
});

test("a failed example download can be retried", async ({ page }) => {
  let attempts = 0;
  await page.route(example.files[0].url, route => {
    attempts += 1;
    return attempts === 1 ? route.fulfill({ status: 503, body: "" }) : route.continue();
  });
  await page.goto("/");
  const picker = page.getByRole("combobox", { name: "Input", exact: true });
  await picker.selectOption(example.id);
  await expect(page.locator("[data-neurodesk-examples]")).toHaveAttribute("data-example-state", "error", { timeout: 60000 });
  await selectExample(page, example.id);
  await expect(page.locator("#option-angpix")).toHaveValue("0.885");
  await expect(page.locator("footer#status #statusText")).toHaveText("Tutorial settings ready. Connect a server with its movies; see Standalone for setup.");
  await expect(page.locator("nd-example-selector [role=status]")).toBeHidden();
  await expect(page.locator("#tutorialPreview")).toBeVisible();
  await expect(page.locator("#tutorialPreview")).toContainText("24 movies + gain reference listed (manifest checksums verified)");
  await expect(page.locator("#gl1")).toBeHidden();
  expect(attempts).toBeGreaterThanOrEqual(2);
});


for (const fails of [false, true]) {
  test(`a superseded refresh within one run cannot replace completion (${fails ? "error" : "snapshot"})`, async ({ page }) => {
    await connect(page);
    const id = await createProject(page, "Same-run refresh");
    await loadExample(page);
    let release;
    const held = new Promise(resolve => { release = resolve; });
    let reads = 0;
    await page.route(`${COMPUTE_URL}/api/v1/projects/${id}`, async route => {
      if (route.request().method() !== "GET" || ++reads !== 1) return route.fallback();
      const response = await route.fetch();
      await held;
      if (fails) return route.fulfill({ status: 400, contentType: "application/json", body: JSON.stringify({ error: { code: "invalid", message: "Superseded same-run refresh" } }) });
      await route.fulfill({ response, json: { ...await response.json(), jobs: [] } });
    });
    await run(page, "import");
    await expect(page.locator("#jobSummary")).toContainText("Import/job001 · succeeded");
    const completed = page.waitForResponse(response => response.url() === `${COMPUTE_URL}/api/v1/projects/${id}`);
    release();
    await completed;
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    await expect(page.locator("#statusText")).toContainText("Import movies finished");
    await expect(page.locator("#jobList")).toContainText("Import/job001 · succeeded");
    await expect(page.locator("#resultList")).toContainText("movies.star");
    await expect(page.locator("#formMessage")).toBeHidden();
  });
}

test("an older download error cannot replace a later download status", async ({ page }) => {
  await connect(page);
  await createProject(page, "Ordered downloads");
  await loadExample(page);
  await run(page, "import");
  await expect(page.locator("#resultList")).toContainText("movies.star");
  let release;
  const held = new Promise(resolve => { release = resolve; });
  let reads = 0;
  await page.route(`${COMPUTE_URL}/api/v1/jobs/*/outputs/*`, async route => {
    if (++reads !== 1) return route.fallback();
    await held;
    await route.fulfill({ status: 400, contentType: "application/json", body: JSON.stringify({ error: { code: "invalid", message: "Obsolete download error" } }) });
  });
  const button = page.locator('#resultList [data-stage$="/movies.star"] .nd-download-btn');
  await button.click();
  await expect.poll(() => reads).toBe(1);
  const downloaded = page.waitForEvent("download");
  await button.click();
  await downloaded;
  await expect(page.locator("#statusText")).toContainText("downloaded");
  const completed = page.waitForResponse(response => response.status() === 400 && response.url().includes("/outputs/"));
  release();
  await completed;
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  await expect(page.locator("#statusText")).toContainText("downloaded");
});

test("an output finishing after its job was deleted cannot replace the view", async ({ page }) => {
  await connect(page);
  await createProject(page, "Deleted output");
  await loadExample(page);
  await run(page, "import");
  await run(page, "motioncorr");
  await expect(page.locator("#imageLabel")).toContainText("MotionCorr/job002/Import/job001/data/");
  const label = await page.locator("#imageLabel").textContent();
  let release;
  const held = new Promise(resolve => { release = resolve; });
  let reading = false;
  await page.route(`${COMPUTE_URL}/api/v1/jobs/*/outputs/*`, async route => {
    reading = true;
    await held;
    await route.fulfill({ body: writeMrc({ nx: 2, ny: 2, nz: 2, data: new Float32Array(8), stack: "appended" }) });
  });
  await page.locator('#resultList [data-stage$=".mrc"] .nd-view-btn').nth(1).click();
  await expect.poll(() => reading).toBe(true);
  await page.locator("#deleteJob").click();
  await page.locator("#confirmDialog").getByRole("button", { name: "Delete job", exact: true }).click();
  await expect(page.locator("#jobList")).not.toContainText("MotionCorr/job002");
  const completed = page.waitForResponse(response => response.url().includes("/outputs/"));
  release();
  await completed;
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  await expect(page.locator("#imageLabel")).toHaveText(label);
});

for (const fails of [false, true]) {
  test(`an old project catalogue cannot overwrite project creation (${fails ? "error" : "snapshot"})`, async ({ page }) => {
    const paired = await page.request.post(`${COMPUTE_URL}/api/v1/pair`, { data: { code: COMPUTE_TOKEN } });
    const { token } = await paired.json();
    const created = await page.request.post(`${COMPUTE_URL}/api/v1/projects`, {
      headers: { Authorization: `Bearer ${token}` }, data: { name: "Remembered project" },
    });
    const remembered = await created.json();
    await page.addInitScript(id => localStorage.setItem("cryo-em.project", id), remembered.id);
    let release;
    const held = new Promise(resolve => { release = resolve; });
    let reading = false;
    await page.route(`${COMPUTE_URL}/api/v1/projects`, async route => {
      if (route.request().method() !== "GET" || reading) return route.fallback();
      const response = await route.fetch();
      reading = true;
      await held;
      if (fails) return route.fulfill({ status: 400, contentType: "application/json", body: JSON.stringify({ error: { code: "invalid", message: "Obsolete catalogue error" } }) });
      await route.fulfill({ response });
    });
    await connect(page);
    await expect.poll(() => reading).toBe(true);
    await page.locator("#projectName").fill("Creation after catalogue");
    // Hold creation so the old catalogue arrives while projectSelection is still unchanged.
    let releaseCreation;
    const creationHeld = new Promise(resolve => { releaseCreation = resolve; });
    let creating = false;
    await page.route(`${COMPUTE_URL}/api/v1/projects`, async route => {
      if (route.request().method() !== "POST") return route.fallback();
      creating = true;
      await creationHeld;
      await route.continue();
    });
    await page.locator("#createProject").click();
    await expect.poll(() => creating).toBe(true);
    await page.locator("#stepSelect").selectOption("motioncorr");
    const completed = page.waitForResponse(response => response.url().endsWith("/projects") && response.request().method() === "GET");
    release();
    await completed;
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    await expect(page.locator("#statusText")).toHaveText("No project selected · choose or create a project");
    releaseCreation();
    await expect(page.locator("#projectSelect option:checked")).toHaveText("Creation after catalogue");
  });
}

test("a delayed job deletion preserves a newer job selection", async ({ page }) => {
  await connect(page);
  await createProject(page, "Delete selection");
  await loadExample(page);
  await run(page, "import");
  await run(page, "motioncorr");
  await expect(page.locator("#imageLabel")).toContainText("MotionCorr/job002/Import/job001/data/");
  let release;
  const held = new Promise(resolve => { release = resolve; });
  let deleting = false;
  await page.route(new RegExp(`${COMPUTE_URL}/api/v1/jobs/[^/]+$`), async route => {
    if (route.request().method() !== "DELETE") return route.fallback();
    const response = await route.fetch();
    deleting = true;
    await held;
    await route.fulfill({ response });
  });
  await page.locator("#deleteJob").click();
  await page.locator("#confirmDialog").getByRole("button", { name: "Delete job", exact: true }).click();
  await expect.poll(() => deleting).toBe(true);
  await page.getByRole("button", { name: "View Import/job001", exact: true }).click();
  release();
  await expect(page.locator("#jobList")).not.toContainText("MotionCorr/job002");
  await expect(page.locator("#jobSummary")).toContainText("Import/job001");
  await expect(page.locator("#resultList")).toContainText("movies.star");
});

test("deletion invalidates outputs after leaving and reselecting the deleted job", async ({ page }) => {
  await connect(page);
  await createProject(page, "Reselected deletion");
  await loadExample(page);
  await run(page, "import");
  await run(page, "motioncorr");
  await expect(page.locator("#imageLabel")).toContainText("MotionCorr/job002/Import/job001/data/");
  const label = await page.locator("#imageLabel").textContent();
  let releaseDeletion;
  const deletionHeld = new Promise(resolve => {
    releaseDeletion = resolve;
  });
  let deleting = false;
  await page.route(new RegExp(`${COMPUTE_URL}/api/v1/jobs/[^/]+$`), async route => {
    if (route.request().method() !== "DELETE") return route.fallback();
    const response = await route.fetch();
    deleting = true;
    await deletionHeld;
    await route.fulfill({ response });
  });
  await page.locator("#deleteJob").click();
  await page.locator("#confirmDialog").getByRole("button", { name: "Delete job", exact: true }).click();
  await expect.poll(() => deleting).toBe(true);
  await page.getByRole("button", { name: "View Import/job001", exact: true }).click();
  await page.getByRole("button", { name: "View MotionCorr/job002", exact: true }).click();
  let releaseOutput;
  const outputHeld = new Promise(resolve => {
    releaseOutput = resolve;
  });
  let reading = false;
  await page.route(`${COMPUTE_URL}/api/v1/jobs/*/outputs/*`, async route => {
    reading = true;
    await outputHeld;
    await route.fulfill({ body: writeMrc({ nx: 2, ny: 2, nz: 2, data: new Float32Array(8), stack: "appended" }) });
  });
  await page.locator('#resultList [data-stage$=".mrc"] .nd-view-btn').nth(1).click();
  await expect.poll(() => reading).toBe(true);
  releaseDeletion();
  await expect(page.locator("#jobList")).not.toContainText("MotionCorr/job002");
  const completed = page.waitForResponse(response => response.url().includes("/outputs/"));
  releaseOutput();
  await completed;
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  await expect(page.locator("#imageLabel")).toHaveText(label);
  await expect(page.locator("#classView")).toBeHidden();
});

for (const action of ["deletion", "run"]) {
  test(`a job deletion finishing after a newer ${action} still reconciles the project`, async ({ page }) => {
    await connect(page);
    await createProject(page, "Overlapping deletions");
    await loadExample(page);
    await run(page, "import");
    await run(page, "import");
    await expect(page.locator("#jobSummary")).toContainText("Import/job002");
    let release;
    const held = new Promise(resolve => {
      release = resolve;
    });
    let deleting = false;
    await page.route(new RegExp(`${COMPUTE_URL}/api/v1/jobs/[^/]+$`), async route => {
      if (route.request().method() !== "DELETE" || deleting) return route.fallback();
      deleting = true;
      await held;
      await route.continue();
    });
    await page.locator("#deleteJob").click();
    await page.locator("#confirmDialog").getByRole("button", { name: "Delete job", exact: true }).click();
    await expect.poll(() => deleting).toBe(true);
    if (action === "deletion") {
      await page.getByRole("button", { name: "View Import/job001", exact: true }).click();
      await page.locator("#deleteJob").click();
      await page.locator("#confirmDialog").getByRole("button", { name: "Delete job", exact: true }).click();
      await expect(page.locator("#jobList")).not.toContainText("Import/job001");
    } else {
      await run(page, "import");
      await expect(page.locator("#jobSummary")).toContainText("Import/job003");
    }
    const notice = await page.locator("#statusText").textContent();
    const completed = page.waitForResponse(response => response.request().method() === "DELETE");
    release();
    await completed;
    await expect(page.locator("#jobList")).not.toContainText("Import/job002");
    await expect(page.locator("#statusText")).toHaveText(notice);
  });
}

for (const fails of [false, true]) {
  test(`a superseded project creation cannot replace newer guidance (${fails ? "error" : "success"})`, async ({ page }) => {
    await connect(page);
    let release;
    const held = new Promise(resolve => { release = resolve; });
    let creating = false;
    await page.route(`${COMPUTE_URL}/api/v1/projects`, async route => {
      if (route.request().method() !== "POST" || creating) return route.fallback();
      const response = await route.fetch();
      creating = true;
      await held;
      if (fails) return route.fulfill({ status: 400, contentType: "application/json", body: JSON.stringify({ error: { code: "invalid", message: "Obsolete creation error" } }) });
      await route.fulfill({ response });
    });
    await page.locator("#projectName").fill("Old creation");
    await page.locator("#createProject").click();
    await expect.poll(() => creating).toBe(true);
    let releaseNew;
    const newHeld = new Promise(resolve => { releaseNew = resolve; });
    let newCreating = false;
    await page.route(`${COMPUTE_URL}/api/v1/projects`, async route => {
      if (route.request().method() !== "POST") return route.fallback();
      newCreating = true;
      await newHeld;
      await route.continue();
    });
    await page.locator("#projectName").fill("New creation");
    await page.locator("#createProject").click();
    await expect.poll(() => newCreating).toBe(true);
    const completed = page.waitForResponse(response => response.url().endsWith("/projects") && response.request().method() === "POST");
    release();
    await completed;
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    await expect(page.locator("#statusText")).toHaveText("No project selected · choose or create a project");
    await expect(page.locator("#projectName")).toHaveValue("New creation");
    await expect(page.locator("#projectSelect")).toHaveValue("");
    releaseNew();
    await expect(page.locator("#projectSelect option:checked")).toHaveText("New creation");
  });
}

test("a detached NiiVue decode restores the previously displayed image", async ({ page }) => {
  await page.addInitScript(() => {
    window.volumeResponses = 0;
    const OriginalWorker = window.Worker;
    window.Worker = class extends OriginalWorker {
      constructor(...args) {
        super(...args);
        this.addEventListener("message", event => {
          if (event.data?.volume) window.volumeResponses += 1;
        });
      }
      postMessage(...args) {
        if (window.holdImageCommit && args[0]?.url instanceof File && args[0].url.name.endsWith(".nii")) {
          window.holdImageCommit = false;
          window.imageCommitHeld = true;
          window.releaseImageCommit = () => super.postMessage(...args);
          return;
        }
        return super.postMessage(...args);
      }
    };
  });
  await connect(page);
  await createProject(page, "Detached viewer load");
  await loadExample(page);
  await run(page, "import");
  await run(page, "motioncorr");
  await expect(page.locator("#imageLabel")).toContainText("MotionCorr/job002/Import/job001/data/");
  const before = await page.locator("#gl1").screenshot();
  const responses = await page.evaluate(() => {
    window.holdImageCommit = true;
    return window.volumeResponses;
  });
  await page.route(`${COMPUTE_URL}/api/v1/jobs/*/outputs/*`, route => route.fulfill({
    body: writeMrc({ nx: 2, ny: 2, nz: 1, data: new Float32Array([0, 1, 2, 3]) }),
  }));
  await page.locator('#resultList [data-stage$=".mrc"] .nd-view-btn').nth(1).click();
  await expect.poll(() => page.evaluate(() => window.imageCommitHeld)).toBe(true);
  await page.locator("#computeConnection").getByRole("button", { name: "Disconnect", exact: true }).click();
  await page.evaluate(() => window.releaseImageCommit());
  await expect.poll(() => page.evaluate(() => window.volumeResponses)).toBe(responses + 2);
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  expect(await page.locator("#gl1").screenshot()).toEqual(before);
  await expect(page.locator("#statusText")).toContainText("Connect a server");
});

for (const phase of ["submission refresh", "completion refresh"]) {
  test(`a current ${phase} failure is handled without claiming submission failed`, async ({ page }) => {
    const errors = [];
    page.on("pageerror", error => errors.push(error.message));
    await connect(page);
    const id = await createProject(page, "Refresh error handling");
    await loadExample(page);
    let reads = 0;
    const failedRead = phase === "submission refresh" ? 1 : 2;
    await page.route(`${COMPUTE_URL}/api/v1/projects/${id}`, route => {
      if (route.request().method() !== "GET" || ++reads !== failedRead) return route.fallback();
      return route.fulfill({ status: 400, contentType: "application/json", body: JSON.stringify({ error: { code: "invalid", message: "Project refresh unavailable" } }) });
    });
    await page.locator("#runButton").click();
    await expect(page.locator("#cancelButton")).toBeHidden({ timeout: STEP_TIMEOUT });
    await expect(page.locator("#statusText")).toContainText(phase === "submission refresh" ? "Import movies finished" : "Project refresh failed:", { timeout: STEP_TIMEOUT });
    await expect(page.locator("#statusText")).not.toContainText("was not accepted");
    await expect(page.locator("#formMessage")).toBeHidden();
    expect(errors).toEqual([]);
  });
}

for (const fails of [false, true]) {
  test(`a download finishing after a step edit preserves current guidance (${fails ? "error" : "success"})`, async ({ page }) => {
    await connect(page);
    await createProject(page, "Download guidance");
    await loadExample(page);
    await run(page, "import");
    await expect(page.locator("#resultList")).toContainText("movies.star");
    let release;
    const held = new Promise(resolve => { release = resolve; });
    let reading = false;
    await page.route(`${COMPUTE_URL}/api/v1/jobs/*/outputs/*`, async route => {
      const response = await route.fetch();
      reading = true;
      await held;
      if (fails) return route.fulfill({ status: 400, contentType: "application/json", body: JSON.stringify({ error: { code: "invalid", message: "Download from before the edit" } }) });
      await route.fulfill({ response });
    });
    await page.locator('#resultList [data-stage$="/movies.star"] .nd-download-btn').click();
    await expect.poll(() => reading).toBe(true);
    await page.locator("#stepSelect").selectOption("motioncorr");
    const completed = page.waitForResponse(response => response.url().includes("/outputs/"));
    const downloaded = fails ? null : page.waitForEvent("download");
    release();
    await completed;
    if (downloaded) await downloaded;
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    await expect(page.locator("#statusText")).toHaveText("Motion correction selected · review its inputs");
  });
}

test("a pending output cannot override a newer toolbar view selection", async ({ page }) => {
  await connect(page);
  await createProject(page, "View selection currency");
  await loadExample(page);
  await run(page, "import");
  await run(page, "motioncorr");
  await expect(page.locator("#imageLabel")).toContainText("MotionCorr/job002/Import/job001/data/");
  let release;
  const held = new Promise(resolve => { release = resolve; });
  let reads = 0;
  await page.route(`${COMPUTE_URL}/api/v1/jobs/*/outputs/*`, async route => {
    const reading = ++reads;
    if (reading === 2) await held;
    await route.fulfill({ body: writeMrc({ nx: 2, ny: 2, nz: reading === 1 ? 2 : 1, data: new Float32Array(reading === 1 ? 8 : 4), stack: reading === 1 && "appended" }) });
  });
  const view = page.locator('#resultList [data-stage$=".mrc"] .nd-view-btn').first();
  await view.click();
  await expect(page.locator("#classView")).toBeVisible();
  await page.locator("nd-viewer-toolbar").getByRole("button", { name: "Image", exact: true }).click();
  await view.click();
  await expect.poll(() => reads).toBe(2);
  await page.locator("nd-viewer-toolbar").getByRole("button", { name: "Classes", exact: true }).click();
  const completed = page.waitForResponse(response => response.url().includes("/outputs/"));
  release();
  await completed;
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  await expect(page.locator("#classView")).toBeVisible();
  await expect(page.locator("#gl1")).toBeHidden();
});

test("browser preview examples load map, particles, FSC, and micrograph without a compute server", async ({ page }) => {
  test.setTimeout(120000);
  await page.goto("/");
  const picker = page.locator("select[data-neurodesk-example]");
  await selectExample(page, "empiar10204-preview");
  await expect(page.locator("#imageLabel")).toContainText("emd2984_betagal_D2_64.mrc");
  await page.locator("nd-viewer-toolbar").getByRole("button", { name: "Classes", exact: true }).click();
  await expect(page.locator("#classView")).toBeVisible();
  await expect(page.locator("#classView img")).toHaveCount(16);
  await page.locator("nd-viewer-toolbar").getByRole("button", { name: "FSC", exact: true }).click();
  await expect(page.locator("#fscView")).toBeVisible();
  await expect(page.locator("#fscView svg.nd-chart")).toBeVisible();
  await expect(page.locator("#fscView svg.nd-chart")).toHaveAttribute("aria-label", /Fourier shell correlation/);

  await selectExample(page, "empiar10204-micrograph");
  await expect(page.locator("#imageLabel")).toContainText("empiar10204_00001_micrograph_bin6.mrc");
});

test("cancelling browser preview mid-viewer decode leaves FSC and Classes unmutated", async ({ page }) => {
  test.setTimeout(120000);
  await page.addInitScript(() => {
    window.holdImageCommit = true;
    const OriginalWorker = window.Worker;
    window.Worker = class extends OriginalWorker {
      postMessage(...args) {
        if (window.holdImageCommit && args[0]?.url instanceof File && args[0].url.name.endsWith(".nii")) {
          window.holdImageCommit = false;
          window.imageCommitHeld = true;
          window.releaseImageCommit = () => super.postMessage(...args);
          return;
        }
        return super.postMessage(...args);
      }
    };
  });
  await page.goto("/");
  await page.locator("select[data-neurodesk-example]").selectOption("empiar10204-preview");
  await expect.poll(() => page.evaluate(() => Boolean(window.imageCommitHeld)), { timeout: 90000 }).toBe(true);
  await page.getByRole("button", { name: "Cancel example download", exact: true }).click();
  await expect(page.locator("[data-neurodesk-examples]")).toHaveAttribute("data-example-state", "cancelled");
  await page.evaluate(() => window.releaseImageCommit());
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  await expect(page.locator("#classGrid > *")).toHaveCount(0);
  await expect(page.locator("#fscChart svg")).toHaveCount(0);
});

test("choosing a data-root gain file while disconnected explains connecting without error", async ({ page }) => {
  const errors = [];
  page.on("pageerror", error => errors.push(error.message));
  await page.goto("/");
  await page.locator("#stepSelect").selectOption("motioncorr");
  await page.locator("#input-gain").selectOption("@dataFile");
  expect(errors).toEqual([]);
  await expect(page.locator("#input-gain-file-root")).toBeVisible();
  await expect(page.locator("#stepForm .nd-file-info")).toContainText(/connect/i);

  await connectServer(page);
  await expect(page.locator("#input-gain-file-root")).toHaveValue("examples");
  await expect(page.locator("#stepForm .nd-scroll-list")).toContainText("relion-tutorial/");
});

test("changing the gain menu by keyboard keeps focus across form redraws", async ({ page }) => {
  const errors = [];
  page.on("pageerror", error => errors.push(error.message));
  await page.goto("/");
  await page.locator("#stepSelect").selectOption("motioncorr");
  const gain = page.locator("#input-gain");
  await gain.focus();
  await expect(gain).toHaveValue("");
  await page.keyboard.press("ArrowDown");
  await expect(gain).toHaveValue("@dataFile");
  await expect(gain).toBeFocused();
  await page.keyboard.press("ArrowDown");
  await expect(gain).toHaveValue("@part");
  await expect(gain).toBeFocused();
  expect(errors).toEqual([]);
});

test("step form message clears on project switch, tutorial load, and page MRC drop", async ({ page }) => {
  await connect(page);
  await createProject(page, "First");
  await createProject(page, "Second");
  await page.locator("#stepSelect").selectOption("import");
  await page.locator("#runButton").click();
  await expect(page.locator("#formMessage")).toBeVisible();

  await page.locator("#projectSelect").selectOption({ label: "First" });
  await expect(page.locator("#runButton")).toBeEnabled();
  await expect(page.locator("#formMessage")).toBeHidden();

  await page.locator("#runButton").click();
  await expect(page.locator("#formMessage")).toBeVisible();
  await loadExample(page);
  await expect(page.locator("#formMessage")).toBeHidden();

  await page.locator("#option-angpix").fill("");
  await page.locator("#option-angpix").blur();
  await page.locator("#runButton").click();
  await expect(page.locator("#formMessage")).toBeVisible();

  const bytes = [...writeMrc({ nx: 4, ny: 4, nz: 1, data: new Float32Array(16).fill(1) })];
  await page.evaluate(raw => {
    const transfer = new DataTransfer();
    transfer.items.add(new File([new Uint8Array(raw)], "dropped_gain.mrc", { type: "application/octet-stream" }));
    window.dispatchEvent(new DragEvent("drop", { bubbles: true, cancelable: true, dataTransfer: transfer }));
  }, bytes);
  await expect(page.locator("#stepSelect")).toHaveValue("motioncorr");
  await expect(page.locator("#gainPicker")).toContainText("dropped_gain.mrc");
  await expect(page.locator("#formMessage")).toBeHidden();
});

test("changing Resources keeps an unresolved step form error visible", async ({ page }) => {
  await connect(page);
  await createProject(page, "Resources");
  await page.locator("#stepSelect").selectOption("import");
  await page.locator("#runButton").click();
  await expect(page.locator("#formMessage")).toContainText("angpix");

  await page.locator("#stepSettings > summary").click();
  await page.locator("#profileSelect").selectOption("local");
  await expect(page.locator("#formMessage")).toBeVisible();
  await expect(page.locator("#formMessage")).toContainText("angpix");
});

test("a late refusal after switching steps does not appear above the new step or clear its message", async ({ page }) => {
  await serveProjects(page, {
    Two: {
      "Class2D/job006": { files: classification(200) },
      "Class2D/job007": { files: classification(200) },
    },
  });
  let release;
  let posted = 0;
  await page.route(`${COMPUTE_URL}/api/v1/jobs`, async route => {
    if (route.request().method() !== "POST") return route.fallback();
    posted += 1;
    await new Promise(resolve => { release = resolve; });
    await route.fulfill({
      status: 400,
      contentType: "application/json",
      body: JSON.stringify({ error: { code: "invalid-spec", message: "Refused after switch" } }),
    });
  });

  await connect(page);
  await page.locator("#projectSelect").selectOption({ label: "Two" });
  await loadExample(page);

  await page.locator("#runButton").click();
  await expect.poll(() => posted).toBe(1);
  await page.locator("#stepSelect").selectOption("ctffind");
  release();
  await expect(page.locator("#statusText")).toContainText("Import movies was not accepted: Refused after switch");
  await expect(page.locator("#formMessage")).toBeHidden();

  await openOutput(page, "Class2D/job006", "run_it200_classes.mrcs");
  await page.locator('#classGrid button[data-class="2"]').click();
  await page.locator("#stepSelect").selectOption("import");
  await page.locator("#runButton").click();
  await expect.poll(() => posted).toBe(2);
  await page.locator("#stepSelect").selectOption("select");
  await page.locator("#input-particles").selectOption("Class2D/job007/run_it200_data.star");
  await expect(page.locator("#formMessage")).toHaveText("Classes cleared: they were chosen for another particle file.");
  release();
  await expect(page.locator("#statusText")).toContainText("Import movies was not accepted: Refused after switch");
  await expect(page.locator("#formMessage")).toHaveText("Classes cleared: they were chosen for another particle file.");
});

test("a late receipt after switching to Class selection keeps its cleared-classes message", async ({ page }) => {
  await serveProjects(page, {
    Two: {
      "Class2D/job006": { files: classification(200) },
      "Class2D/job007": { files: classification(200) },
    },
  });
  const lateJob = { id: "0".repeat(30) + "99", directory: "Import/job008", command: "import", status: "running", outputs: [] };
  let releaseReceipt;
  let releaseDone;
  let posted = false;
  await page.route(`${COMPUTE_URL}/api/v1/jobs**`, async route => {
    const url = route.request().url();
    if (route.request().method() === "POST" && url.endsWith("/api/v1/jobs")) {
      posted = true;
      await new Promise(resolve => { releaseReceipt = resolve; });
      return route.fulfill({ status: 202, json: { id: lateJob.id, status: "running", position: 0 } });
    }
    if (url.endsWith(`/jobs/${lateJob.id}/events`)) {
      await new Promise(resolve => { releaseDone = resolve; });
      lateJob.status = "succeeded";
      return route.fulfill({ contentType: "text/event-stream", body: `event: done\ndata: ${JSON.stringify(lateJob)}\n\n` });
    }
    if (url.endsWith(`/jobs/${lateJob.id}`)) return route.fulfill({ json: lateJob });
    return route.fallback();
  });

  await connect(page);
  await page.locator("#projectSelect").selectOption({ label: "Two" });
  await loadExample(page);
  await openOutput(page, "Class2D/job006", "run_it200_classes.mrcs");
  await page.locator('#classGrid button[data-class="2"]').click();
  await page.locator("#stepSelect").selectOption("import");
  await page.locator("#runButton").click();
  await expect.poll(() => posted).toBe(true);

  await page.locator("#stepSelect").selectOption("select");
  await page.locator("#input-particles").selectOption("Class2D/job007/run_it200_data.star");
  await expect(page.locator("#formMessage")).toHaveText("Classes cleared: they were chosen for another particle file.");
  releaseReceipt();
  await expect(page.locator("#cancelButton")).toBeVisible();
  await expect(page.locator("#formMessage")).toHaveText("Classes cleared: they were chosen for another particle file.");
  releaseDone();
  await expect(page.locator("#statusText")).toContainText("Import movies finished");
  await expect(page.locator("#formMessage")).toHaveText("Classes cleared: they were chosen for another particle file.");
});

test("typing in the movie file pattern does not cancel a loading example", async ({ page }) => {
  await connect(page);
  await createProject(page, "Pattern typing example");
  let release;
  const held = new Promise(resolve => { release = resolve; });
  let checking = false;
  await page.route(`${COMPUTE_URL}/api/v1/roots/examples/entries*`, async route => {
    const response = await route.fetch();
    if (route.request().url().includes("relion-tutorial")) {
      checking = true;
      await held;
    }
    await route.fulfill({ response });
  });
  await page.locator("select[data-neurodesk-example]").selectOption(example.id);
  await expect.poll(() => checking).toBe(true);
  await page.locator("#input-movies-pattern").pressSequentially("2017");
  await expect(page.locator("nd-example-selector")).toHaveAttribute("data-example-state", "loading");
  release();
  await expect(page.locator("nd-example-selector")).toHaveAttribute("data-example-state", "cancelled");
});

for (const [label, viewport] of [
  ["desktop", { width: 1280, height: 800 }],
  ["phone", { width: 390, height: 844 }],
]) {
  test(`editing the movie file pattern and clicking Run immediately hits the button (${label})`, async ({ page }) => {
    await page.setViewportSize(viewport);
    await connect(page);
    const project = await createProject(page, `Pattern ${label}`);
    await loadExample(page);
    await expect(page.locator("#stepForm .nd-scroll-list button")).toContainText([".. (up)"]);
    await expect(page.locator("#stepForm .nd-file-info")).toContainText("24 of 25 files match");

    let extraListings = 0;
    let releaseListing;
    const holdListing = new Promise(resolve => { releaseListing = resolve; });
    await page.route(`${COMPUTE_URL}/api/v1/roots/examples/entries*`, async route => {
      extraListings += 1;
      await holdListing;
      await route.fallback();
    });

    const pattern = page.locator("#input-movies-pattern");
    await pattern.click();
    await pattern.press("ControlOrMeta+a");
    await pattern.pressSequentially("20170629_00030_frameImage.tiff");

    const button = page.locator("#runButton");
    await button.scrollIntoViewIfNeeded();
    const before = await button.boundingBox();
    expect(before).not.toBeNull();
    const x = before.x + before.width / 2;
    const y = before.y + before.height / 2;
    await page.mouse.move(x, y);
    await page.mouse.down();
    const during = await button.boundingBox();
    await page.mouse.up();
    releaseListing();

    expect(extraListings).toBe(0);
    expect(Math.abs(during.y - before.y)).toBeLessThanOrEqual(1);
    await expect(page.locator("#stepForm .nd-file-info")).toContainText("1 of 25 files match");
    await expect(page.locator("#statusText")).toContainText("Import movies finished", { timeout: STEP_TIMEOUT });
    const movies = readFileSync(join(projectDir(project), "Import/job001/movies.star"), "utf8");
    expect(movies).toContain("Import/job001/data/20170629_00030_frameImage.tiff");
    expect(movies).not.toContain("20170629_00021_frameImage.tiff");
  });
}

test("elapsed time stays visible when the server refuses a step", async ({ page }) => {
  await connect(page);
  await createProject(page, "Refused elapsed");
  await loadExample(page);
  await page.route(`${COMPUTE_URL}/api/v1/jobs`, route => route.fulfill({
    status: 400,
    contentType: "application/json",
    body: JSON.stringify({ error: { code: "invalid-spec", message: "Refused by server" } }),
  }));

  await page.locator("#runButton").click();
  await expect(page.locator("#statusText")).toContainText("Import movies was not accepted: Refused by server");
  await expect(page.locator("#elapsed")).toHaveText(/^\d+:\d\d$/);
  await expect(page.locator("#progress")).toHaveAttribute("value", "0");
  await expect(page.locator("#cancelButton")).toBeHidden();
});

test("Standalone setup steps in the desktop suite have no dead external links", async ({ page }) => {
  await page.goto("/");
  await page.evaluate(() => document.documentElement.setAttribute("data-neurodesk-offline", ""));
  await page.locator(".nd-app-bar:visible").getByRole("button", { name: "Standalone", exact: true }).click();
  const dialog = page.locator("#neurodeskStandaloneDialog");
  await expect(dialog).toBeVisible();
  const compute = dialog.locator("section", { has: page.locator("#standalone-compute") });
  await expect(compute).toContainText(/does not open links/i);
  await expect(compute.locator("a[href]")).toHaveCount(0);
  await expect(compute).toContainText("https://onbunya.rcc.uq.edu.au/");
  await compute.locator("details", { hasText: "Bunya over SSH" }).locator("summary").click();
  await expect(compute).toContainText("https://github.com/UQ-RCC/hpc-docs/blob/main/guides/Bunya-User-Guide.md");
});

for (const [label, viewport] of [
  ["desktop", { width: 1280, height: 800 }],
  ["phone", { width: 390, height: 844 }],
]) {
  test(`loading a folder listing does not move the Run button (${label})`, async ({ page }) => {
    await page.setViewportSize(viewport);
    await connect(page);
    await createProject(page, `Stable list ${label}`);
    await loadExample(page);

    let release;
    let held = 0;
    await page.route(`${COMPUTE_URL}/api/v1/roots/examples/entries*`, async route => {
      held += 1;
      await new Promise(resolve => { release = resolve; });
      await route.fallback();
    });

    await page.locator('#stepForm [role="list"]').getByText(".. (up)", { exact: true }).click();
    await expect.poll(() => held).toBe(1);
    const button = page.locator("#runButton");
    await button.scrollIntoViewIfNeeded();
    const beforeUp = await button.boundingBox();
    expect(beforeUp).not.toBeNull();
    release();
    await expect(page.locator('#stepForm [role="list"]')).toContainText("Movies/");
    const afterUp = await button.boundingBox();
    expect(Math.abs(afterUp.y - beforeUp.y)).toBeLessThanOrEqual(1);

    await page.locator('#stepForm [role="list"]').getByText("Movies/", { exact: true }).click();
    await expect.poll(() => held).toBe(2);
    await button.scrollIntoViewIfNeeded();
    const beforeMovies = await button.boundingBox();
    release();
    await expect(page.locator("#stepForm .nd-file-info")).toContainText("24 of 25 files match");
    const afterMovies = await button.boundingBox();
    expect(Math.abs(afterMovies.y - beforeMovies.y)).toBeLessThanOrEqual(1);
  });
}

test("wildcard patterns with many stars or failed folder listings do not throw or erase the error", async ({ page }) => {
  const errors = [];
  page.on("pageerror", error => errors.push(error.message));
  await connect(page);
  await createProject(page, "Wildcard safety");
  await loadExample(page);
  await expect(page.locator("#stepForm .nd-file-info")).toContainText("24 of 25 files match");

  const pattern = page.locator("#input-movies-pattern");
  await pattern.fill(`${"*a".repeat(30)}*b`);
  await expect(page.locator("#stepForm .nd-file-info")).toContainText("0 of 25 files match");
  await pattern.fill("*".repeat(50000));
  await expect(page.locator("#stepForm .nd-file-info")).toContainText("25 of 25 files match");
  expect(errors).toEqual([]);

  await page.route(`${COMPUTE_URL}/api/v1/roots/examples/entries*`, route => route.fulfill({
    status: 404,
    contentType: "application/json",
    body: JSON.stringify({ error: { code: "not-found", message: "Folder unavailable" } }),
  }));
  await page.locator('#stepForm [role="list"]').getByText(".. (up)", { exact: true }).click();
  await expect(page.locator("#stepForm .nd-file-info")).toContainText("Folder unavailable");
  await pattern.fill("*.mrc");
  await expect(page.locator("#stepForm .nd-file-info")).toContainText("Folder unavailable");
  expect(errors).toEqual([]);
});

/** Minimal real-HTTP single-owner mock server for streaming SSE edge cases (stalled stream, server restart). */
async function startStreamingMockServer(handlers) {
  const { createServer } = await import("node:http");
  const sockets = new Set();
  const projectId = "0".repeat(31) + "9";
  const jobId = "0".repeat(30) + "99";
  const info = {
    service: "neurodesk-compute",
    version: "0.1.20260921",
    protocol: 1,
    auth: "pairing",
    simulated: true,
    runner: "simulate",
    cpu: false,
    gpu: { available: false, name: null },
    tools: [{ id: "relion", version: "5.1.1", image: "vnmd/relion_5.1.1", commands: ["import", "class2d"], gpuRequired: false, gpuOptional: false }],
    limits: { maxUploadBytes: 1024 * 1024, maxFiles: 40, maxDownloadBytes: 1024 * 1024 },
    ownership: "single",
    features: ["projects", "dataRoots"],
    dataRoots: [{ id: "examples", label: "examples" }],
    profiles: [{ name: "local", summary: "0 GPUs, 4 CPUs" }],
  };
  const server = createServer((req, res) => {
    if (!sockets.has(req.socket)) {
      sockets.add(req.socket);
      req.socket.once("close", () => sockets.delete(req.socket));
    }
    res.setHeader("Cache-Control", "no-store");
    if (req.headers.origin) {
      res.setHeader("Access-Control-Allow-Origin", req.headers.origin);
      res.setHeader("Access-Control-Allow-Headers", "Authorization, Content-Type, Idempotency-Key");
      res.setHeader("Access-Control-Allow-Methods", "GET, POST, DELETE, OPTIONS");
      res.setHeader("Access-Control-Allow-Private-Network", "true");
    }
    if (req.method === "OPTIONS") { res.writeHead(204); res.end(); return; }
    const url = new URL(req.url, "http://127.0.0.1");
    if (url.pathname === "/api/v1/pair" && req.method === "POST") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ token: "mock-session", clientId: "single-owner" }));
      return;
    }
    if (url.pathname === "/api/v1/info") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify(req.headers.authorization ? info : { service: info.service, version: info.version, protocol: 1, auth: "pairing" }));
      return;
    }
    if (url.pathname === "/api/v1/projects" && req.method === "GET") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ projects: [{ id: projectId, name: "Live stream test", createdAt: "2026-12-28T00:00:00Z", jobCount: 1 }] }));
      return;
    }
    if (url.pathname === `/api/v1/projects/${projectId}` && req.method === "GET") {
      const jobs = handlers.currentJobs
        ? handlers.currentJobs()
        : (handlers.currentJob() ? [handlers.currentJob()] : []);
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ id: projectId, name: "Live stream test", createdAt: "2026-12-28T00:00:00Z", jobs }));
      return;
    }
    const eventsMatch = /^\/api\/v1\/jobs\/([^/]+)\/events$/.exec(url.pathname);
    if (eventsMatch) return handlers.onEvents(req, res, eventsMatch[1]);
    const cancelMatch = /^\/api\/v1\/jobs\/([^/]+)\/cancel$/.exec(url.pathname);
    if (cancelMatch && req.method === "POST") return handlers.onCancel(req, res, cancelMatch[1]);
    const jobMatch = /^\/api\/v1\/jobs\/([^/]+)$/.exec(url.pathname);
    if (jobMatch && req.method === "GET") return handlers.onJob(req, res, jobMatch[1]);
    res.writeHead(404, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ error: { code: "not-found", message: "Not found" } }));
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  const origin = `http://127.0.0.1:${server.address().port}`;
  return {
    origin,
    projectId,
    jobId,
    close: async () => {
      for (const socket of sockets) socket.destroy();
      await new Promise(resolve => server.close(resolve));
    },
  };
}

test("cancelling a job over a stalled SSE stream settles to cancelled without staying on Cancelling", async ({ page }) => {
  let status = "running";
  const job = () => ({
    id: "0".repeat(30) + "99",
    tool: "relion",
    command: "class2d",
    directory: "Class2D/job001",
    status,
    position: 0,
    progress: 0.65,
    stage: "2D classification: iteration 131 of 200",
    message: null,
    simulated: true,
    createdAt: "2026-12-28T00:00:00Z",
    startedAt: "2026-12-28T00:00:01Z",
    finishedAt: status === "cancelled" ? "2026-12-28T00:00:10Z" : null,
    error: null,
    outputs: [],
    dependsOn: [],
  });
  let sseRes = null;
  const mock = await startStreamingMockServer({
    currentJob: job,
    onEvents(_req, res) {
      sseRes = res;
      res.writeHead(200, { "Content-Type": "text/event-stream", "Connection": "keep-alive" });
      res.write(`event: status\ndata: ${JSON.stringify({ status: "running", position: 0 })}\n\n`);
      res.write(`event: progress\ndata: ${JSON.stringify({ fraction: 0.65, stage: "2D classification: iteration 131 of 200" })}\n\n`);
      // Leave the SSE stream open without ever sending cancelling or done.
    },
    onCancel(_req, res) {
      status = "cancelling";
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify(job()));
    },
    onJob(_req, res) {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify(job()));
    },
  });
  try {
    await page.goto("/");
    const panel = page.locator("#computeConnection");
    await panel.locator('input[type="text"]').fill(mock.origin);
    await panel.locator('input[type="password"]').fill(COMPUTE_TOKEN);
    await panel.getByRole("button", { name: "Connect", exact: true }).click();
    await expect(panel).toHaveAttribute("data-state", "simulated");
    await page.locator("#projectSelect").selectOption(mock.projectId);
    await expect(page.locator("#statusText")).toHaveText("2D classification (Class2D/job001): iteration 131 of 200");
    await expect(page.locator("#cancelButton")).toBeVisible();
    await page.locator("#cancelButton").click();
    await expect(page.locator("#statusText")).toContainText(/cancelling/i);
    // Hold the final cancelled state while injecting a late SSE progress event and a log marker;
    // late progress must leave the cancelling text intact.
    sseRes.write(`event: progress\ndata: ${JSON.stringify({ fraction: 0.66, stage: "2D classification: iteration 132 of 200" })}\n\n`);
    sseRes.write(`event: log\ndata: ${JSON.stringify({ line: "late-progress-marker", level: "info" })}\n\n`);
    await expect(page.locator("#technicalLog")).toContainText("late-progress-marker");
    await expect(page.locator("#statusText")).toContainText(/cancelling/i);
    await expect(page.locator("#statusText")).not.toContainText("iteration 132");
    // Now release the terminal cancelled state and confirm the check settles the job.
    status = "cancelled";
    await expect(page.locator("#statusText")).toContainText("cancelled", { timeout: 10000 });
    await expect(page.locator("#cancelButton")).toBeHidden();
    await expect(page.locator("#jobList")).toContainText("Class2D/job001 · cancelled");
  } finally {
    await mock.close();
  }
});

test("a brief server restart during an active job resumes tracking without manual reconnect or failed refresh", async ({ page }) => {
  let status = "running";
  let downPolls = 0;
  let sseRes = null;
  const job = () => ({
    id: "0".repeat(30) + "99",
    tool: "relion",
    command: "class2d",
    directory: "Class2D/job001",
    status,
    position: 0,
    progress: status === "succeeded" ? 1 : 0.7,
    stage: status === "succeeded" ? "Finished" : "2D classification: iteration 140 of 200",
    message: null,
    simulated: true,
    createdAt: "2026-12-28T00:00:00Z",
    startedAt: "2026-12-28T00:00:01Z",
    finishedAt: status === "succeeded" ? "2026-12-28T00:00:10Z" : null,
    error: null,
    outputs: status === "succeeded" ? [{ name: "Class2D/job001/run.out", bytes: 4, contentType: "text/plain", download: true }] : [],
    dependsOn: [],
  });
  let streamEnded = false;
  const mock = await startStreamingMockServer({
    currentJob: job,
    onEvents(_req, res) {
      sseRes = res;
      res.writeHead(200, { "Content-Type": "text/event-stream", "Connection": "keep-alive" });
      res.write(`event: status\ndata: ${JSON.stringify({ status: "running", position: 0 })}\n\n`);
      res.write(`event: progress\ndata: ${JSON.stringify({ fraction: 0.65, stage: "2D classification: iteration 131 of 200" })}\n\n`);
    },
    onCancel(_req, res) {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify(job()));
    },
    onJob(req, res) {
      if (streamEnded && downPolls < 2) {
        downPolls += 1;
        req.socket.destroy();
        return;
      }
      if (streamEnded && downPolls === 2) {
        downPolls += 1;
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify(job()));
        status = "succeeded";
        return;
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify(job()));
    },
  });
  try {
    await page.goto("/");
    const panel = page.locator("#computeConnection");
    await panel.locator('input[type="text"]').fill(mock.origin);
    await panel.locator('input[type="password"]').fill(COMPUTE_TOKEN);
    await panel.getByRole("button", { name: "Connect", exact: true }).click();
    await expect(panel).toHaveAttribute("data-state", "simulated");
    await page.locator("#projectSelect").selectOption(mock.projectId);
    await expect(page.locator("#statusText")).toHaveText("2D classification (Class2D/job001): iteration 131 of 200");
    // Simulate server stopping mid-job: close stream abruptly without done.
    streamEnded = true;
    sseRes.socket.destroy();
    await expect(page.locator("#statusText")).toContainText("2D classification (Class2D/job001) finished", { timeout: 15000 });
    await expect(page.locator("#statusText")).not.toContainText("Project refresh failed");
    await expect(page.locator("#jobList")).toContainText("Class2D/job001 · succeeded");
    expect(downPolls).toBe(3);
  } finally {
    await mock.close();
  }
});

test("losing contact past the retry window reports unknown job state, disables Run, and resumes when reopened", async ({ page }) => {
  await page.clock.install();
  let status = "running";
  let serverDown = false;
  let sseRes = null;
  let eventConnections = 0;
  let downPolls = 0;
  const job = () => ({
    id: "0".repeat(30) + "99",
    tool: "relion",
    command: "class2d",
    directory: "Class2D/job001",
    status,
    position: 0,
    progress: status === "succeeded" ? 1 : 0.65,
    stage: status === "succeeded" ? "Finished" : "2D classification: iteration 131 of 200",
    message: null,
    simulated: true,
    createdAt: "2026-12-28T00:00:00Z",
    startedAt: "2026-12-28T00:00:01Z",
    finishedAt: status === "succeeded" ? "2026-12-28T00:00:10Z" : null,
    error: null,
    outputs: status === "succeeded" ? [{ name: "Class2D/job001/run.out", bytes: 4, contentType: "text/plain", download: true }] : [],
    dependsOn: [],
  });
  const mock = await startStreamingMockServer({
    currentJob: job,
    onEvents(_req, res) {
      eventConnections += 1;
      sseRes = res;
      res.writeHead(200, { "Content-Type": "text/event-stream", "Connection": "keep-alive" });
      res.write(`event: status\ndata: ${JSON.stringify({ status: "running", position: 0 })}\n\n`);
      res.write(`event: progress\ndata: ${JSON.stringify({ fraction: 0.65, stage: "2D classification: iteration 131 of 200" })}\n\n`);
      if (eventConnections >= 2) {
        status = "succeeded";
        res.write(`event: done\ndata: ${JSON.stringify(job())}\n\n`);
        res.end();
      }
    },
    onCancel(_req, res) {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify(job()));
    },
    onJob(_req, res) {
      if (serverDown) {
        downPolls += 1;
        res.writeHead(503, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: { code: "runner-unavailable", message: "restarting" } }));
        return;
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify(job()));
    },
  });
  try {
    await page.goto("/");
    const panel = page.locator("#computeConnection");
    await panel.locator('input[type="text"]').fill(mock.origin);
    await panel.locator('input[type="password"]').fill(COMPUTE_TOKEN);
    await panel.getByRole("button", { name: "Connect", exact: true }).click();
    await expect(panel).toHaveAttribute("data-state", "simulated");
    await page.locator("#projectSelect").selectOption(mock.projectId);
    await expect(page.locator("#statusText")).toHaveText("2D classification (Class2D/job001): iteration 131 of 200");

    // Server goes away for longer than the 2-minute retry window.
    serverDown = true;
    sseRes.socket.destroy();
    await expect(page.locator("#technicalLog")).toContainText("Lost contact with compute server");

    // Still retrying at 60 s (must not give up at the old 30 s mark).
    await page.clock.fastForward(60000);
    await expect.poll(() => downPolls).toBeGreaterThanOrEqual(2);
    await expect(page.locator("#statusText")).toContainText("iteration 131 of 200");

    // Exhaust the 2-minute window; page must say contact was lost, not that the job failed,
    // and must keep Run disabled until state is known again.
    await page.clock.fastForward(65000);
    await expect(page.locator("#statusText")).toContainText("Lost contact with server; job may still be running. Reconnect or reopen the project.");
    await expect(page.locator("#statusText")).not.toContainText("failed");
    await expect(page.locator("#runButton")).toBeDisabled();

    // Server returns; reopening the project picks the active job back up and settles it.
    serverDown = false;
    await page.locator("#projectSelect").selectOption("");
    await page.locator("#projectSelect").selectOption(mock.projectId);
    await expect(page.locator("#statusText")).toContainText("2D classification (Class2D/job001) finished", { timeout: 10000 });
    await expect(page.locator("#jobList")).toContainText("Class2D/job001 · succeeded");
    await expect(page.locator("#runButton")).toBeEnabled();
  } finally {
    await mock.close();
  }
});

test("a hanging cancel times out and restores the button, and a late cancel failure cannot undo confirmed cancelling", async ({ page }) => {
  await page.clock.install();
  let status = "running";
  let sseRes = null;
  let cancelCount = 0;
  let secondCancelRes = null;
  const job = () => ({
    id: "0".repeat(30) + "99",
    tool: "relion",
    command: "class2d",
    directory: "Class2D/job001",
    status,
    position: 0,
    progress: 0.65,
    stage: "2D classification: iteration 131 of 200",
    message: null,
    simulated: true,
    createdAt: "2026-12-28T00:00:00Z",
    startedAt: "2026-12-28T00:00:01Z",
    finishedAt: status === "cancelled" ? "2026-12-28T00:00:10Z" : null,
    error: null,
    outputs: [],
    dependsOn: [],
  });
  const mock = await startStreamingMockServer({
    currentJob: job,
    onEvents(_req, res) {
      sseRes = res;
      res.writeHead(200, { "Content-Type": "text/event-stream", "Connection": "keep-alive" });
      res.write(`event: status\ndata: ${JSON.stringify({ status: "running", position: 0 })}\n\n`);
      res.write(`event: progress\ndata: ${JSON.stringify({ fraction: 0.65, stage: "2D classification: iteration 131 of 200" })}\n\n`);
    },
    onCancel(_req, res) {
      cancelCount += 1;
      if (cancelCount === 1) {
        // Leave the first POST hanging so the 15 s timeout triggers.
        return;
      }
      // Hold the second POST until after cancelling is confirmed via SSE, then fail it.
      secondCancelRes = res;
    },
    onJob(_req, res) {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify(job()));
    },
  });
  try {
    await page.goto("/");
    const panel = page.locator("#computeConnection");
    await panel.locator('input[type="text"]').fill(mock.origin);
    await panel.locator('input[type="password"]').fill(COMPUTE_TOKEN);
    await panel.getByRole("button", { name: "Connect", exact: true }).click();
    await expect(panel).toHaveAttribute("data-state", "simulated");
    await page.locator("#projectSelect").selectOption(mock.projectId);
    await expect(page.locator("#statusText")).toHaveText("2D classification (Class2D/job001): iteration 131 of 200");

    // 1. First cancel hangs; after 15 s the footer says cancellation was not confirmed,
    // the Cancel button returns, and progress continues.
    await page.locator("#cancelButton").click();
    await expect(page.locator("#cancelButton")).toBeHidden();
    await page.clock.fastForward(15000);
    await expect(page.locator("#statusText")).toContainText(/did not confirm cancellation/i);
    await expect(page.locator("#cancelButton")).toBeVisible();
    sseRes.write(`event: progress\ndata: ${JSON.stringify({ fraction: 0.7, stage: "2D classification: iteration 140 of 200" })}\n\n`);
    await expect(page.locator("#statusText")).toContainText("iteration 140 of 200");

    // 2. Second cancel hangs, server confirms cancelling on the stream, then POST fails late;
    // the late failure must not undo cancelling or re-show the Cancel button.
    await page.locator("#cancelButton").click();
    await expect.poll(() => secondCancelRes !== null).toBe(true);
    status = "cancelling";
    sseRes.write(`event: status\ndata: ${JSON.stringify({ status: "cancelling", position: 0 })}\n\n`);
    await expect(page.locator("#statusText")).toContainText("2D classification (Class2D/job001): cancelling…");
    secondCancelRes.writeHead(500, { "Content-Type": "application/json" });
    secondCancelRes.end(JSON.stringify({ error: { code: "internal", message: "late boom" } }));
    sseRes.write(`event: log\ndata: ${JSON.stringify({ line: "late-cancel-failure-checked", level: "info" })}\n\n`);
    await expect(page.locator("#technicalLog")).toContainText("late-cancel-failure-checked");
    await expect(page.locator("#statusText")).toContainText("2D classification (Class2D/job001): cancelling…");
    await expect(page.locator("#cancelButton")).toBeHidden();

    status = "cancelled";
    sseRes.write(`event: done\ndata: ${JSON.stringify(job())}\n\n`);
    await expect(page.locator("#statusText")).toContainText("cancelled");
  } finally {
    await mock.close();
  }
});

test("401, 404 and other watch errors show their real cause instead of lost contact", async ({ page }) => {
  let mode = "401";
  let jobListed = true;
  let status = "running";
  const job = () => ({
    id: "0".repeat(30) + "99",
    tool: "relion",
    command: "class2d",
    directory: "Class2D/job001",
    status,
    position: 0,
    progress: 0.65,
    stage: "2D classification: iteration 131 of 200",
    message: null,
    simulated: true,
    createdAt: "2026-12-28T00:00:00Z",
    startedAt: "2026-12-28T00:00:01Z",
    finishedAt: status === "succeeded" ? "2026-12-28T00:00:10Z" : null,
    error: null,
    outputs: [],
    dependsOn: [],
  });
  const mock = await startStreamingMockServer({
    currentJob: () => (jobListed ? job() : null),
    onEvents(_req, res) {
      if (mode === "401") {
        res.writeHead(401, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: { code: "unauthorized", message: "token revoked" } }));
        return;
      }
      if (mode === "404") {
        jobListed = false;
        res.writeHead(404, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: { code: "not-found", message: "no such job" } }));
        return;
      }
      status = "succeeded";
      res.writeHead(403, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: { code: "forbidden", message: "origin denied" } }));
    },
    onCancel(_req, res) {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify(job()));
    },
    onJob(_req, res) {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify(job()));
    },
  });
  // Allow project endpoint to return empty jobs list once the 404 job is gone.
  try {
    await page.goto("/");
    const panel = page.locator("#computeConnection");
    await panel.locator('input[type="text"]').fill(mock.origin);
    await panel.locator('input[type="password"]').fill(COMPUTE_TOKEN);
    await panel.getByRole("button", { name: "Connect", exact: true }).click();
    await expect(panel).toHaveAttribute("data-state", "simulated");

    // 401: pairing is no longer valid (not lost contact), Run stays disabled.
    await page.locator("#projectSelect").selectOption(mock.projectId);
    await expect(page.locator("#statusText")).toContainText(/pairing is no longer valid/i);
    await expect(page.locator("#statusText")).not.toContainText(/lost contact/i);
    await expect(page.locator("#runButton")).toBeDisabled();

    // 404: job deleted on server -> refreshes project and Run becomes available.
    mode = "404";
    jobListed = true;
    await page.locator("#projectSelect").selectOption("");
    await page.locator("#projectSelect").selectOption(mock.projectId);
    await expect(page.locator("#statusText")).toContainText("was removed on the server");
    await expect(page.locator("#statusText")).not.toContainText(/lost contact/i);
    await expect(page.locator("#runButton")).toBeEnabled();

    // Other error (403): shows the real message, refreshes project, and Run becomes available.
    mode = "403";
    jobListed = true;
    status = "running";
    await page.locator("#projectSelect").selectOption("");
    await page.locator("#projectSelect").selectOption(mock.projectId);
    await expect(page.locator("#statusText")).toContainText("origin denied");
    await expect(page.locator("#statusText")).not.toContainText(/lost contact/i);
    await expect(page.locator("#runButton")).toBeEnabled();
  } finally {
    await mock.close();
  }
});

test("a permanent 403 or 404 while a job is still running stops auto-following, keeps Run disabled, and re-enables once finished", async ({ page }) => {
  let errorMode = 403;
  let status = "running";
  let eventsCalls = 0;
  let projectCalls = 0;
  const job = () => ({
    id: "0".repeat(30) + "99",
    tool: "relion",
    command: "class2d",
    directory: "Class2D/job001",
    status,
    position: 0,
    progress: status === "succeeded" ? 1 : 0.65,
    stage: status === "succeeded" ? "Finished" : "2D classification: iteration 131 of 200",
    message: null,
    simulated: true,
    createdAt: "2026-12-28T00:00:00Z",
    startedAt: "2026-12-28T00:00:01Z",
    finishedAt: status === "succeeded" ? "2026-12-28T00:00:10Z" : null,
    error: null,
    outputs: status === "succeeded" ? [{ name: "Class2D/job001/run.out", bytes: 4, contentType: "text/plain", download: true }] : [],
    dependsOn: [],
  });
  const mock = await startStreamingMockServer({
    currentJob: () => {
      projectCalls += 1;
      return job();
    },
    onEvents(_req, res) {
      eventsCalls += 1;
      if (errorMode === 403) {
        res.writeHead(403, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: { code: "forbidden", message: "origin denied" } }));
        return;
      }
      if (errorMode === 404) {
        res.writeHead(404, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: { code: "not-found", message: "events route missing" } }));
        return;
      }
      status = "succeeded";
      res.writeHead(200, { "Content-Type": "text/event-stream", "Connection": "keep-alive" });
      res.write(`event: done\ndata: ${JSON.stringify(job())}\n\n`);
      res.end();
    },
    onCancel(_req, res) {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify(job()));
    },
    onJob(_req, res) {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify(job()));
    },
  });
  try {
    await page.goto("/");
    const panel = page.locator("#computeConnection");
    await panel.locator('input[type="text"]').fill(mock.origin);
    await panel.locator('input[type="password"]').fill(COMPUTE_TOKEN);
    await panel.getByRole("button", { name: "Connect", exact: true }).click();
    await expect(panel).toHaveAttribute("data-state", "simulated");

    // 1. Permanent 403 while job is still active: no re-follow loop, Run stays disabled with explanatory title.
    await page.locator("#projectSelect").selectOption(mock.projectId);
    await expect(page.locator("#statusText")).toContainText("origin denied");
    await expect.poll(() => projectCalls).toBeGreaterThanOrEqual(2);
    await page.waitForTimeout(250);
    expect(eventsCalls).toBe(1);
    await expect(page.locator("#runButton")).toBeDisabled();
    await expect(page.locator("#runButton")).toHaveAttribute("title", /still running.*reopen/i);

    // 2. Lasting 404 on /events while project still lists the job as active: no loop, shows real error, Run stays disabled.
    errorMode = 404;
    await page.locator("#projectSelect").selectOption("");
    await page.locator("#projectSelect").selectOption(mock.projectId);
    await expect(page.locator("#statusText")).toContainText("events route missing");
    await expect(page.locator("#statusText")).not.toContainText("was removed on the server");
    await page.waitForTimeout(250);
    expect(eventsCalls).toBe(2);
    await expect(page.locator("#runButton")).toBeDisabled();
    await expect(page.locator("#runButton")).toHaveAttribute("title", /still running.*reopen/i);

    // 3. Reopening the project clears suppression and follows the active job again; once finished, Run is enabled.
    errorMode = 0;
    await page.locator("#projectSelect").selectOption("");
    await page.locator("#projectSelect").selectOption(mock.projectId);
    await expect(page.locator("#statusText")).toContainText("2D classification (Class2D/job001) finished");
    expect(eventsCalls).toBe(3);
    await expect(page.locator("#runButton")).toBeEnabled();
    await expect(page.locator("#runButton")).toHaveAttribute("title", "");
  } finally {
    await mock.close();
  }
});

test("when a second active job takes over during refresh, the permanent watch error or removal of the first is still logged", async ({ page }) => {
  const firstId = "0".repeat(30) + "91";
  const secondId = "0".repeat(30) + "92";
  const thirdId = "0".repeat(30) + "93";
  let mode = "403";
  let activeBgId = firstId;
  let activeBgStatus = "running";
  let secondPresent = true;
  let bgSseRes = null;
  const makeJob = (id, directory, status, stage) => ({
    id,
    tool: "relion",
    command: "class2d",
    directory,
    status,
    position: 0,
    progress: status === "succeeded" ? 1 : 0.42,
    stage: status === "succeeded" ? "Finished" : stage,
    message: null,
    simulated: true,
    createdAt: "2026-12-28T00:00:00Z",
    startedAt: "2026-12-28T00:00:01Z",
    finishedAt: status === "succeeded" ? "2026-12-28T00:00:10Z" : null,
    error: null,
    outputs: status === "succeeded" ? [{ name: `${directory}/run.out`, bytes: 4, contentType: "text/plain", download: true }] : [],
    dependsOn: [],
  });
  const jobs = () => {
    const bgDir = activeBgId === firstId ? "Class2D/job001" : "Class2D/job003";
    const list = [makeJob(activeBgId, bgDir, activeBgStatus, "2D classification: iteration 42 of 200")];
    if (secondPresent) list.push(makeJob(secondId, "Class2D/job002", "running", "2D classification: iteration 10 of 200"));
    return list;
  };
  const mock = await startStreamingMockServer({
    currentJobs: jobs,
    onEvents(_req, res, id) {
      if (id === secondId) {
        if (mode === "403") {
          res.writeHead(403, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: { code: "forbidden", message: "origin denied" } }));
          return;
        }
        secondPresent = false;
        res.writeHead(404, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: { code: "not-found", message: "job removed" } }));
        return;
      }
      bgSseRes = res;
      res.writeHead(200, { "Content-Type": "text/event-stream", "Connection": "keep-alive" });
      res.write(`event: status\ndata: ${JSON.stringify({ status: "running", position: 0 })}\n\n`);
      res.write(`event: progress\ndata: ${JSON.stringify({ fraction: 0.42, stage: "2D classification: iteration 42 of 200" })}\n\n`);
    },
    onCancel(_req, res, id) {
      const found = jobs().find(j => j.id === id);
      res.writeHead(found ? 200 : 404, { "Content-Type": "application/json" });
      res.end(JSON.stringify(found ?? { error: { code: "not-found", message: "Not found" } }));
    },
    onJob(_req, res, id) {
      const found = jobs().find(j => j.id === id);
      res.writeHead(found ? 200 : 404, { "Content-Type": "application/json" });
      res.end(JSON.stringify(found ?? { error: { code: "not-found", message: "Not found" } }));
    },
  });
  try {
    await page.goto("/");
    const panel = page.locator("#computeConnection");
    await panel.locator('input[type="text"]').fill(mock.origin);
    await panel.locator('input[type="password"]').fill(COMPUTE_TOKEN);
    await panel.getByRole("button", { name: "Connect", exact: true }).click();
    await expect(panel).toHaveAttribute("data-state", "simulated");

    // 1. Newest active job (job002) hits 403 while job001 is also active:
    //    job001 takes over the status bar, and job002's watch error is still logged.
    await page.locator("#projectSelect").selectOption(mock.projectId);
    await expect(page.locator("#statusText")).toContainText("iteration 42 of 200");
    await expect(page.locator("#technicalLog")).toContainText("Stopped following 2D classification (Class2D/job002): origin denied");

    // When job001 finishes, job002 is still active & unfollowed, so Run remains disabled.
    activeBgStatus = "succeeded";
    bgSseRes.write(`event: done\ndata: ${JSON.stringify(jobs()[0])}\n\n`);
    bgSseRes.end();
    await expect(page.locator("#statusText")).toContainText("2D classification (Class2D/job001) finished");
    await expect(page.locator("#runButton")).toBeDisabled();
    await expect(page.locator("#runButton")).toHaveAttribute("title", /still running.*reopen/i);

    // 2. Same takeover when job002 returns 404 and is removed on the server while job003 runs:
    //    job003 takes over the status bar, and job002's removal warning is still logged.
    mode = "404";
    activeBgId = thirdId;
    activeBgStatus = "running";
    secondPresent = true;
    await page.locator("#projectSelect").selectOption("");
    await page.locator("#projectSelect").selectOption(mock.projectId);
    await expect(page.locator("#statusText")).toContainText("iteration 42 of 200");
    await expect(page.locator("#technicalLog")).toContainText("2D classification (Class2D/job002) is no longer on the server (job removed).");
  } finally {
    await mock.close();
  }
});
