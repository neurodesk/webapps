import {
  ExternalLink,
  Brain,
  ChartLine,
  ChartNetwork,
  Radar,
  FolderOpen,
  Columns2,
  FlaskConical,
  TabletSmartphone,
  TriangleAlert,
  ShieldCheck,
  ArrowLeft,
  CodeXml,
  MonitorCog,
} from 'lucide-react';
import { Link } from 'react-router-dom';
import { useScrollToHash } from '@/utils/useScrollToHash';
import { CenteredLayout } from '@/components/CenteredLayout';
import { Footer } from '@/components/Footer';
import { ThemeToggle } from '@/components/ThemeToggle';
import { ScrollToTopButton } from '@/components/ScrollToTopButton';
// The RUO disclaimer, shared with the badge's card in VidepeLogo.jsx so both always show the
// same text. ?raw: import the file's contents as a string, instead of its URL
import DISCLAIMER_TEXT from '@/assets/ruo_disclaimer.txt?raw';

const Section = ({ title, id, className, children }) => (
  <section id={id} className={`mb-10 ${className ?? ''}`}>
    <h2 className="mb-4">{title}</h2>
    {children}
  </section>
);

// ORCID iD icon (green circle with "iD"), the usual mark next to a researcher's name
const OrcidIcon = ({ size = 16 }) => (
  <svg width={size} height={size} viewBox="0 0 24 24" aria-hidden="true">
    <circle cx="12" cy="12" r="12" fill="#A6CE39" />
    <text
      x="12"
      y="16.5"
      textAnchor="middle"
      fontSize="12"
      fontWeight="bold"
      fontFamily="Arial, sans-serif"
      fill="#fff"
    >
      iD
    </text>
  </svg>
);

const PersonCard = ({
  name,
  role,
  affiliation,
  orcid,
  url,
  urlLabel,
  secondaryUrl,
  secondaryLabel,
}) => (
  <div
    className="flex flex-col gap-1 p-4 rounded-lg border"
    style={{ borderColor: 'var(--c-border)', background: 'var(--c-surface)' }}
  >
    <p className="flex items-center gap-1.5 font-bold text-heading">
      {name}
      {orcid && (
        <a
          href={`https://orcid.org/${orcid}`}
          target="_blank"
          rel="noreferrer"
          aria-label={`ORCID profile of ${name}`}
          title={`ORCID: ${orcid}`}
          className="shrink-0"
        >
          <OrcidIcon />
        </a>
      )}
    </p>
    <p className="text-sm text-heading font-thin">{role}</p>
    {affiliation &&
      (Array.isArray(affiliation) ? affiliation : [affiliation]).map((a, i) => (
        <p key={i} className="text-sm" style={{ color: 'var(--c-foreground)', opacity: 0.75 }}>
          {a}
        </p>
      ))}
    {url && (
      <a
        href={url}
        target="_blank"
        rel="noreferrer"
        className="flex items-center gap-1 text-sm mt-1"
        style={{ color: 'var(--c-primary)' }}
      >
        <ExternalLink size={14} /> {urlLabel}
      </a>
    )}
    {secondaryUrl && (
      <a
        href={secondaryUrl}
        target="_blank"
        rel="noreferrer"
        className="flex items-center gap-1 text-sm"
        style={{ color: 'var(--c-primary)' }}
      >
        <ExternalLink size={14} /> {secondaryLabel}
      </a>
    )}
  </div>
);

const LibraryCard = ({ name, description, url, license }) => (
  <div
    className="flex flex-col gap-1 p-4 rounded-lg border"
    style={{ borderColor: 'var(--c-border)', background: 'var(--c-surface)' }}
  >
    <a
      href={url}
      target="_blank"
      rel="noreferrer"
      className="flex items-center gap-2 font-semibold"
      style={{ color: 'var(--c-primary)' }}
    >
      {name} <ExternalLink size={14} />
    </a>
    <p className="text-sm" style={{ color: 'var(--c-foreground)' }}>
      {description}
    </p>
    {license && (
      <p className="text-xs mt-1" style={{ color: 'var(--c-foreground)', opacity: 0.7 }}>
        License: {license}
      </p>
    )}
  </div>
);

