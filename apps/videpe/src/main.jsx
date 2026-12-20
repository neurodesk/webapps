import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import './index.css';
import './automation.js';
import App from './App.jsx';

import { getShanoirConfig } from '@/shanoir/shanoirConfig';
import { createShanoirUserManager, getAccessToken } from '@/shanoir/shanoirAuth';
import { resolveShanoirLaunch } from '@/shanoir/shanoirLaunch';
import { ShanoirSessionContext } from '@/shanoir/ShanoirSessionContext';
import { ShanoirErrorPage, ShanoirSignInPage } from '@/shanoir/ShanoirLaunchPages';
import { createShanoirClient } from '@/shanoir/shanoirClient';

import { getHostAppConfig } from '@/hostApp/hostAppConfig';
import { getTabStorage, resolveHostAppLaunch } from '@/hostApp/hostAppLaunch';
import { HostAppSessionContext } from '@/hostApp/HostAppSessionContext';
import { HostAppErrorPage } from '@/hostApp/HostAppLaunchPages';
import { createHostAppClient } from '@/hostApp/hostAppClient';

const root = createRoot(document.getElementById('root'));

async function start() {
  const config = getShanoirConfig();
  const userManager = config ? createShanoirUserManager(config) : null;

  const isLaunching = config && /[?&](examinationId|code|error)=/.test(window.location.search);
  if (isLaunching) root.render(<ShanoirSignInPage />);

  const launch = await resolveShanoirLaunch({
    config,
    location: window.location,
    history: window.history,
    baseUrl: import.meta.env.BASE_URL,
    userManager,
  });

  if (launch.status === 'redirecting') return;

  const client =
    launch.status === 'ready'
      ? createShanoirClient({
          apiBase: config.apiBase,
          getAccessToken: () => getAccessToken(userManager),
        })
      : null;

  if (launch.status === 'ready') {
    root.render(
      <StrictMode>
        <ShanoirSessionContext.Provider
          value={{
            client,
            examinationId: launch.examinationId,
          }}
        >
          <App />
        </ShanoirSessionContext.Provider>
      </StrictMode>
    );
    return;
  }

  if (startHostApp()) return;

  root.render(
    <StrictMode>
      <App />
    </StrictMode>
  );
}

function startHostApp() {
  const config = getHostAppConfig();
  if (!config) return false;

  let launch;
  try {
    launch = resolveHostAppLaunch({
      location: window.location,
      history: window.history,
      storage: getTabStorage(),
    });
  } catch (err) {
    root.render(<HostAppErrorPage appName={config.name} error={err} />);
    return true;
  }

  if (launch.status === 'none') return false;

  const client = createHostAppClient({
    apiBase: config.apiBase,
    token: launch.token,
  });

  root.render(
    <StrictMode>
      <HostAppSessionContext.Provider
        value={{
          client,
          appName: config.name,
        }}
      >
        <App />
      </HostAppSessionContext.Provider>
    </StrictMode>
  );
  return true;
}

start().catch((err) => {
  root.render(<ShanoirErrorPage error={err} />);
});
