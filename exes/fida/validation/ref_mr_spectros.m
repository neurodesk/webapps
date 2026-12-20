% Run the original AG Henning MR_spectroS MATLAB pipeline in GNU Octave on
% exported inputs from our example datasets and write step-by-step binary
% checkpoints for exact parity validation against `exes/fida/src/ops/mr_spectros.rs`.
%
% Usage:
%   MR_SPECTROS_SRC=<path/to/MR_spectroS> MR_SPECTROS_DIR=<work_dir> \
%     octave-cli --no-gui --quiet exes/fida/validation/ref_mr_spectros.m

warning('off', 'Octave:shadowed-function');
warning('off', 'all');

here = fileparts(mfilename('fullpath'));
src_dir = getenv('MR_SPECTROS_SRC');
work_dir = getenv('MR_SPECTROS_DIR');
shims_dir = getenv('MR_SPECTROS_SHIMS');

if isempty(src_dir) || isempty(work_dir)
  error('Set MR_SPECTROS_SRC and MR_SPECTROS_DIR environment variables.');
end

if ~isempty(shims_dir)
  addpath(shims_dir);
end
addpath(fullfile(here, 'octave-shims', 'noplot'));
addpath(fullfile(src_dir, 'algorithms'));

function write_c64(path, arr)
  v = arr(:);
  inter = zeros(2 * numel(v), 1, 'double');
  inter(1:2:end) = real(v);
  inter(2:2:end) = imag(v);
  fid = fopen(path, 'wb');
  fwrite(fid, inter, 'double', 'ieee-le');
  fclose(fid);
end

function arr = read_c64(path, dims)
  fid = fopen(path, 'rb');
  raw = fread(fid, Inf, 'double', 'ieee-le');
  fclose(fid);
  c = complex(raw(1:2:end), raw(2:2:end));
  arr = reshape(c, dims);
end

cases_raw = getenv('MR_SPECTROS_CASES');
if isempty(cases_raw)
  cases = {'steam7t', 'ge_press', 'steam7t_mc'};
else
  cases = strsplit(cases_raw, ',');
end

