import { useState, useCallback } from 'react';
import toast from 'react-hot-toast';
import { detectAndLoadEEG } from '../loaders/eegFormatRegistry';
import { filesToLayers } from '../utils/NiiViewer.utils';
import examples from '../../examples.json';

const EXAMPLE_BY_KEY = {
  eeg: examples.find((item) => item.id === 'scalp-eeg-eloreta-mri'),
  ieeg: examples.find((item) => item.id === 'ieeg-seeg-mri'),
};

async function fetchAsFile(url, name) {
  const response = await fetch(url);
  if (!response.ok) throw new Error(`Failed to fetch ${url}: ${response.statusText}`);
  const blob = await response.blob();
  return new File([blob], name || url.split('/').pop());
}

export function useDemoData({
  setEeg,
  setLayers,
  handleElecPosFile,
  handleInverseSolutionFile,
  setIsLoading,
  eegReadyResolveRef,
  niiReadyResolveRef,
}) {
  const [loadingDemo, setLoadingDemo] = useState(null);

  const handleLoadDemo = useCallback(
    async (demoKey) => {
      const example = EXAMPLE_BY_KEY[demoKey];
      if (!example) throw new Error(`Unknown demo key: ${demoKey}`);
      const label = demoKey === 'ieeg' ? 'iEEG' : 'EEG';
      setIsLoading(true);
      setLoadingDemo(demoKey);
      const eegReady = new Promise((resolve) => {
        eegReadyResolveRef.current = resolve;
      });
      const niiReady = new Promise((resolve) => {
        niiReadyResolveRef.current = resolve;
      });
      try {
        await toast.promise(
          (async () => {
            const byRole = (role) => example.files.filter((file) => file.role === role);
            const [recordingFiles, electrodeFiles, inverseFiles, imageFiles] = await Promise.all([
              Promise.all(byRole('eeg').map((f) => fetchAsFile(f.url, f.name))),
              Promise.all(byRole('electrodes').map((f) => fetchAsFile(f.url, f.name))),
              Promise.all(byRole('inverse').map((f) => fetchAsFile(f.url, f.name))),
              Promise.all(byRole('images').map((f) => fetchAsFile(f.url, f.name))),
            ]);
            const result = await detectAndLoadEEG(recordingFiles);
            setEeg(result);
            if (electrodeFiles[0]) await handleElecPosFile(electrodeFiles[0]);
            if (inverseFiles[0]) await handleInverseSolutionFile(inverseFiles[0]);
            const layers = await filesToLayers(imageFiles);
            setLayers(layers);
            await Promise.all([eegReady, niiReady]);
          })(),
          {
            loading: `Loading ${label} demo data…`,
            success: `${label} demo data loaded!`,
            error: (err) => `Error loading ${label} demo data:\n${err.message}`,
          }
        );
      } finally {
        setIsLoading(false);
        setLoadingDemo(null);
      }
    },
    [
      setEeg,
      setLayers,
      handleElecPosFile,
      handleInverseSolutionFile,
      setIsLoading,
      eegReadyResolveRef,
      niiReadyResolveRef,
    ]
  );

  return { loadingDemo, handleLoadDemo };
}
