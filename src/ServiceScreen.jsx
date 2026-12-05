import { Component } from 'react';

const SUPPORT = 'Se il problema continua, scrivi agli admin nel gruppo WhatsApp della lega.';

export function LeagueBrand() {
  return (
    <div className="fcm-brand">
      <img className="fcm-brand__mark" src="/fcm-mark.png" width="88" height="88" alt="" />
      <img className="fcm-brand__name" src="/fcm-wordmark.png" width="75" height="23" alt="FCM" />
      <span className="fcm-brand__label">FantaCalcio Manageriale</span>
    </div>
  );
}

export function LeagueLockup() {
  return (
    <>
      <img className="fcm-lockup__mark" src="/fcm-mark.png" width="32" height="32" alt="" />
      <img className="fcm-lockup__name" src="/fcm-wordmark.png" width="36" height="11" alt="FCM" />
    </>
  );
}

export function ServiceScreen({ code, offline = false, section, progress, artwork, onRetry = () => window.location.reload() }) {
  const failed = Boolean(code || offline);
  const loadingTitle = section ? `Caricamento ${section}` : 'Stiamo aprendo FCM';
  const errorTitle = section ? `Impossibile caricare ${section}` : 'FCM ha riscontrato un problema';
  const title = offline ? 'Connessione assente' : failed ? errorTitle : loadingTitle;
  const message = offline ? 'Controlla la connessione e riprova.' :
    failed ? 'I dati non sono disponibili. Riprova tra poco.' :
      artwork?.loadingMessage || 'Un momento, stiamo caricando i dati della lega.';
  const layout = artwork ? 'fcm-screen fcm-screen--section fcm-screen--illustrated' :
    section ? 'fcm-screen fcm-screen--section' : 'fcm-screen';

  const content = (
    <div className="fcm-status-copy" role={failed ? 'alert' : 'status'}>
      <h1>{title}</h1>
      <p>{message}</p>
      {failed ? (
        <>
          <button type="button" className="fcm-action" onClick={onRetry}>Riprova</button>
          <p className="fcm-guidance">{SUPPORT}</p>
          <small className="fcm-code">Codice FCM-{offline ? 'RETE' : code}</small>
        </>
      ) : progress ? (
        <div className="fcm-section-progress">
          <progress max={progress.total} value={progress.done} aria-label={`Caricamento ${section}`} />
          <span>{progress.done} di {progress.total} caricamenti completati</span>
        </div>
      ) : <span className="fcm-progress" aria-hidden="true" />}
    </div>
  );

  return (
    <main className={layout} data-fcm-theme={artwork?.key} data-fcm-state={failed ? 'error' : 'loading'}>
      <div className="fcm-card">
        {artwork ? (
          <>
            <div className="fcm-status-visual" aria-hidden="true">
              <picture>
                <source media="(max-width: 700px)" srcSet={`/${artwork.image}-small.webp`} />
                <img src={`/${artwork.image}.webp`} alt="" decoding="async" />
              </picture>
            </div>
            <div className="fcm-status-panel">
              <div className="fcm-status-brand">
                <LeagueLockup />
                <span>FantaCalcio Manageriale</span>
              </div>
              {content}
            </div>
          </>
        ) : (
          <>
            <LeagueBrand />
            {content}
          </>
        )}
      </div>
    </main>
  );
}

export class SiteErrorBoundary extends Component {
  state = { failed: false };

  static getDerivedStateFromError() {
    return { failed: true };
  }

  componentDidCatch(error, info) {
    console.error('FCM-APP', error, info.componentStack);
  }

  render() {
    if (this.state.failed) return <ServiceScreen code="APP" offline={!navigator.onLine} />;
    return this.props.children;
  }
}