const FundingBadge = ({ children }) => (
  <div
    className="px-4 py-3 rounded-lg border text-sm"
    style={{
      borderColor: 'var(--c-border)',
      background: 'var(--c-surface)',
      color: 'var(--c-foreground)',
    }}
  >
    {children}
  </div>
);

export const AboutPage = () => {
  useScrollToHash();

  return (
    <CenteredLayout footer={<Footer />}>
      <ScrollToTopButton />
      {/* Navigation — normal page flow, sits at top and scrolls out of view as the page scrolls down */}
      <div className="flex items-center justify-between px-5 pt-5">
        <Link to="/" className="button flex items-center gap-2 px-3 py-1">
          <ArrowLeft size={16} /> Back
        </Link>
        <ThemeToggle className="" />
      </div>
      <div className="px-5 pt-6 pb-10 max-w-3xl mx-auto w-full">
        <Section id="about-videpe" title="About VIDEPE" className="!mb-2">
          <p>
            <strong>VIDEPE</strong> — <strong>V</strong>isualization &amp; <strong>I</strong>
            ntegration of <strong>D</strong>ata for <strong>E</strong>pilepsy <strong>P</strong>
            resurgical <strong>E</strong>valuation — is an open-source web application for reviewing
            EEG and neuroimaging data (MRI, PET, SPECT), developed at the{' '}
            <a
              href="https://www.unige.ch/medecine/neucli/groupes-de-recherche/serge-vulliemoz/open-science/videpe2"
              target="_blank"
              rel="noreferrer"
              style={{ color: 'var(--c-primary)' }}
            >
              Epilepsy and Brain Networks Lab, UNIGE
            </a>
            .
          </p>
          <hr className="mt-4 mb-3" />
          <p className="text-sm" style={{ color: 'var(--c-foreground)' }}>
            VIDEPE has left its beta phase with version 1.0. New versions will keep bringing
            improvements and fixes.
          </p>
        </Section>

        <hr className="mb-10" />

        <Section title="Disclaimer">
          <div className="flex flex-col gap-4">
            <div
              id="disclaimer-RUO"
              className="flex gap-3 p-4 rounded-lg border"
              style={{ borderColor: 'var(--c-alert)', background: 'var(--c-surface)' }}
            >
              <TriangleAlert
                size={22}
                className="shrink-0 mt-0.5"
                style={{ color: 'var(--c-alert)' }}
              />
              <div>
                <p className="font-semibold text-heading">Research Use Only: </p>
                <p className="text-xs mt-1" style={{ color: 'var(--c-foreground)' }}>
                  {DISCLAIMER_TEXT}
                </p>
              </div>
            </div>
          </div>
        </Section>

        <Section title="Features">
          <div className="flex flex-col gap-4">
            <div
              id="feature-privacy"
              className="flex gap-3 p-4 rounded-lg border"
              style={{ borderColor: 'var(--c-primary)', background: 'var(--c-surface)' }}
            >
              <ShieldCheck
                size={22}
                className="shrink-0 mt-0.5"
                style={{ color: 'var(--c-primary)' }}
              />
              <div>
                <p className="font-semibold text-heading">Privacy-first: 100% local processing</p>
                <p className="text-sm mt-1" style={{ color: 'var(--c-foreground)' }}>
                  All data processing happens entirely in your browser. No files are ever uploaded
                  to a server, sent to a third party, or stored outside your own machine. This makes
                  VIDEPE safe to use with sensitive medical data — including identifiable patient
                  recordings — without any institutional data-sharing agreement or de-identification
                  step.
                </p>
              </div>
            </div>

            <div id="feature-demo" className="flex gap-3">
              <FlaskConical
                size={22}
                className="shrink-0 mt-0.5"
                style={{ color: 'var(--c-primary)' }}
              />
              <div>
                <p className="font-semibold text-heading">Built-in demo</p>
                <p className="text-sm mt-1" style={{ color: 'var(--c-foreground)' }}>
                  Want to explore VIDEPE but don't have files on hand?
                  <br />
                  Hit <strong>EEG Demo</strong> on the patient view to instantly load a synthetic
                  scalp EEG recording with its electrode positions and an eLORETA inverse solution,
                  or <strong>iEEG Demo</strong> for a synthetic intracranial (SEEG) recording with
                  its electrode positions — both alongside an aligned T1-weighted MRI, a white
                  matter mask and the Lausanne 2018 brain atlas
                  <br />— no upload, no account, no wait.
                </p>
              </div>
            </div>

            <div id="feature-eeg" className="flex gap-3">
              <ChartLine
                size={22}
                className="shrink-0 mt-0.5"
                style={{ color: 'var(--c-primary)' }}
              />
              <div>
                <p className="font-semibold text-heading">EEG viewer</p>
                <p className="text-sm mt-1" style={{ color: 'var(--c-foreground)' }}>
                  A high-performance multichannel viewer built on{' '}
                  <a
                    href="https://github.com/leeoniya/uplot"
                    target="_blank"
                    rel="noreferrer"
                    style={{ color: 'var(--c-primary)' }}
                  >
                    uPlot
                  </a>
                  , optimised for long EEG recordings with many channels. All plots share a single
                  time axis — panning or zooming one channel instantly updates all others.
                </p>
                <ul
                  className="text-sm mt-2 flex flex-col gap-1 list-disc list-inside"
                  style={{ color: 'var(--c-foreground)' }}
                >
                  <li>
                    <strong>Display controls</strong> — range (µV), window size, time step, and
                    number of visible channels
                  </li>
                  <li>
                    <strong>Timeline scrubber</strong> — jump anywhere in the recording
                  </li>
                  <li>
                    <strong>Keyboard navigation</strong> — arrows for range/panning, Page Up/Down
                    and Space to jump a window, Home/End for start/end
                  </li>
                  <li>
                    <strong>Built for long recordings</strong> — only part of the file is kept in
                    memory, and drawing and filtering run in the background, so hour-long,
                    high-channel-count recordings stay smooth
                  </li>
                  <li>
                    <strong>Frequency filters</strong> — set high-pass, low-pass, and mains notch
                    (zero-phase Butterworth) per channel type (EEG, SEEG, Other) or per individual
                    channel, optionally also notching the 2nd and 3rd harmonic. The per-type filters
                    also apply to the topography, 3D connectome and ESI
                  </li>
                  <li>
                    <strong>Stacked view</strong> — overlay all visible channels on one plot; traces
                    fade as the count grows and the hovered channel is named
                  </li>
                  <li>
                    <strong>Topography</strong> — a resizable 3D voltage map at the selected time
                    point, rendered with{' '}
                    <a
                      href="https://niivue.com/"
                      target="_blank"
                      rel="noreferrer"
                      style={{ color: 'var(--c-primary)' }}
                    >
                      NiiVue
                    </a>
                    : none/average/median reference, blue-white-red colormap with live colorbar and
                    colorblind mode, and voltage-colored electrode markers
                  </li>
                  <li>
                    <strong>Electrode positions</strong> — the best-matching bundled template is
                    selected automatically, or load your own <code>.elc</code> or{' '}
                    <code>*_electrodes.tsv</code> (BIDS specifications) file
                  </li>
                  <li>
                    <strong>Channel to anatomy</strong> — click a channel label to move the
                    neuroimaging crosshair to its electrode; bipolar rows jump to the midpoint
                    between their two electrodes
                  </li>
                  <li>
                    <strong>Linked rotation</strong> — rotate the topography or the neuroimaging
                    viewer and the other follows
                  </li>
                </ul>
              </div>
            </div>

            <div id="feature-montage-editor" className="flex gap-3">
              <MonitorCog
                size={22}
                className="shrink-0 mt-0.5"
                style={{ color: 'var(--c-primary)' }}
              />
              <div>
                <p className="font-semibold text-heading">Montage Editor</p>
                <p className="text-sm mt-1" style={{ color: 'var(--c-foreground)' }}>
                  Open it from the <strong>Montage</strong> button in the EEG viewer.
                </p>
                <ul
                  className="text-sm mt-2 flex flex-col gap-1 list-disc list-inside"
                  style={{ color: 'var(--c-foreground)' }}
                >
                  <li>
                    <strong>Channels</strong> — set each channel's type, flag bad channels, and see
                    which have a known electrode position
                  </li>
                  <li>
                    <strong>Custom montages</strong> — build referenced or bipolar rows with their
                    own colors; the waveform shows exactly those rows
                  </li>
                  <li>
                    <strong>Per-row filters</strong> — give a row its own high-pass, low-pass, or
                    notch to override the global filter of its channel type (e.g. for an ECG
                    channel); empty fields show the global value greyed out
                  </li>
                  <li>
                    <strong>Bulk edits</strong> — set a value for every row at once from its column
                    header; click Channel or Type to sort
                  </li>
                  <li>
                    <strong>Re-referencing</strong> — none, common average, or median, with bad and
                    missing channels left out
                  </li>
                  <li>
                    <strong>Presets</strong> — e.g. Downsampled to 10-20, Double Banana, or
                    Longitudal/Transversal BipPolar — from the EEG sidebar; while one is selected,
                    each channel name is followed by its 10-20 name in brackets, e.g. E18 (Fp2)
                  </li>
                  <li>
                    <strong>Safety check</strong> — rows with a missing channel or reference are
                    tinted red, bad ones orange, and you're warned before applying a montage that
                    uses either
                  </li>
                  <li>
                    <strong>Import/export</strong> — load AnyWave or Cartool montages
                    (auto-detected), save as AnyWave with each row's effective filters (its own or
                    the global ones) included
                  </li>
                  <li>
                    <strong>Montages in the recording</strong> — the montages saved in a Micromed
                    TRC file are offered in the montage dropdown, under &quot;From recording&quot;
                  </li>
                </ul>
              </div>
            </div>

            <div id="feature-neuroimaging" className="flex gap-3">
              <Brain size={22} className="shrink-0 mt-0.5" style={{ color: 'var(--c-primary)' }} />
              <div>
                <p className="font-semibold text-heading">Neuroimaging viewer</p>
                <p className="text-sm mt-1" style={{ color: 'var(--c-foreground)' }}>
                  Full multiplanar and 3D rendering powered by{' '}
                  <a
                    href="https://niivue.com/"
                    target="_blank"
                    rel="noreferrer"
                    style={{ color: 'var(--c-primary)' }}
                  >
                    NiiVue
                  </a>
                  . Load multiple volumes simultaneously and adjust each one independently.
                </p>
                <ul
                  className="text-sm mt-2 flex flex-col gap-1 list-disc list-inside"
                  style={{ color: 'var(--c-foreground)' }}
                >
                  <li>
                    <strong>Multi-layer</strong> — MRI, PET, SPECT, meshes and connectomes in one
                    view: NIfTI (.nii, .nii.gz), DICOM, MGH/MGZ, GIFTI, PLY, OBJ, connectomes
                    (.jcon, .json), and any other format NiiVue reads
                  </li>
                  <li>
                    <strong>Per-layer controls</strong> — opacity/mesh x-ray, colormap, colorbar,
                    inversion, and threshold
                  </li>
                  <li>
                    <strong>Layer order</strong> — drag to reorder; each volume shows its modality
                    subtype
                  </li>
                  <li>
                    <strong>Views</strong> — axial, coronal, sagittal, multiplanar, and 3D render
                  </li>
                  <li>
                    <strong>Display toggles</strong> — radiological/neurological convention, and a
                    clip plane in 3D render
                  </li>
                  <li>
                    <strong>Performance mode</strong> — lower render resolution for smoother 3D on
                    HiDPI screens and phones, on automatically in narrow windows
                  </li>
                  <li>
                    <strong>Connectome sizing</strong> — node/edge size sliders for ESI and SEEG
                    electrode connectomes
                  </li>
                </ul>
              </div>
            </div>

            <div id="feature-esi" className="flex gap-3">
              <Radar size={22} className="shrink-0 mt-0.5" style={{ color: 'var(--c-primary)' }} />
              <div>
                <p className="font-semibold text-heading">Electrical Source Imaging (ESI)</p>
                <p className="text-sm mt-1" style={{ color: 'var(--c-foreground)' }}>
                  Load an inverse solution (currently FieldTrip <code>*_inversefilters.mat</code>{' '}
                  only), enable ESI, and click the EEG plot to see the source power at that time
                  point in the neuroimaging viewer.
                </p>
                <ul
                  className="text-sm mt-2 flex flex-col gap-1 list-disc list-inside"
                  style={{ color: 'var(--c-foreground)' }}
                >
                  <li>
                    <strong>Volume or connectome</strong> — show source power as a 3D heatmap or as
                    a connectome; switch in the layer's imaging controls
                  </li>
                  <li>
                    <strong>Jump to peak</strong> — the crosshair moves to the source with the
                    highest power on every click
                  </li>
                  <li>
                    <strong>Channel matching</strong> — every channel in the inverse solution must
                    be in the recording and typed EEG; a status LED shows the match
                  </li>
                  <li>
                    <strong>Bad channels</strong> — set to 0 µV in the source computation
                  </li>
                  <li>
                    <strong>Any montage</strong> — ESI always uses the common-average reference,
                    whatever montage the waveform shows
                  </li>
                </ul>
              </div>
            </div>

            <div id="feature-seeg" className="flex gap-3">
              <ChartNetwork
                size={22}
                className="shrink-0 mt-0.5"
                style={{ color: 'var(--c-primary)' }}
              />
              <div>
                <p className="font-semibold text-heading">Intracranial (SEEG) support</p>
                <p className="text-sm mt-1" style={{ color: 'var(--c-foreground)' }}>
                  Each channel's type (EEG or SEEG) is auto-detected from its naming and editable
                  per channel in the Montage Editor — mixed scalp/intracranial recordings are
                  supported.
                </p>
                <ul
                  className="text-sm mt-2 flex flex-col gap-1 list-disc list-inside"
                  style={{ color: 'var(--c-foreground)' }}
                >
                  <li>
                    <strong>Voltage matrix</strong> — intracranial channels shown per electrode
                    group and contact, instead of the scalp mesh
                  </li>
                  <li>
                    <strong>3D connectome</strong> — with electrode positions loaded, electrodes
                    render in the neuroimaging viewer, synced to the selected timepoint
                  </li>
                  <li>
                    <strong>Custom positions</strong> — load <code>.elc</code> or{' '}
                    <code>*_electrodes.tsv</code> (BIDS specifications) files
                  </li>
                  <li>
                    <strong>Custom metrics</strong> — color/size connectome nodes by any extra{' '}
                    <code>.tsv</code> column, not just voltage
                  </li>
                </ul>
              </div>
            </div>

            <div id="feature-drag-drop" className="flex gap-3">
              <FolderOpen
                size={22}
                className="shrink-0 mt-0.5"
                style={{ color: 'var(--c-primary)' }}
              />
              <div>
                <p className="font-semibold text-heading">Drag &amp; drop file loading</p>
                <p className="text-sm mt-1" style={{ color: 'var(--c-foreground)' }}>
                  Drop files, folders or zips onto either viewer panel, or choose a folder. VIDEPE
                  detects the format automatically, sends each file to the panel that shows it (each
                  image as its own layer), skips files neither panel shows (e.g. BIDS sidecars), and
                  guides you when multiple files are required.
                </p>
                <ul
                  className="text-sm mt-2 flex flex-col gap-1 list-disc list-inside"
                  style={{ color: 'var(--c-foreground)' }}
                >
                  <li>
                    <strong>BIDS aware</strong> — VIDEPE reads a dropped BIDS dataset's subjects,
                    sessions and derivatives. When it holds a choice (several subjects, sessions or
                    recordings, derivatives, or many images), VIDEPE asks what to load: pick a
                    subject and session, then its recording, electrode positions, inverse solution,
                    montage and images
                  </li>
                  <li>
                    <strong>Scenes</strong> — save which files are open and how they're shown (time
                    window, filters, montage, layers, 3D view) as a small file next to your data,
                    and open the same view again later by dropping the dataset
                  </li>
                  <li>
                    <strong>EEG</strong> — BrainVision (<code>.vhdr</code> + <code>.eeg</code>),
                    EDF/EDF+ (<code>.edf</code>), Micromed TRC (<code>.trc</code>), or XDF (
                    <code>.xdf</code>)
                  </li>
                  <li>
                    <strong>Volumes</strong> — NIfTI, MGH/MGZ, GIFTI, PLY, OBJ, DICOM
                  </li>
                </ul>
              </div>
            </div>

            <div id="feature-split-view" className="flex gap-3">
              <Columns2
                size={22}
                className="shrink-0 mt-0.5"
                style={{ color: 'var(--c-primary)' }}
              />
              <div>
                <p className="font-semibold text-heading">Side-by-side split view</p>
                <p className="text-sm mt-1" style={{ color: 'var(--c-foreground)' }}>
                  EEG and neuroimaging panels sit side by side with a draggable divider. Each panel
                  can be independently maximised, restored, or reset, and the two panels can be
                  swapped without reloading any data. Double-click or double-tap a resize bar to
                  reset it.
                </p>
              </div>
            </div>

            <div id="feature-cross-platform" className="flex gap-3">
              <TabletSmartphone
                size={22}
                className="shrink-0 mt-0.5"
                style={{ color: 'var(--c-primary)' }}
              />
              <div>
                <p className="font-semibold text-heading">Cross-platform</p>
                <p className="text-sm mt-1" style={{ color: 'var(--c-foreground)' }}>
                  VIDEPE runs entirely in the browser — no installation, no plugins. It works on
                  modern desktop and mobile browsers alike. The interface adapts to the available
                  screen space, floating windows can be dragged and resized by touch, and dark or
                  light mode is picked up from your OS preference automatically, with a manual
                  toggle always available.
                </p>
              </div>
            </div>

            <div id="feature-open-source" className="flex gap-3">
              <CodeXml
                size={22}
                className="shrink-0 mt-0.5"
                style={{ color: 'var(--c-primary)' }}
              />
              <div>
                <p className="font-semibold text-heading">Open source</p>
                <p className="text-sm mt-1" style={{ color: 'var(--c-foreground)' }}>
                  VIDEPE is free and open source, licensed under the{' '}
                  <a
                    href="https://www.gnu.org/licenses/agpl-3.0.html"
                    target="_blank"
                    rel="noreferrer"
                    style={{ color: 'var(--c-primary)' }}
                  >
                    GNU Affero General Public License v3
                  </a>
                  . The source code is publicly available on{' '}
                  <a
                    href="https://github.com/VIDEPE/videpe"
                    target="_blank"
                    rel="noreferrer"
                    style={{ color: 'var(--c-primary)' }}
                  >
                    GitHub
                  </a>
                  . All derivative works must remain open source under the same licence. Bug
                  reports, feature requests, and pull requests are welcome.
                </p>
              </div>
            </div>
          </div>
        </Section>

        <hr className="mb-10" />

        <Section title="Team" id="team">
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
            <PersonCard
              name="Dr. Jeroen Buil"
              orcid="0009-0005-6448-0650"
              role="Biomedical Engineer & Software Developer"
              affiliation="Department of Clinical Neuroscience - University of Geneva (UNIGE)"
              url="https://jeroenbuil.github.io/"
              urlLabel="Website"
              secondaryUrl="https://linkedin.com/in/jeroen-buil"
              secondaryLabel="LinkedIn"
            />
            <PersonCard
              name="Prof. Serge Vulliémoz, MD"
              orcid="0000-0002-1877-8625"
              role="Associate Professor"
              affiliation={[
                'EEG and Epilepsy Unit - Geneva University Hospitals (HUG)',
                'Center for Biomedical Imaging (CIBM)',
              ]}
              url="https://neurocenter-unige.ch/research-groups/serge-vulliemoz/"
              urlLabel="Research group"
            />
            <PersonCard
              name="Dr. Isotta Rigoni"
              orcid="0000-0002-5804-2137"
              role="Maître Assistante"
              affiliation="Department of Clinical Neuroscience - University of Geneva (UNIGE)"
              url="https://www.unige.ch/medecine/neucli/groupes-de-recherche/serge-vulliemoz/membres-du-groupe/isotta-rigoni"
              urlLabel="Profile"
              secondaryUrl="https://linkedin.com/in/isotta-rigoni"
              secondaryLabel="LinkedIn"
            />
            <PersonCard
              name="Dr. Nicolas Roehri"
              orcid="0000-0002-6948-1055"
              role="Principal Investigator"
              affiliation="Department of Clinical Neuroscience - University of Geneva (UNIGE)"
              url="https://neurocenter-unige.ch/research-groups/nicolas-roehri/"
              urlLabel="Research group"
              secondaryUrl="https://linkedin.com/in/nicolas-roehri-43526580"
              secondaryLabel="LinkedIn"
            />
          </div>
        </Section>

        <hr className="mb-10" />

        <Section title="Funding & Support">
          <div className="flex flex-col gap-3">
            <FundingBadge>
              This work was funded by the{' '}
              <a
                href="https://cibm.ch/"
                target="_blank"
                rel="noreferrer"
                style={{ color: 'var(--c-primary)' }}
              >
                <strong>CIBM Center for Biomedical Imaging</strong>
              </a>
              .
            </FundingBadge>
            <FundingBadge>
              This work was funded by{' '}
              <a
                href="https://www.fondationhug.org/reunir-les-donnees-pour-mieux-soigner-une-solution-numerique-pour-la-chirurgie-de-lepilepsie"
                target="_blank"
                rel="noreferrer"
                style={{ color: 'var(--c-primary)' }}
              >
                a grant
              </a>{' '}
              from the{' '}
              <a
                href="https://www.fondationhug.org/en"
                target="_blank"
                rel="noreferrer"
                style={{ color: 'var(--c-primary)' }}
              >
                <strong>Private Foundation of the Geneva University Hospitals (HUG)</strong>
              </a>
              .
            </FundingBadge>
            <FundingBadge>
              This work received the <strong>Pépite Award</strong> from the{' '}
              <a
                href="https://www.hug.ch/en/innovation-center"
                target="_blank"
                rel="noreferrer"
                style={{ color: 'var(--c-primary)' }}
              >
                <strong>Innovation Center of the Geneva University Hospitals (HUG)</strong>
              </a>
              .
            </FundingBadge>
            <FundingBadge>
              Dr. Nicolas Roehri is supported by the{' '}
              <a
                href="https://www.snf.ch/en"
                target="_blank"
                rel="noreferrer"
                style={{ color: 'var(--c-primary)' }}
              >
                <strong>Swiss National Science Foundation</strong>
              </a>{' '}
              (
              <a
                href="https://data.snf.ch/grants/grant/209120"
                target="_blank"
                rel="noreferrer"
                style={{ color: 'var(--c-primary)' }}
              >
                Ambizione grant 209120
              </a>
              ).
            </FundingBadge>
          </div>
        </Section>

        <hr className="mb-10" />

        <Section title="Open Source Libraries">
          <p className="mb-4 text-sm" style={{ color: 'var(--c-foreground)' }}>
            VIDEPE relies heavily on the following open-source libraries:
          </p>
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
            <LibraryCard
              name="NiiVue"
              url="https://github.com/niivue/niivue"
              description="WebGL-based neuroimaging viewer powering the MRI/NIfTI volume rendering in VIDEPE. NiiVue supports a wide range of neuroimaging formats directly in the browser."
              license="BSD-2-Clause"
            />
            <LibraryCard
              name="uPlot"
              url="https://github.com/leeoniya/uPlot"
              description="A fast, lightweight canvas-based charting library used to render the multi-channel EEG waveforms. uPlot handles high-density time-series data with exceptional performance."
              license="MIT"
            />
          </div>
        </Section>
      </div>
    </CenteredLayout>
  );
};
