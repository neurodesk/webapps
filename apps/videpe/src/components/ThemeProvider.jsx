import { useState, useEffect } from 'react';
import { ThemeContext } from '@/components/ThemeContext';

const getInitialDark = () => {
  const shellTheme = document.documentElement.dataset.neurodeskTheme;
  if (shellTheme === 'dark') return true;
  if (shellTheme === 'light') return false;
  const stored = localStorage.getItem('neurodesk-theme') ?? localStorage.getItem('theme');
  if (stored === 'dark') return true;
  if (stored === 'light') return false;
  return window.matchMedia('(prefers-color-scheme: dark)').matches;
};

export const ThemeProvider = ({ children }) => {
  const [isDarkMode, setIsDarkMode] = useState(getInitialDark);

  useEffect(() => {
    const html = document.documentElement;
    if (isDarkMode) {
      html.classList.add('dark');
      html.classList.remove('light');
    } else {
      html.classList.add('light');
      html.classList.remove('dark');
    }
  }, [isDarkMode]);

  useEffect(() => {
    const onThemeChange = (event) => {
      const next = event?.detail?.theme ?? document.documentElement.dataset.neurodeskTheme;
      if (next === 'dark' || next === 'light') {
        setIsDarkMode(next === 'dark');
      }
    };
    window.addEventListener('neurodesk-theme-change', onThemeChange);
    return () => window.removeEventListener('neurodesk-theme-change', onThemeChange);
  }, []);

  const toggleTheme = () => {
    if (window.NeurodeskTheme?.toggle) {
      const next = window.NeurodeskTheme.toggle();
      setIsDarkMode(next === 'dark');
      return;
    }
    const next = !isDarkMode;
    localStorage.setItem('theme', next ? 'dark' : 'light');
    setIsDarkMode(next);
  };

  return (
    <ThemeContext.Provider value={{ isDarkMode, toggleTheme }}>{children}</ThemeContext.Provider>
  );
};
