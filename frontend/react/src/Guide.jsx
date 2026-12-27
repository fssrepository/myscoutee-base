import React, { useEffect, useMemo, useState } from 'react';
import { Dialog, FloatingLauncher, Indicator } from '@fssrepository/myscoutee-components';
import { useSignal } from './runtime/reactive.js';

export function Guide({ services, context, landing = false }) {
  const guide = landing ? services.landingGuide : services.guide;
  const { tourOptions } = services;
  const [position, setPosition] = useState({ x: 0, y: 0 });
  useEffect(() => guide.registerContext(context), [guide, context]);
  const open = useSignal(guide.popupOpen);
  const visible = useSignal(guide.launcherVisible);
  const busy = useSignal(guide.loading);
  const mode = useSignal(guide.popupMode);
  const tour = useSignal(guide.dialogModel);
  const explanation = useSignal(guide.explanationModel);
  const actions = useMemo(() => ({
    close: () => guide.closePopup(), empty: () => guide.showNoGuide(),
    visibleChange: visible => guide.setTourVisible(visible), stepChange: index => guide.setStepIndex(index)
  }), [guide]);
  useEffect(() => {
    if (context === 'landing.entry') {
      guide.beginVisit();
      if (guide.canOfferLauncherIntroduction()) guide.offerLauncherIntroduction();
    }
    return () => guide.closePopup();
  }, [guide, context]);
  return <app-explanation-launcher>
    {visible && <div className="base-guide floating-launcher-rail" data-guide-surface="landing.guide">
      <div className="explanation-guide-menu" data-guide-field="guide-launcher">
        <FloatingLauncher position={position} onPositionChange={setPosition} onDismissed={() => guide.dismissLauncher()}
          trigger={{ id: 'explanation-guide', icon: 'tips_and_updates', palette: open ? 'brand' : 'neutral-strong',
            action: 'custom', hideLabel: true, ariaLabel: 'explanations' }}
          onItemSelect={({ sourceEvent }) => { sourceEvent.stopPropagation(); guide.openCurrent(); }}/>
      </div>
    </div>}
    {busy && <Indicator state="loading" kind="load-ring"/>}
    {open && !busy && <Dialog zIndex={24061} dialog={mode === 'tour' ?
      { mode, model: tour, options: tourOptions, actions } : { mode: 'explanation', model: explanation, actions }}/>}
  </app-explanation-launcher>;
}
