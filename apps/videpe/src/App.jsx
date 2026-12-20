import { HashRouter, Routes, Route } from 'react-router-dom';
import { ThemeProvider } from './components/ThemeProvider';
import { ColorBlindProvider } from './components/ColorBlindProvider';
import { ThemedToaster } from './components/ThemedToaster';
import { PatientView } from './pages/PatientView';

function App() {
  return (
    <ThemeProvider>
      <ColorBlindProvider>
        <ThemedToaster />
        <HashRouter>
          <Routes>
            <Route path="/" element={<PatientView />} />
            <Route path="/patient-view" element={<PatientView />} />
            <Route path="*" element={<PatientView />} />
          </Routes>
        </HashRouter>
      </ColorBlindProvider>
    </ThemeProvider>
  );
}

export default App;
