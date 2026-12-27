import React, { useState } from 'react';

export interface Lv1SplashScreenProps {
  statusText: string;
}

export const Lv1SplashScreen: React.FC<Lv1SplashScreenProps> = ({ statusText }) => {
  const [imgFailed, setImgFailed] = useState(false);

  return (
    <div className="lv1-splash-backdrop" role="status" aria-live="polite">
      <div className="lv1-splash-frame">
        {!imgFailed ? (
          <img
            className="lv1-splash-img"
            src="/lv1-assets/splash"
            alt="eMotion LV1"
            draggable={false}
            onError={() => setImgFailed(true)}
          />
        ) : (
          <div className="lv1-splash-fallback" aria-hidden="true">
            <div className="lv1-splash-fallback-brand">eMotion LV1</div>
            <div className="lv1-splash-fallback-sub">MODULAR</div>
          </div>
        )}
        <div className="lv1-splash-status-bar">{statusText}</div>
      </div>
    </div>
  );
};
