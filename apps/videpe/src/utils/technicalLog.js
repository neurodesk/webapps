import { useSyncExternalStore } from 'react';

const MAX_LOG_ENTRIES = 500;
let nextEntryId = 1;
let entries = [];
let statusState = {
  message: 'Drag and drop files',
  progress: 0,
  running: false,
  error: false,
};

const logListeners = new Set();
const statusListeners = new Set();

function emitLogs() {
  logListeners.forEach((listener) => listener());
}

function emitStatus() {
  statusListeners.forEach((listener) => listener());
}

export function log(message, level = 'info') {
  const text = String(message ?? '').trim();
  if (!text) return;
  entries = [...entries.slice(-(MAX_LOG_ENTRIES - 1)), { id: nextEntryId++, message: text, level }];
  emitLogs();
}

export function logError(message) {
  log(message, 'error');
}

export function clearLog() {
  entries = [];
  emitLogs();
}

export function setStatus(patch) {
  statusState = { ...statusState, ...patch };
  emitStatus();
}

export function resetStatus(message = 'Drag and drop files') {
  statusState = { message, progress: 0, running: false, error: false };
  emitStatus();
}

export function useTechnicalLog() {
  return useSyncExternalStore(
    (listener) => {
      logListeners.add(listener);
      return () => logListeners.delete(listener);
    },
    () => entries
  );
}

export function useStatus() {
  return useSyncExternalStore(
    (listener) => {
      statusListeners.add(listener);
      return () => statusListeners.delete(listener);
    },
    () => statusState
  );
}
