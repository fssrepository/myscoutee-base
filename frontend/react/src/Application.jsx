import React, { useEffect, useState } from 'react';
import { configure } from './runtime/options.js';
import './style.css';

async function bootstrap(environment, options) {
  configure(environment, options);
  const failover = await import('@shared/core/common/demo-failover');
  await failover.prepareDemoFailover();
  const [{ initialize }, { Shell }] = await Promise.all([
    import('./runtime/platform.js'), import('./Shell.jsx')
  ]);
  const services = await initialize();
  failover.prewarmDemoFailover();
  failover.startDemoFailover();
  return { services, Shell };
}

export function Application({ environment, options }) {
  const [result, setResult] = useState();
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    let active = true;
    let app;
    Promise.resolve().then(async () => {
      if (!active) return;
      app = await bootstrap(environment, options);
      if (active) {
        document.documentElement.classList.add('app-bootstrapped');
        setResult(app);
      } else app.services.destroy();
    }).catch(error => {
      console.error(error);
      if (active) {
        window.__myscouteeWarmup?.showFailure?.(options.startupError || 'Unable to start',
          'The app could not finish starting. Please check the network and retry.', error);
        setFailed(true);
      }
    });
    return () => {
      active = false;
      app?.services.destroy();
    };
  }, [environment, options]);

  if (failed) return <p role="alert">{options.startupError || 'Unable to start'}</p>;
  if (!result) return <progress />;
  const { Shell, services } = result;
  return <Shell services={services} environment={environment} options={options} />;
}