for ci = 1:numel(cases)
  cname = strtrim(cases{ci});
  cdir = fullfile(work_dir, cname);
  meta_path = fullfile(cdir, 'meta.json');
  if ~exist(meta_path, 'file')
    fprintf('Skipping %s (no %s)\n', cname, meta_path);
    continue;
  end
  fprintf('=== Running original MR_spectroS on %s ===\n', cname);
  meta = jsondecode(fileread(meta_path));
  n = meta.n;
  n_coils = meta.n_coils;
  n_meas = meta.n_meas;
  is_mc = logical(meta.is_mc);
  undo_pc = logical(meta.undo_phase_cycling);

  raw_m = read_c64(fullfile(cdir, 'input_metab.bin'), [n, n_coils, n_meas]);
  d12 = zeros(n, 1, 1, n_coils, 1, 1, 1, 1, 1, 1, 1, n_meas);
  for m = 1:n_meas
    for c = 1:n_coils
      d12(:, 1, 1, c, 1, 1, 1, 1, 1, 1, 1, m) = raw_m(:, c, m);
    end
  end

  a = MR_spectroS(0);
  a.Data{1} = d12;
  a.Parameter.Headers.DwellTimeSig_ns = meta.dwelltime * 1e9;
  a.Parameter.Headers.Bandwidth_Hz = meta.spectralwidth;
  a.Parameter.Headers.ScanFrequency = meta.txfrq;
  a.Parameter.Headers.Nucleus = '1H';
  a.Parameter.ReconFlags.isSorted = true;
  a.Parameter.FreqAlignSettings.domain = 'time';
  a.Parameter.FreqAlignSettings.displayPlots = false;
  a.Parameter.CoilCombSettings.algorithm = 'svd';
  a.Parameter.AverageSettings.nBlocks = 1;
  a.Parameter.EddyCurrSettings.correctedWater = true;

  if is_mc && undo_pc
    a = a.UndoPhaseCycling;
  end

  % Step 2: Truncate (250 ms)
  if isfield(meta, 'initial_truncate_ms') && meta.initial_truncate_ms > 0
    tp = floor(meta.initial_truncate_ms / (meta.dwelltime * 1e3));
    if tp >= 1 && tp <= n
      a = a.Truncate(tp);
    end
  end
  write_c64(fullfile(cdir, 'mat_02_truncate.bin'), reshape(a.Data{1}, [n, n_coils, n_meas]));

  % Step 3: FrequencyAlign (FID)
  if n_meas > 1
    a = a.FrequencyAlign;
  end
  write_c64(fullfile(cdir, 'mat_03_freq_align_fid.bin'), reshape(a.Data{1}, [n, n_coils, n_meas]));

  % Step 4 & 5: MC-Rescale & MC-Recon
  rescale_factor = NaN;
  if is_mc
    a = a.Rescale;
    rescale_factor = a.Parameter.ReconFlags.isRescaled;
    write_c64(fullfile(cdir, 'mat_04_rescale.bin'), reshape(a.Data{1}, [n, n_coils, n_meas]));
    a = a.ReconData;
  end

  % Step 6: AverageData
  a = a.AverageData;
  if ~is_mc && isfield(meta, 'has_water') && logical(meta.has_water)
    raw_w = read_c64(fullfile(cdir, 'input_water.bin'), [n, n_coils, meta.water_n_meas]);
    w_sum = sum(raw_w, 3);
    d2 = zeros(n, 1, 1, n_coils, 1, 1, 1, 1, 2, 1, 1, 1);
    d2(:, 1, 1, :, 1, 1, 1, 1, 1, 1, 1, 1) = a.Data{1}(:, 1, 1, :, 1, 1, 1, 1, 1, 1, 1, 1);
    for c = 1:n_coils
      d2(:, 1, 1, c, 1, 1, 1, 1, 2, 1, 1, 1) = w_sum(:, c);
    end
    a.Data{1} = d2;
  end
  has_mix2 = size(a.Data{1}, a.mix_dim) == 2;
  write_c64(fullfile(cdir, 'mat_06_avg_m.bin'), squeeze(a.Data{1}(:, 1, 1, :, 1, 1, 1, 1, 1, 1, 1, 1)));
  if has_mix2
    write_c64(fullfile(cdir, 'mat_06_avg_w.bin'), squeeze(a.Data{1}(:, 1, 1, :, 1, 1, 1, 1, 2, 1, 1, 1)));
  end

  % Step 7: EddyCurrentCorrection
  if has_mix2
    a = a.EddyCurrentCorrection;
  end
  write_c64(fullfile(cdir, 'mat_07_ecc_m.bin'), squeeze(a.Data{1}(:, 1, 1, :, 1, 1, 1, 1, 1, 1, 1, 1)));
  if has_mix2
    write_c64(fullfile(cdir, 'mat_07_ecc_w.bin'), squeeze(a.Data{1}(:, 1, 1, :, 1, 1, 1, 1, 2, 1, 1, 1)));
  end

  % Step 8: CombineCoils
  if n_coils > 1
    a = a.CombineCoils;
    coil_w = a.Parameter.CoilCombSettings.weights(:, 1);
  else
    coil_w = 1;
  end
  write_c64(fullfile(cdir, 'mat_08_cc_m.bin'), a.Data{1}(:, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1));
  if has_mix2
    write_c64(fullfile(cdir, 'mat_08_cc_w.bin'), a.Data{1}(:, 1, 1, 1, 1, 1, 1, 1, 2, 1, 1, 1));
  end

  % Step 9: FrequencyAlignFreqDomain
  a.Parameter.FreqAlignFreqDomainSettings.selectedCoil = 1;
  a.Parameter.FreqAlignFreqDomainSettings.selectedMix = 1;
  a.Parameter.FreqAlignFreqDomainSettings.peaksInPpm = [meta.target_ppm];
  a.Parameter.FreqAlignFreqDomainSettings.zeroFillFactor = meta.zero_fill_factor;
  a.Parameter.FreqAlignFreqDomainSettings.searchArea = meta.search_area_ppm;
  a.Parameter.FreqAlignFreqDomainSettings.doSplineSmoothing = false;
  a.Parameter.FreqAlignFreqDomainSettings.splineSmoothingCoeff = 0.01;
  a = a.FrequencyAlignFreqDomain;
  freq_shift_ppm = a.Parameter.FreqAlignFreqDomainSettings.freqShifts(1);
  write_c64(fullfile(cdir, 'mat_09_fspec_m.bin'), a.Data{1}(:, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1));
  if has_mix2
    write_c64(fullfile(cdir, 'mat_09_fspec_w.bin'), a.Data{1}(:, 1, 1, 1, 1, 1, 1, 1, 2, 1, 1, 1));
  end

  % Step 10: HSVD water suppression (3 passes)
  a.Parameter.HsvdSettings.bound = [-meta.hsvd_bound_hz, meta.hsvd_bound_hz];
  a.Parameter.HsvdSettings.n = n;
  a.Parameter.HsvdSettings.p = meta.hsvd_order;
  for hp = 1:meta.hsvd_passes
    [~, a] = a.Hsvd;
  end
  write_c64(fullfile(cdir, 'mat_10_hsvd_m.bin'), a.Data{1}(:, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1));

  % Step 11: ReverseMC (+ 4th HSVD pass)
  if is_mc
    a = a.ReverseMC;
    if logical(meta.post_reverse_hsvd)
      [~, a] = a.Hsvd;
    end
    write_c64(fullfile(cdir, 'mat_11_rev_m.bin'), a.Data{1}(:, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1));
  end

  % Step 12: Final Truncate (200 ms)
  if isfield(meta, 'final_truncate_ms') && meta.final_truncate_ms > 0
    tp2 = floor(meta.final_truncate_ms / (meta.dwelltime * 1e3));
    if tp2 >= 1 && tp2 <= n
      a = a.Truncate(tp2);
    end
  end
  write_c64(fullfile(cdir, 'mat_12_final_m.bin'), a.Data{1}(:, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1));

  out_vals = struct( ...
    'rescale_factor', rescale_factor, ...
    'freq_shift_ppm', freq_shift_ppm, ...
    'coil_weights_re', real(coil_w(:))', ...
    'coil_weights_im', imag(coil_w(:))' ...
  );
  jf = fopen(fullfile(cdir, 'mat_values.json'), 'w');
  fprintf(jf, '%s\n', jsonencode(out_vals));
  fclose(jf);
  fprintf('Done %s: rescale=%.6f freq_shift_ppm=%.6f\n', cname, rescale_factor, freq_shift_ppm);
end
