import './page-loading.css';
import { ServiceScreen } from './ServiceScreen.jsx';
import { hasPendingPageData } from './page-data.js';
import { useOnlineStatus } from './service-status.js';

const squadre = { key: 'squadre', image: 'fcm-squadre' };
const lega = { key: 'lega', image: 'fcm-lega' };
const mercato = { key: 'mercato', image: 'fcm-mercato' };
const artworkBySection = {
  SQUADRE: { ...squadre, loadingMessage: 'Stiamo caricando rose, bilanci e dati delle squadre.' },
  SQUADRA: squadre,
  ROSA: squadre,
  FINANZE: squadre,
  MOVIMENTI: squadre,
  ALLENATORE: squadre,
  INVESTIMENTI: squadre,
  DESCRIZIONE: squadre,
  'BONUS-CLUB': squadre,
  LEGA: { ...lega, loadingMessage: 'Stiamo caricando classifiche, premi e dati della lega.' },
  TORNEI: lega,
  MERCATO: { ...mercato, loadingMessage: 'Stiamo caricando offerte, aste e operazioni di mercato.' },
  CEDIBILI: mercato,
  SVINCOLATI: mercato,
  LISTONE: mercato,
  DESIDERI: mercato,
  'CONFRONTO-ROSE': mercato,
  'CONFRONTO-GIOCATORI': mercato,
};

export function PageLoading({ name, code, sources }) {
  const online = useOnlineStatus();
  const failed = sources.some(source => source.error);
  if (!hasPendingPageData(...sources)) return null;

  const progress = {
    done: sources.reduce((sum, source) => sum + (source.data === null || source.recovering ? source.done : source.total), 0),
    total: sources.reduce((sum, source) => sum + source.total, 0),
  };

  function retry() {
    for (const source of sources) {
      if (source.error) source.refresh();
    }
  }

  return <ServiceScreen section={name} code={failed ? code : undefined} offline={!online} progress={progress}
    artwork={artworkBySection[code]}
    onRetry={failed ? retry : () => window.location.reload()} />;
}
