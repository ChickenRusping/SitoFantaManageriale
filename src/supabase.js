import { createClient } from '@supabase/supabase-js';

// Sovrascrivibili tramite variabili d'ambiente Vite (VITE_SUPABASE_URL /
// VITE_SUPABASE_KEY), così si può puntare a un altro progetto Supabase
// (es. in caso di emergenza) senza toccare il codice.
const SUPABASE_URL = import.meta.env.VITE_SUPABASE_URL || 'https://ougxeheoaifcuetnmgrw.supabase.co';
const SUPABASE_KEY = import.meta.env.VITE_SUPABASE_KEY || 'sb_publishable_ZI75g_AJGpsblAxVDDFBIQ_-tqGXPym';

export const supabase = createClient(SUPABASE_URL, SUPABASE_KEY);

// TEMPORARY DIAGNOSTIC SAFE MODE — 2026-11-06
// Disables Postgres Realtime subscriptions while keeping every normal read/write
// operation available. This isolates the Realtime connection-pool issue seen on
// Nano after login. Set to false only after the stability test is complete.
export const REALTIME_SAFE_MODE = true;

function disabledRealtimeChannel(label = 'disabled') {
  // Creating a channel object does not open a websocket until .subscribe() is called.
  // Returning a real Channel keeps existing cleanup code (removeChannel) safe.
  return supabase.channel(`rt-disabled-${label}-${Math.random().toString(36).slice(2, 8)}`);
}


// ─── OTTIMIZZAZIONE IMMAGINI CLIENT-SIDE ─────────────────────────────────────
// Comprimiamo e convertiamo gli upload in WebP prima di mandarli a Supabase.
// Questo riduce drasticamente Cached Egress e tempi di caricamento.
const IMAGE_UPLOAD_LIMIT_MB = 12;
const WEBP_MIME = 'image/webp';

function safeFileBaseName(name = 'immagine') {
  return String(name)
    .replace(/\.[^.]+$/, '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-zA-Z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 80) || 'immagine';
}

async function canvasToBlob(canvas, type, quality) {
  return await new Promise((resolve) => canvas.toBlob(resolve, type, quality));
}

export async function compressImageFile(file, {
  maxWidth = 1400,
  maxHeight = 1400,
  quality = 0.78,
  outputType = WEBP_MIME,
  suffix = '',
} = {}) {
  if (!file || !file.type?.startsWith('image/')) return file;
  if (file.size > IMAGE_UPLOAD_LIMIT_MB * 1024 * 1024) {
    throw new Error(`Immagine troppo grande: max ${IMAGE_UPLOAD_LIMIT_MB}MB prima della compressione`);
  }

  // SVG/GIF animati non vengono ricodificati bene via canvas: li blocchiamo per evitare file pesanti o rotti.
  if (file.type === 'image/svg+xml' || file.type === 'image/gif') {
    throw new Error('Formato non supportato per upload ottimizzato. Usa PNG, JPG/JPEG o WebP.');
  }

  try {
    const bitmap = await createImageBitmap(file);
    const ratio = Math.min(maxWidth / bitmap.width, maxHeight / bitmap.height, 1);
    const targetWidth = Math.max(1, Math.round(bitmap.width * ratio));
    const targetHeight = Math.max(1, Math.round(bitmap.height * ratio));

    const canvas = document.createElement('canvas');
    canvas.width = targetWidth;
    canvas.height = targetHeight;
    const ctx = canvas.getContext('2d', { alpha: true });
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(bitmap, 0, 0, targetWidth, targetHeight);

    const blob = await canvasToBlob(canvas, outputType, quality);
    if (!blob) throw new Error('Compressione immagine non riuscita');

    const originalBase = safeFileBaseName(file.name);
    const outName = `${originalBase}${suffix}.webp`;
    return new File([blob], outName, { type: outputType, lastModified: Date.now() });
  } catch (err) {
    throw new Error(`Compressione immagine non riuscita: ${err.message}`);
  }
}

async function compressForUpload(file, preset = 'news') {
  const presets = {
    // L'avatar profilo non è mai mostrato oltre i 72px in nessuna pagina
    // dell'app (26-28px in sidebar/header, 72px nella pagina profilo): 500px
    // era enormemente sovradimensionato ed era una delle fonti principali di
    // cached egress, essendo caricato ad ogni prima visita di ogni utente.
    // 160px copre anche schermi retina (72px x2).
    avatar: { maxWidth: 160, maxHeight: 160, quality: 0.78 },
    stemma: { maxWidth: 500, maxHeight: 500, quality: 0.74 },
    stemma_thumb: { maxWidth: 120, maxHeight: 120, quality: 0.7 },
    maglia: { maxWidth: 1200, maxHeight: 1200, quality: 0.76 },
    squadra: { maxWidth: 1400, maxHeight: 1400, quality: 0.78 },
    // La thumb è di gran lunga la più scaricata (una per ogni immagine di ogni
    // post visto nel feed, ad ogni visita — incluse quelle senza cache
    // persistente, es. browser interni di app come Telegram, che riscaricano
    // tutto da zero ignorando il cache-control). Va tenuta il più leggera
    // possibile: nel feed è mostrata al massimo a poche centinaia di px.
    news: { maxWidth: 1280, maxHeight: 1280, quality: 0.72 },
    news_thumb: { maxWidth: 480, maxHeight: 480, quality: 0.6 },
  };
  return await compressImageFile(file, presets[preset] || presets.news);
}

function ensureWebpPath(path) {
  const raw = String(path || `immagini/${Date.now()}.webp`);
  if (/\.[^/.?#]+($|[?#])/.test(raw)) return raw.replace(/\.[^/.?#]+($|[?#])/, '.webp$1');
  return raw.replace(/\/$/, '') + '.webp';
}

function uniqueStoragePath(prefix, baseName = 'immagine') {
  const cleanPrefix = String(prefix || 'immagini').replace(/^\/+|\/+$/g, '');
  const safeBase = safeFileBaseName(baseName);
  const rand = Math.random().toString(36).slice(2, 8);
  return `${cleanPrefix}/${Date.now()}_${rand}_${safeBase}.webp`;
}

function storagePathFromPublicUrl(url, bucket) {
  if (!url) return null;
  try {
    const u = new URL(url);
    const marker = `/storage/v1/object/public/${bucket}/`;
    const idx = u.pathname.indexOf(marker);
    if (idx < 0) return null;
    return decodeURIComponent(u.pathname.slice(idx + marker.length));
  } catch {
    return null;
  }
}

async function removeOldStorageObject(bucket, publicUrl) {
  const oldPath = storagePathFromPublicUrl(publicUrl, bucket);
  if (!oldPath) return;
  try { await supabase.storage.from(bucket).remove([oldPath]); } catch {}
}

// ─── AUTH ─────────────────────────────────────────────────────────────────────

export async function signIn(email, password) {
  const { data, error } = await supabase.auth.signInWithPassword({ email, password });
  if (error) throw error;
  return data;
}

export async function signOut() {
  // Logout solo dal browser/dispositivo corrente: evita di revocare inutilmente
  // le altre sessioni dello stesso account e riduce refresh token invalidi.
  await supabase.auth.signOut({ scope: 'local' });
}

export async function getProfile(userId) {
  const { data, error } = await supabase.from('profiles').select('*').eq('id', userId).single();
  if (error) throw error;
  return data;
}

export async function updateProfile(userId, fields) {
  const { error } = await supabase.from('profiles').update(fields).eq('id', userId);
  if (error) throw error;
}

export async function uploadAvatar(userId, file) {
  if (!file) throw new Error('Nessun file selezionato');
  const optimized = await compressForUpload(file, 'avatar');
  const path = uniqueStoragePath(`avatars/${userId}`, optimized.name);

  const { data: oldProfile } = await supabase.from('profiles').select('avatar_url').eq('id', userId).maybeSingle();

  const { error } = await supabase.storage.from('team-images').upload(path, optimized, {
    upsert: false,
    contentType: optimized.type || WEBP_MIME,
    cacheControl: '31536000',
  });
  if (error) throw error;
  const { data } = supabase.storage.from('team-images').getPublicUrl(path);
  const publicUrl = data.publicUrl;
  await removeOldStorageObject('team-images', oldProfile?.avatar_url);
  return publicUrl;
}

// ─── SQUADRE ──────────────────────────────────────────────────────────────────

export async function getSquadre() {
  const { data, error } = await supabase.from('squadre').select('*').order('name');
  if (error) throw error;
  return data;
}

export async function updateSquadra(name, fields) {
  const { error } = await supabase.from('squadre').update({ ...fields, updated_at: new Date().toISOString() }).eq('name', name);
  if (error) throw error;
}

export function subscribeSquadre(callback) {
  if (REALTIME_SAFE_MODE) return disabledRealtimeChannel('squadre');
  return supabase.channel('squadre-changes')
    .on('postgres_changes', { event: '*', schema: 'public', table: 'squadre' }, callback)
    .subscribe();
}

// ─── ROSA ─────────────────────────────────────────────────────────────────────

// Ricerca giocatori per nome su più squadre in UNA sola query, invece di una
// query per squadra come faceva prima il form nuova trattativa (7 query ad
// ogni digitazione con debounce). Nessun effetto collaterale di vivaio/prestiti
// qui: è solo lettura per la lista risultati, i dati completi e aggiornati si
// caricano con getRosa() solo quando l'utente sceglie effettivamente un giocatore.
export async function cercaGiocatoriInRose(query, squadre) {
  const q = (query || '').trim();
  if (q.length < 2 || !squadre?.length) return [];
  const { data, error } = await supabase
    .from('rosa')
    .select('id, nome, squadra, ruolo, quot, stip, in_vivaio')
    .in('squadra', squadre)
    .eq('in_vivaio', false)
    .ilike('nome', `%${q}%`)
    .limit(30);
  if (error) { console.warn('cercaGiocatoriInRose error:', error.message); return []; }
  return data || [];
}

export async function getRosa(squadra) {
  // Mantiene le automazioni storiche, ma con un gate globale: al massimo una
  // manutenzione vivaio/prestiti ogni 5 minuti per tab, non a ogni lettura.
  try { await runRosaMaintenance(); } catch {}
  const { data, error } = await supabase.from('rosa').select('*').eq('squadra', squadra).order('ruolo');
  if (error) throw error;
  return data;
}

// Manutenzione leggera condivisa: evita che OGNI getRosa/getVivaio scateni
// query aggiuntive. Single-flight + TTL impediscono duplicati nella stessa tab.
let _rosaMaintenancePromise = null;
let _rosaMaintenanceAt = 0;
const ROSA_MAINTENANCE_TTL_MS = 5 * 60 * 1000;
export async function runRosaMaintenance({ force = false } = {}) {
  const now = Date.now();
  if (!force && _rosaMaintenanceAt && now - _rosaMaintenanceAt < ROSA_MAINTENANCE_TTL_MS) {
    return { skipped: true };
  }
  if (_rosaMaintenancePromise) return _rosaMaintenancePromise;

  _rosaMaintenancePromise = (async () => {
    const result = { vivaio: null, rientri: [], errori: [] };
    try { result.vivaio = await processaDecisioniVivaio(); }
    catch (e) { result.errori.push(`Decisioni vivaio: ${e.message}`); }
    try { result.rientri = await processaRientriPrestitoProgrammato(); }
    catch (e) { result.errori.push(`Rientri prestito: ${e.message}`); }
    _rosaMaintenanceAt = Date.now();
    return result;
  })();

  try { return await _rosaMaintenancePromise; }
  finally { _rosaMaintenancePromise = null; }
}


// Riepilogo leggero di TUTTE le rose in un'unica query (niente side-effect
// vivaio/prestiti per squadra): usato per pagine di overview multi-squadra
// dove servono solo i campi necessari al calcolo del Salary Cap.
export async function getRosaLeggeraTutte({ throwOnError = false } = {}) {
  const { data, error } = await supabase.from('rosa')
    .select('squadra, quot, anni_contratto, anni, in_vivaio');
  if (error && throwOnError) throw error;
  if (error) return [];
  return data;
}

// Rosa di UNA squadra ma solo i campi usati dai comparatori/viste rapide
// (niente statistiche gol/assist/rigori/ammonizioni, niente side-effect
// vivaio/prestiti): pensata per ridurre l'egress nelle pagine dove non
// servono i dati completi di getRosa, non per sostituirla ovunque.
export async function getRosaLight(squadra, { throwOnError = false } = {}) {
  const { data, error } = await supabase.from('rosa')
    .select('id, nome, ruolo, anni, quot, quot_reale, media_fantavoto, stip, clausola, anni_contratto, in_vivaio, in_prestito, cedibile_stato')
    .eq('squadra', squadra).order('ruolo');
  if (error && throwOnError) throw error;
  if (error) return [];
  return data;
}

// ─── REGOLAMENTO ROSA (art. 3) ───────────────────────────────────────────────
export function calcolaRosaCompliance(players = []) {
  const rosaAttiva = (players || []).filter(p => !p.in_vivaio);
  const vivaio = (players || []).filter(p => p.in_vivaio);
  const totale = rosaAttiva.length;
  const portieri = rosaAttiva.filter(p => p.ruolo === 'Por').length;
  const movimento = totale - portieri;
  const u21 = rosaAttiva.filter(p => Number(p.anni || 0) > 0 && Number(p.anni || 0) <= 21).length;
  const issues = [];

  if (portieri < 2) issues.push(`Servono almeno 2 portieri: presenti ${portieri}.`);
  if (movimento < 23) issues.push(`Servono almeno 23 giocatori di movimento: presenti ${movimento}.`);
  if (totale > 30) issues.push(`Rosa oltre il massimo: ${totale}/30 giocatori.`);
  const u21Richiesti = totale >= 30 ? 3 : totale === 29 ? 2 : totale === 28 ? 1 : 0;
  if (u21 < u21Richiesti) issues.push(`Con ${totale} giocatori servono almeno ${u21Richiesti} Under-21: presenti ${u21}.`);

  const contaSerieA = {};
  for (const g of rosaAttiva) {
    const club = (g.squadra_serie_a || '').trim();
    if (!club) continue;
    contaSerieA[club] = (contaSerieA[club] || 0) + 1;
  }
  for (const [club, n] of Object.entries(contaSerieA)) {
    if (n > 5) issues.push(`Troppi giocatori del ${club}: ${n}/5.`);
  }
  if (vivaio.length > 2) issues.push(`Vivaio oltre il massimo: ${vivaio.length}/2 giocatori.`);

  return { regolare: issues.length === 0, issues, totale, portieri, movimento, u21, vivaio: vivaio.length, contaSerieA };
}

async function assertRosaDopoAggiunta(squadra, nuovoGiocatore, { ignoreMinimi = true } = {}) {
  if (nuovoGiocatore?.in_vivaio) return;

  const { data: rosa } = await supabase
    .from('rosa')
    .select('*')
    .eq('squadra', squadra)
    .eq('in_vivaio', false);

  const rosaAttuale = rosa || [];
  const playerInEntrata = { ...nuovoGiocatore, in_vivaio: false };
  const futura = [...rosaAttuale, playerInEntrata];

  const checkPrima = calcolaRosaCompliance(rosaAttuale);
  const checkDopo = calcolaRosaCompliance(futura);

  const totalePrima = rosaAttuale.length;
  const totaleDopo = futura.length;

  const blocchi = [];

  // Il tetto di 30 giocatori è sforabile (non blocca più il mercato): resta
  // visibile come irregolarità nella compliance della rosa, ma un'operazione
  // (trattativa, asta, unico interessato) non va più invalidata solo per
  // questo. totaleDopo/totalePrima restano calcolati sopra perché servono
  // comunque al calcolo compliance mostrato altrove.

  // Art. 3.2 (requisito U21): NON blocca più il mercato/le aste — i paletti
  // di composizione rosa sono solo un'irregolarità mostrata nella compliance
  // (vedi calcolaRosaCompliance), mai un impedimento a comprare/vincere un
  // giocatore. Prima questo controllo scattava a prescindere da ignoreMinimi,
  // bloccando anche assegnazioni forzate come la rivelazione di un'asta
  // svincolati, dove non ha senso che l'esito dipenda dai limiti di rosa.

  // Art. 3.3: più di 5 giocatori della stessa squadra reale.
  // Questo limite NON blocca il mercato: serve come irregolarità di rosa/formazione,
  // ma una squadra deve poter comprare/vendere anche se l'operazione tocca o peggiora
  // quel conteggio. Il controllo resta visibile nella compliance della rosa.
  // Quindi qui non aggiungiamo blocchi per `Troppi giocatori del ...`.

  // Gli altri problemi già presenti in rosa non devono impedire una trattativa in entrata
  // se l'operazione non li crea o non li peggiora. Il blocco formazione resta gestito
  // dalla compliance della rosa, non dal mercato.
  if (!ignoreMinimi) {
    for (const msg of checkDopo.issues) {
      if (!checkPrima.issues.includes(msg) && !msg.startsWith('Con ') && !msg.includes('Troppi giocatori')) {
        blocchi.push(msg);
      }
    }
  }

  if (blocchi.length) {
    throw new Error(`Operazione non consentita dal regolamento rosa: ${[...new Set(blocchi)].join(' ')}`);
  }
}

async function assertVivaioDopoAggiunta(squadra, giocatore) {
  const anni = Number(giocatore.anni || 0);
  const quot = Number(giocatore.quot || 0);
  const presenze = Number(giocatore.presenze_voto ?? giocatore.partite ?? giocatore.vivaio_presenze ?? 0);
  if (!(anni > 0 && anni <= 23)) throw new Error(`${giocatore.nome} non è idoneo al vivaio: servono Under-23.`);
  if (quot > 3) throw new Error(`${giocatore.nome} non è idoneo al vivaio: Q${quot}, massimo Q3.`);
  if (presenze > 0) throw new Error(`${giocatore.nome} non è idoneo al vivaio: ha già ${presenze} presenze a voto.`);
  const { count } = await supabase.from('rosa').select('id', { count: 'exact', head: true }).eq('squadra', squadra).eq('in_vivaio', true);
  const limiteVivaio = await _getVivaioLimit(squadra, new Date());
  if ((count || 0) >= limiteVivaio) throw new Error(`Vivaio pieno: massimo ${limiteVivaio} giocatori.`);
}

export async function updateGiocatore(id, fields) {
  const { error } = await supabase.from('rosa').update(fields).eq('id', id);
  if (error) throw error;
  if ('quot' in (fields || {}) || 'quot_reale' in (fields || {}) || 'vivaio_presenze' in (fields || {}) || 'presenze_voto' in (fields || {}) || 'partite' in (fields || {})) {
    try {
      const { data: player } = await supabase.from('rosa').select('*').eq('id', id).single();
      if (player?.in_vivaio) await processaDecisioniVivaio(player.squadra);
    } catch {}
  }
}

// ─── Badge "cedibile" (puramente informativo, nessuna validazione di
// regolamento: comunica agli altri presidenti che un giocatore è sul
// mercato, come già facevano a voce/su WhatsApp) ────────────────────────────
const CEDIBILE_STATI_VALIDI = ['cedibile', 'cedibile_prestito', 'cedibile_definitivo'];
export async function impostaCedibile(giocatoreId, stato, richiesta = null) {
  if (stato && !CEDIBILE_STATI_VALIDI.includes(stato)) throw new Error('Stato cedibile non valido.');
  const { error } = await supabase.from('rosa').update({
    cedibile_stato: stato || null,
    cedibile_richiesta: stato ? (richiesta || null) : null,
  }).eq('id', giocatoreId);
  if (error) throw error;
  if (stato) {
    const { data: player } = await supabase.from('rosa').select('nome, squadra').eq('id', giocatoreId).single();
    if (player) await notificaListaDesideri(player.nome, player.squadra, `${player.squadra} lo ha messo in lista trasferimenti`);
  }
}

export async function getGiocatoriCedibili({ throwOnError = false } = {}) {
  const { data, error } = await supabase.from('rosa')
    .select('id, nome, squadra, ruolo, anni, quot, stip, clausola, squadra_serie_a, cedibile_stato, cedibile_richiesta')
    .not('cedibile_stato', 'is', null).eq('in_vivaio', false)
    .order('squadra', { ascending: true }).order('nome', { ascending: true });
  if (error && throwOnError) throw error;
  if (error) return [];
  return data;
}

export async function insertGiocatore(giocatore) {
  if (giocatore?.in_vivaio) await assertVivaioDopoAggiunta(giocatore.squadra, giocatore);
  else await assertRosaDopoAggiunta(giocatore.squadra, giocatore);
  const { data, error } = await supabase.from('rosa').insert(giocatore).select().single();
  if (error) throw error;
  return data;
}

export async function deleteGiocatore(id) {
  const { error } = await supabase.from('rosa').delete().eq('id', id);
  if (error) throw error;
}

export function subscribeRosa(squadra, callback) {
  if (REALTIME_SAFE_MODE) return disabledRealtimeChannel('rosa');
  return supabase.channel(`rosa-${squadra}`)
    .on('postgres_changes', { event: '*', schema: 'public', table: 'rosa', filter: `squadra=eq.${squadra}` }, callback)
    .subscribe();
}

// ─── OFFERTE ──────────────────────────────────────────────────────────────────

export async function getOfferte() {
  const { data, error } = await supabase.from('offerte').select('*').order('created_at', { ascending: false });
  if (error) throw error;
  return data;
}

export async function insertOfferta(offerta) {
  const { data, error } = await supabase.from('offerte').insert(offerta).select().single();
  if (error) throw error;
  return data;
}

export async function updateOffertaStato(id, stato) {
  const { error } = await supabase.from('offerte').update({ stato, updated_at: new Date().toISOString() }).eq('id', id);
  if (error) throw error;
}

export async function deleteOfferta(id) {
  const { error } = await supabase.from('offerte').delete().eq('id', id);
  if (error) throw error;
}

export function subscribeOfferte(callback) {
  if (REALTIME_SAFE_MODE) return disabledRealtimeChannel('offerte');
  return supabase.channel('offerte-changes')
    .on('postgres_changes', { event: '*', schema: 'public', table: 'offerte' }, callback)
    .subscribe();
}

// ─── CHIAMATE ─────────────────────────────────────────────────────────────────

export async function getChiamate() {
  const { data, error } = await supabase
    .from('chiamate')
    .select('*')
    .order('created_at', { ascending: false });
  if (error) throw error;
  return data;
}

// Recupera tutte le chiamate per un giocatore specifico
export async function getChiamateByGiocatore(nomeGiocatore) {
  const { data } = await supabase
    .from('chiamate')
    .select('*')
    .eq('giocatore', nomeGiocatore)
    .order('created_at', { ascending: true });
  return data || [];
}

// ── Calcola scadenza interesse lato JS (art. 6.4) ─────────────────────────
// La scadenza per manifestare interesse è sempre giovedì alle 20:00 ora
// italiana. Calcoliamo il giorno civile e l'ora usando esplicitamente il fuso
// Europe/Rome (vedi _oraItaliaInUTC) invece di getDay()/setHours() locali,
// gestendo automaticamente il cambio ora legale/solare (CEST/CET) — usare un
// offset fisso (es. sempre UTC+1) sbaglia di un'ora per metà dell'anno.
//
// NOTA: la vecchia implementazione usava Intl/toLocaleString con
// timeZone:'Europe/Rome', che richiede i dati IANA delle timezone
// (full-ICU) nel runtime Node. In ambienti di deploy senza full-ICU questa
// chiamata fallisce silenziosamente e ritorna l'ora UTC invariata, facendo
// collassare l'offset calcolato a 0 — il bug è rimasto invisibile per
// mesi perché "oraItalia - 0" produce comunque un numero plausibile,
// semplicemente sbagliato di 1-2 ore (vedi bug aste del venerdì:
// scadenze salvate 2h avanti). Questa versione calcola l'ora legale UE
// con pura aritmetica (ultima domenica di marzo/ottobre, 01:00 UTC),
// senza alcuna dipendenza da dati timezone del runtime.
function _ultimaDomenicaUTC(year, monthOneIndexed) {
  // Giorno 0 del mese SUCCESSIVO = ultimo giorno del mese richiesto.
  const ultimoGiorno = new Date(Date.UTC(year, monthOneIndexed, 0, 0, 0, 0));
  const giornoSettimana = ultimoGiorno.getUTCDay(); // 0 = domenica
  ultimoGiorno.setUTCDate(ultimoGiorno.getUTCDate() - giornoSettimana);
  return ultimoGiorno;
}
export function _oraItaliaInUTC(dataRef, oraItalia) {
  const year = dataRef.getUTCFullYear();
  const inizioCEST = _ultimaDomenicaUTC(year, 3); // ultima domenica di marzo
  inizioCEST.setUTCHours(1, 0, 0, 0);
  const fineCEST = _ultimaDomenicaUTC(year, 10); // ultima domenica di ottobre
  fineCEST.setUTCHours(1, 0, 0, 0);
  const inCEST = dataRef >= inizioCEST && dataRef < fineCEST;
  const offset = inCEST ? 2 : 1; // +2 CEST (estate), +1 CET (inverno)
  return oraItalia - offset;
}


// questi ultimi usano il fuso del dispositivo di chi chiama, che se diverso da
// quello italiano (telefono con fuso sbagliato, dispositivo non in Italia,
// ecc.) sposta la scadenza salvata di un'ora o più rispetto a quella attesa.
export function calcolaScadenzaInteresse(dataChiamata = new Date()) {
  const d = new Date(dataChiamata);
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: 'Europe/Rome', year: 'numeric', month: '2-digit', day: '2-digit', weekday: 'short'
  }).formatToParts(d);
  const get = t => parts.find(p => p.type === t).value;
  const year = parseInt(get('year'), 10);
  const month = parseInt(get('month'), 10) - 1;
  const day = parseInt(get('day'), 10);
  const dow = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 }[get('weekday')];
  const giorniDaLun = (dow === 0) ? 6 : dow - 1;

  const lunUTC = new Date(Date.UTC(year, month, day - giorniDaLun));
  const gio = new Date(lunUTC);
  gio.setUTCDate(lunUTC.getUTCDate() + 3); // giovedì
  gio.setUTCHours(_oraItaliaInUTC(gio, 20), 0, 0, 0);

  // Se siamo già oltre giovedì 20:00 italiane, vai alla settimana successiva
  // (ricalcola l'ora UTC: un salto di 7 giorni può attraversare il cambio CET/CEST)
  if (d >= gio) {
    gio.setUTCDate(gio.getUTCDate() + 7);
    gio.setUTCHours(_oraItaliaInUTC(gio, 20), 0, 0, 0);
  }
  return gio;
}

// Restituisce l'ora UTC (può essere negativa/>23, va bene per setUTCHours) che
// corrisponde a una certa ora locale italiana in quella data specifica —
// vedi _oraItaliaInUTC sopra, che gestisce già CEST/CET con pura aritmetica.

// Sempre: venerdì della stessa settimana, slot base 11:00 Italia (ora locale
// vera, non un offset UTC fisso — vedi _oraItaliaInUTC)
export function calcolaScadenzaOfferte(scadenzaInteresse) {
  const d = new Date(scadenzaInteresse); // giovedì 20:00 UTC
  const ven = new Date(d);
  ven.setUTCDate(d.getUTCDate() + 1); // giovedì → venerdì
  ven.setUTCHours(_oraItaliaInUTC(ven, 11), 0, 0, 0); // 11:00 Italia (slot base)
  return ven;
}

// Acquisti vivaio aperti dal 01/09 al 31/05 della stagione corrente.
export function isVivaioAcquistiAperti(date = new Date()) {
  const month = date.getMonth(); // 0=gennaio
  return month >= 8 || month <= 4;
}

// ── Inserisce la chiamata principale (tipo='prima') ───────────────────────────
export async function insertChiamata(chiamata) {
  const now = new Date();
  const modalita = await getModalitaSvincolati();
  if (modalita === 'chiuso') throw new Error('Il mercato svincolati è momentaneamente chiuso.');
  if (chiamata?.per_vivaio && !isVivaioAcquistiAperti(now)) throw new Error('Le chiamate per il vivaio sono consentite solo dal 01/09 al 31/05.');
  if (chiamata?.per_vivaio) {
    if (!(Number(chiamata.anni || 0) > 0 && Number(chiamata.anni || 0) <= 23)) throw new Error('Giocatore non idoneo al vivaio: deve essere Under-23.');
    if (Number(chiamata.quot || 0) > 3) throw new Error('Giocatore non idoneo al vivaio: quotazione massima Q3.');
  }
  // Art. 6.3: non si può riacquistare un giocatore svincolato dalla propria squadra
  // prima di 60 giorni, nemmeno se nel frattempo è passato da altri presidenti.
  if (chiamata?.squadra && chiamata?.giocatore) {
    await verificaRiacquistoConsentito(chiamata.squadra, chiamata.giocatore);
  }
  // Salary cap negativo: non ci si può interessare a un nuovo giocatore finché
  // non si rientra in positivo — ma un'asta già "agganciata" prima che lo SC
  // diventasse negativo può comunque completarsi liberamente (nessun controllo
  // in rivelaECompletaAsta): è la sola liquidità a poter fermare l'assegnazione.
  if (chiamata?.squadra) {
    const scChiamante = await _calcolaSalaryCapSquadra(chiamata.squadra);
    if (scChiamante.negativo) {
      throw new Error(`Salary cap negativo (${scChiamante.usato.toFixed(2)}/${scChiamante.limite.toFixed(2)}M): non puoi chiamare nuovi svincolati finché non rientri in positivo.`);
    }
  }
  // Cooldown di 30 minuti tra una chiamata e l'altra fatta dalla STESSA
  // squadra (indipendente per ogni presidente: gli altri possono continuare
  // a chiamare normalmente). Riguarda solo l'atto di chiamare per primo un
  // nuovo svincolato, non il manifestare interesse su una chiamata altrui.
  if (chiamata?.squadra) {
    const { data: ultimaChiamata } = await supabase
      .from('chiamate')
      .select('created_at')
      .eq('squadra', chiamata.squadra)
      .eq('tipo', 'prima')
      .order('created_at', { ascending: false })
      .limit(1);
    const ultima = ultimaChiamata?.[0]?.created_at ? new Date(ultimaChiamata[0].created_at) : null;
    if (ultima) {
      const minutiTrascorsi = (now.getTime() - ultima.getTime()) / 60000;
      if (minutiTrascorsi < 30) {
        const minutiRimasti = Math.ceil(30 - minutiTrascorsi);
        throw new Error(`Devi attendere ${minutiRimasti} minuti prima di poter chiamare un altro svincolato (cooldown di 30' dall'ultima chiamata).`);
      }
    }
  }
  // In modalità libera: 48h fisse dalla chiamata, nessun vincolo di giorno/orario.
  // In modalità normale: le finestre di calendario restano quelle di sempre
  // (l'enforcement in UI resta invariato, qui si calcola solo la scadenza).
  const scadenzaInteresse = modalita === 'libero' ? calcolaScadenzaInteresseLibero(now) : calcolaScadenzaInteresse(now);
  const payload = {
    ...chiamata,
    tipo: 'prima',
    stato: 'aperta',
    modalita,
    scadenza_interesse: scadenzaInteresse.toISOString(),
  };
  let { data, error } = await supabase.from('chiamate').insert(payload).select().single();
  if (error && isMissingColumnError(error)) {
    // Colonna 'modalita' non ancora migrata: riprova senza (la modalità libera
    // funziona comunque grazie alla scadenza_interesse già calcolata a 48h,
    // solo creaAstaDaChiamate non saprà distinguere in modo esplicito — vedi lì).
    const { modalita: _drop, ...fallbackPayload } = payload;
    ({ data, error } = await supabase.from('chiamate').insert(fallbackPayload).select().single());
  }
  if (error) throw error;
  return data;
}

// ── Aggiunge un interesse (tipo='interesse') ──────────────────────────────────
export async function aggiungiInteresse(nomeGiocatore, squadra, perVivaio = false) {
  const modalita = await getModalitaSvincolati();
  if (modalita === 'chiuso') throw new Error('Il mercato svincolati è momentaneamente chiuso.');
  if (perVivaio && !isVivaioAcquistiAperti()) throw new Error('Gli interessamenti per il vivaio sono consentiti solo dal 01/09 al 31/05.');
  // Recupera la chiamata principale per avere la scadenza_interesse
  const { data: primaria } = await supabase
    .from('chiamate')
    .select('*')
    .eq('giocatore', nomeGiocatore)
    .eq('tipo', 'prima')
    .single();
  if (!primaria) throw new Error('Chiamata principale non trovata');
  if (perVivaio) {
    if (!(Number(primaria.anni || 0) > 0 && Number(primaria.anni || 0) <= 23)) throw new Error('Giocatore non idoneo al vivaio: deve essere Under-23.');
    if (Number(primaria.quot || 0) > 3) throw new Error('Giocatore non idoneo al vivaio: quotazione massima Q3.');
  }
  await verificaRiacquistoConsentito(squadra, nomeGiocatore);
  if (new Date() > new Date(primaria.scadenza_interesse))
    throw new Error('Scadenza interesse superata');
  // Salary cap negativo: stesso vincolo della chiamata principale (vedi insertChiamata).
  const scInteressato = await _calcolaSalaryCapSquadra(squadra);
  if (scInteressato.negativo) {
    throw new Error(`Salary cap negativo (${scInteressato.usato.toFixed(2)}/${scInteressato.limite.toFixed(2)}M): non puoi interessarti a nuovi svincolati finché non rientri in positivo.`);
  }

  // Controlla duplicati
  const { data: gia } = await supabase.from('chiamate')
    .select('id').eq('giocatore', nomeGiocatore).eq('squadra', squadra);
  if (gia?.length) throw new Error('Hai già manifestato interesse per questo giocatore');

  const payload = {
    giocatore: nomeGiocatore,
    ruolo: primaria.ruolo,
    quot: primaria.quot,
    squadra,
    tipo: 'interesse',
    stato: 'aperta',
    per_vivaio: perVivaio,
    modalita: primaria.modalita || modalita,
    scadenza_interesse: primaria.scadenza_interesse,
  };
  let { data, error } = await supabase.from('chiamate').insert(payload).select().single();
  if (error && isMissingColumnError(error)) {
    const { modalita: _drop, ...fallbackPayload } = payload;
    ({ data, error } = await supabase.from('chiamate').insert(fallbackPayload).select().single());
  }
  if (error) throw error;
  return data;
}

export async function deleteChiamata(id, { forceAdmin = false, motivoAdmin = '' } = {}) {
  const { data: chiamata } = await supabase
    .from('chiamate')
    .select('id, giocatore, squadra, stato, tipo')
    .eq('id', id)
    .single();

  // Art. 6.4: in generale non è possibile ritirarsi dall'interesse.
  // L'eliminazione manuale resta consentita solo come azione admin esplicita
  // per infortuni/motivazioni speciali. Le pulizie automatiche post-asta usano
  // query dirette e non passano da questa funzione.
  if (chiamata && ['aperta', 'in_asta'].includes(chiamata.stato) && !forceAdmin) {
    throw new Error('Non è possibile ritirare un interesse già dichiarato. Serve approvazione admin per infortunio o motivazioni speciali.');
  }

  const { error } = await supabase.from('chiamate').delete().eq('id', id);
  if (error) throw error;

  if (forceAdmin && chiamata) {
    await supabase.from('audit_log').insert({
      azione: 'ritiro_interesse_admin',
      entita: 'chiamate',
      entita_id: String(id),
      squadra: chiamata.squadra,
      descrizione: `Ritiro interesse admin: ${chiamata.giocatore}${motivoAdmin ? ' — ' + motivoAdmin : ''}`,
      created_at: new Date().toISOString(),
    }).then(() => null);
  }
}

export function subscribeChiamate(callback) {
  if (REALTIME_SAFE_MODE) return disabledRealtimeChannel('chiamate');
  return supabase.channel('chiamate-changes')
    .on('postgres_changes', { event: '*', schema: 'public', table: 'chiamate' }, callback)
    .subscribe();
}


// ─── MOVIMENTI ────────────────────────────────────────────────────────────────

export async function getMovimenti(squadra, { dataMin } = {}) {
  // Ordina per data e, a parità di giorno, per l'istante esatto di
  // creazione: prima ordinava solo per data (senza orario), quindi più
  // movimenti nello stesso giorno restavano nell'ordine casuale in cui li
  // restituiva il DB, non dal più recente al meno recente.
  // dataMin (opzionale): limita lo storico scaricato — usarlo sempre che il
  // chiamante non abbia davvero bisogno di TUTTA la storia della squadra
  // (l'egress cresce senza limiti stagione dopo stagione altrimenti).
  let q = supabase.from('movimenti').select('*').eq('squadra', squadra);
  if (dataMin) q = q.gte('data', dataMin);
  let { data, error } = await q.order('data', { ascending: false }).order('created_at', { ascending: false });
  if (error && isMissingColumnError(error)) {
    let q2 = supabase.from('movimenti').select('*').eq('squadra', squadra);
    if (dataMin) q2 = q2.gte('data', dataMin);
    ({ data, error } = await q2.order('data', { ascending: false }));
  }
  if (error) throw error;
  return data;
}

// ─── LOGICA ESCLUSIONE FPF (centralizzata) ────────────────────────────────────
// Art. 7.3: esclusi stipendi mensili e guadagni giornata.
// Escluse anche penalità legate alla giornata (non sono operazioni di mercato).
function isFPFEscluso(descrizione) {
  if ((descrizione || '').startsWith('[~FPF]')) return true;
  const d = (descrizione || '').toLowerCase().trim();
  return (
    // Stipendi mensili
    d.startsWith('stipendi ') ||
    d.startsWith('pagamento stipendi') ||
    d.startsWith('paga stipendi') ||
    d === 'stipendi' ||
    d.includes('stipendi mensil') ||
    d.includes('pagamento mensile stipendi') ||
    // Guadagni giornata (tutte le varianti)
    d.startsWith('guadagno giornata') ||
    d.startsWith('guadagni giornata') ||
    d.startsWith('guad. giornata') ||
    d.startsWith('guad giornata') ||
    // Guadagno stadio mensile
    d.startsWith('guadagno stadio') ||
    d.startsWith('stadio mensile') ||
    d.includes('guadagno mensile stadio') ||
    d.includes('entrate stadio') ||
    d.includes('entrata stadio') ||
    // Tasse settimanali
    d.startsWith('tassa settimanale') ||
    d.includes('tassa sett') ||
    d.startsWith('tasse settimanali') ||
    // Stipendi (già coperti ma aggiungiamo varianti da control room)
    d.includes('stipendi applicati') ||
    d.includes('stipendi mensili') ||
    // TUTTE le penalità (non sono operazioni di mercato)
    d.startsWith('penalt') ||      // penalità, penalita, penalty...
    d.startsWith('penalit') ||     // variante senza à
    d.startsWith('multa') ||       // multa giornata, multa regolamento...
    d.startsWith('sanzione') ||
    d.includes('penalizzazione') ||
    // Premi e rimborsi obiettivi (non sono operazioni di mercato)
    d.startsWith('premio ') ||        // Premio 19ª, Premio finale, Premio coppa, Premio indiv...
    d.startsWith('vincitor') ||       // Vincitore Coppa, Vincitore Campionato...
    d.startsWith('miglior') ||        // Miglior Assist-man, Miglior Marcatore...
    d.startsWith('primo in ') ||      // Primo in gol schierati...
    d.startsWith('maggior ') ||       // Maggior ammonizioni, Maggior espulsioni...
    d.includes('u-21 migliorat') ||   // U-21 migliorato di più...
    d.includes('obiettivo') ||        // guadagno/penale obiettivo allenatore, ds, dg
    d.startsWith('riscossione invest') || // Riscossione investimento
    d.startsWith('guadagno invest') ||    // Guadagno investimento
    d.startsWith('investimento:') ||      // Nuovi tracker per meccanica (contatore economico, traguardo giocatore)
    d.startsWith('storno:') ||            // Storni/correzioni manuali (annulla evento, correzioni admin) — mai operazioni di mercato
    // Iscrizione campionato (quota obbligatoria di lega, non un'operazione di mercato)
    d.startsWith('iscrizione campionato') ||
    d.startsWith('iscrizione al campionato') ||
    // Costo mantenimento vivaio (art. 3.4.4): quota fissa obbligatoria per tutti, non un'operazione di mercato
    d.startsWith('costo mantenimento vivaio')
  );
}

// Carica movimenti nel semestre FPF con flag isEscluso già calcolato
export async function getMovimentiFPF(squadra, inizioStr, fineStr, { throwOnError = false } = {}) {
  const { data, error } = await supabase
    .from('movimenti')
    .select('id, data, descrizione, entrata, uscita')
    .eq('squadra', squadra)
    .gte('data', inizioStr)
    .lte('data', fineStr)
    .order('data', { ascending: false });

  if (error && throwOnError) throw error;
  return (data || []).map(m => {
    const manuale = (m.descrizione || '').startsWith('[~FPF]');
    const escluso = isFPFEscluso(m.descrizione);
    const contributo = escluso ? 0 : parseFloat((Number(m.uscita || 0) - Number(m.entrata || 0)).toFixed(2));
    const descrizioneDisplay = manuale ? m.descrizione.replace('[~FPF] ', '').replace('[~FPF]', '') : m.descrizione;
    return { ...m, escluso, manuale, contributo, descrizioneDisplay };
  });
}

export async function toggleFPFEsclusione(id, descrizione, escludi) {
  const nuova = escludi
    ? '[~FPF] ' + descrizione.replace('[~FPF] ', '').replace('[~FPF]', '').trim()
    : descrizione.replace('[~FPF] ', '').replace('[~FPF]', '').trim();
  const { error } = await supabase.from('movimenti').update({ descrizione: nuova }).eq('id', id);
  if (error) throw error;
  return nuova;
}

export async function insertMovimento(movimento) {
  const { data, error } = await supabase.from('movimenti').insert(movimento).select().single();
  if (error) throw error;
  return data;
}

export async function updateMovimento(id, fields) {
  const payload = { ...fields };
  if ('entrata' in payload && (payload.entrata === '' || payload.entrata === undefined)) payload.entrata = null;
  if ('uscita' in payload && (payload.uscita === '' || payload.uscita === undefined)) payload.uscita = null;
  const { data, error } = await supabase.from('movimenti').update(payload).eq('id', id).select().single();
  if (error) throw error;
  return data;
}

export async function deleteMovimento(id) {
  const { error } = await supabase.from('movimenti').delete().eq('id', id);
  if (error) throw error;
}

export function subscribeMovimenti(squadra, callback) {
  if (REALTIME_SAFE_MODE) return disabledRealtimeChannel('movimenti');
  return supabase.channel(`movimenti-${squadra}`)
    .on('postgres_changes', { event: '*', schema: 'public', table: 'movimenti', filter: `squadra=eq.${squadra}` }, callback)
    .subscribe();
}

export function subscribeMovimentiAll(callback) {
  if (REALTIME_SAFE_MODE) return disabledRealtimeChannel('movimentiall');
  return supabase.channel('movimenti-all')
    .on('postgres_changes', { event: '*', schema: 'public', table: 'movimenti' }, callback)
    .subscribe();
}

// ─── QUOTE ────────────────────────────────────────────────────────────────────

export async function updateQuote(squadra, fields) {
  const { error } = await supabase
    .from('squadre')
    .update({ ...fields, updated_at: new Date().toISOString() })
    .eq('name', squadra);
  if (error) throw error;
}

// ─── STIPENDI ─────────────────────────────────────────────────────────────────

export async function calcolaSalaryCap(squadra) {
  const { data, error } = await supabase.from('rosa').select('stip, in_vivaio').eq('squadra', squadra);
  if (error) throw error;
  return (data || [])
    .filter(p => !p.in_vivaio)
    .reduce((s, p) => s + Number(p.stip || 0), 0);
}

export async function pagaStipendi(squadra, totalStip, bilancioAttuale) {
  const rata = parseFloat((totalStip / 12).toFixed(2));
  const nuovoBilancio = parseFloat((bilancioAttuale - rata).toFixed(2));
  const oggi = getOggiLocale();
  const mese = new Date().toLocaleString('it-IT', { month: 'long', year: 'numeric' });
  await supabase.from('movimenti').insert({ squadra, descrizione: `Pagamento stipendi ${mese}`, entrata: null, uscita: rata, data: oggi });
  const { error } = await supabase.from('squadre').update({ bilancio: nuovoBilancio, salary_used: totalStip }).eq('name', squadra);
  if (error) throw error;
  return { rata, nuovoBilancio };
}

export async function aggiornaSCNegativo(squadra, scUsato, oggi, limiteCap = SALARY_CAP) {
  // Art. 4.3.2: nei mesi di giugno e luglio il salary cap può essere negativo senza penalità/blocco.
  const dataRef = oggi ? new Date(`${oggi}T12:00:00`) : new Date();
  if (isMeseEsenteSalaryCap(dataRef)) {
    await supabase.from('squadre').update({ sc_negativo_dal: null, mercato_bloccato: false }).eq('name', squadra);
    return { esente: true };
  }

  if (scUsato > limiteCap) {
    const { data } = await supabase.from('squadre').select('sc_negativo_dal').eq('name', squadra).single();
    if (!data?.sc_negativo_dal) {
      await supabase.from('squadre').update({ sc_negativo_dal: oggi, mercato_bloccato: true }).eq('name', squadra);
    }
  } else {
    await supabase.from('squadre').update({ sc_negativo_dal: null, mercato_bloccato: false }).eq('name', squadra);
  }
  return { esente: false };
}

export async function getContrattiInScadenza(squadra) {
  // Solo i giocatori al 2° anno di contratto (fine biennio — devono scegliere se rinnovare, art. 4.8)
  const { data, error } = await supabase.from('rosa').select('*')
    .eq('squadra', squadra)
    .eq('anni_contratto', 2)
    .eq('in_vivaio', false)
    .or('in_prestito.is.null,in_prestito.eq.false');
  if (error) throw error;
  return data || [];
}

// ─── CLUB IDENTITY ────────────────────────────────────────────────────────────

export async function getClubIdentity(squadra, { throwOnError = false } = {}) {
  const { data, error } = await supabase.from('club_identity').select('*').eq('squadra', squadra).limit(1);
  if (error && throwOnError) throw error;
  return data?.[0] ?? null;
}

// Fetch tutte le identity in un colpo solo (per arricchire mergedTeams con stemmi)
export async function getAllClubIdentities({ throwOnError = false } = {}) {
  const { data, error } = await supabase.from('club_identity').select('squadra, stemma_url, stemma_thumb_url, maglia_casa_url, maglia_trasferta_url, maglia_terza_url');
  if (error && throwOnError) throw error;
  if (error) return [];
  return data || [];
}

export async function updateClubIdentity(squadra, fields) {
  // upsert: se la riga non esiste la crea
  const { error } = await supabase.from('club_identity')
    .upsert({ squadra, ...fields, updated_at: new Date().toISOString() }, { onConflict: 'squadra' });
  if (error) throw error;
}

// ── UPLOAD IMMAGINI SQUADRA ──────────────────────────────────────────────────
// kind: 'stemma' | 'maglia_casa' | 'maglia_trasferta' | 'maglia_terza'
export async function uploadImmagineSquadra(squadra, file, kind) {
  if (!file) throw new Error('Nessun file selezionato');

  const fieldMap = {
    stemma: 'stemma_url',
    maglia_casa: 'maglia_casa_url',
    maglia_trasferta: 'maglia_trasferta_url',
    maglia_terza: 'maglia_terza_url',
  };
  const col = fieldMap[kind];
  if (!col) throw new Error('Tipo immagine non valido');

  const preset = kind === 'stemma' ? 'stemma' : 'maglia';
  const optimized = await compressForUpload(file, preset);
  // Lo stemma viene mostrato quasi ovunque a 20-50px (TeamAvatar): generiamo anche
  // una thumbnail leggera così non si scarica la versione da 500px in ogni lista/tabella.
  const optimizedThumb = kind === 'stemma' ? await compressForUpload(file, 'stemma_thumb') : null;

  // Filename univoco + cache lunga: quando si cambia immagine cambia URL, senza ?v=Date.now().
  const slug = squadra.toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
  const path = uniqueStoragePath(`${slug}/${kind}`, optimized.name);
  const thumbCol = kind === 'stemma' ? 'stemma_thumb_url' : null;
  const { data: oldIdentity } = await supabase.from('club_identity').select(`${col}${thumbCol ? `, ${thumbCol}` : ''}`).eq('squadra', squadra).maybeSingle();
  const oldUrl = oldIdentity?.[col];
  const oldThumbUrl = thumbCol ? oldIdentity?.[thumbCol] : null;

  const { error: uploadErr } = await supabase.storage
    .from('team-images')
    .upload(path, optimized, {
      cacheControl: '31536000',
      upsert: false,
      contentType: optimized.type || WEBP_MIME,
    });
  if (uploadErr) throw uploadErr;

  const { data: urlData } = supabase.storage.from('team-images').getPublicUrl(path);
  const publicUrl = urlData?.publicUrl || null;
  if (!publicUrl) throw new Error('Impossibile ottenere URL pubblico');

  const updateFields = { [col]: publicUrl };

  if (optimizedThumb) {
    const thumbPath = path.replace(/\.webp$/, '_thumb.webp');
    const { error: thumbErr } = await supabase.storage
      .from('team-images')
      .upload(thumbPath, optimizedThumb, {
        cacheControl: '31536000',
        upsert: false,
        contentType: optimizedThumb.type || WEBP_MIME,
      });
    if (thumbErr) throw thumbErr;
    const { data: thumbUrlData } = supabase.storage.from('team-images').getPublicUrl(thumbPath);
    updateFields[thumbCol] = thumbUrlData?.publicUrl || null;
  }

  await updateClubIdentity(squadra, updateFields);
  await removeOldStorageObject('team-images', oldUrl);
  if (oldThumbUrl) await removeOldStorageObject('team-images', oldThumbUrl);
  return publicUrl;
}

// Rimuovi immagine (setta URL a null)
export async function rimuoviImmagineSquadra(squadra, kind) {
  const fieldMap = {
    stemma: 'stemma_url',
    maglia_casa: 'maglia_casa_url',
    maglia_trasferta: 'maglia_trasferta_url',
    maglia_terza: 'maglia_terza_url',
  };
  const col = fieldMap[kind];
  if (!col) throw new Error('Tipo immagine non valido');
  const updateFields = { [col]: null };
  if (kind === 'stemma') updateFields.stemma_thumb_url = null;
  await updateClubIdentity(squadra, updateFields);
}

// ─── OBIETTIVI ────────────────────────────────────────────────────────────────

export async function getObiettivi(squadra) {
  const { data, error } = await supabase.from('obiettivi').select('*').eq('squadra', squadra).order('ordine');
  if (error) return [];
  return data;
}

export async function updateObiettivo(id, fields) {
  const { error } = await supabase.from('obiettivi').update({ ...fields, updated_at: new Date().toISOString() }).eq('id', id);
  if (error) throw error;
}

export async function insertObiettivo(obj) {
  const { data, error } = await supabase.from('obiettivi').insert(obj).select().single();
  if (error) throw error;
  return data;
}

export async function deleteObiettivo(id) {
  const { error } = await supabase.from('obiettivi').delete().eq('id', id);
  if (error) throw error;
}

export function subscribeObiettivi(squadra, callback) {
  if (REALTIME_SAFE_MODE) return disabledRealtimeChannel('obiettivi');
  return supabase.channel(`obiettivi-${squadra}`)
    .on('postgres_changes', { event: '*', schema: 'public', table: 'obiettivi', filter: `squadra=eq.${squadra}` }, callback)
    .subscribe();
}

// ─── LISTA DESIDERI ─────────────────────────────────────────────────────────
// Personale per squadra: nessun altro presidente (né l'admin) può leggerla.

export async function getListaDesideri(squadra, { throwOnError = false } = {}) {
  const { data, error } = await supabase.from('lista_desideri').select('*').eq('squadra', squadra).order('created_at', { ascending: false });
  if (error && throwOnError) throw error;
  if (error) return [];
  return data;
}

export async function insertListaDesiderio(squadra, giocatore, note = '') {
  const { data, error } = await supabase.from('lista_desideri').insert({ squadra, giocatore, note }).select().single();
  if (error) throw error;
  return data;
}

export async function updateListaDesiderioNote(id, note) {
  const { error } = await supabase.from('lista_desideri').update({ note }).eq('id', id);
  if (error) throw error;
}

export async function deleteListaDesiderio(id) {
  const { error } = await supabase.from('lista_desideri').delete().eq('id', id);
  if (error) throw error;
}

export function subscribeListaDesideri(squadra, callback) {
  if (REALTIME_SAFE_MODE) return disabledRealtimeChannel('listadesideri');
  return supabase.channel(`lista_desideri-${squadra}`)
    .on('postgres_changes', { event: '*', schema: 'public', table: 'lista_desideri', filter: `squadra=eq.${squadra}` }, callback)
    .subscribe();
}

// ─── TRATTATIVE ───────────────────────────────────────────────────────────────
// Tabella: trattative (sostituisce/estende offerte con logica regolamento)

export async function getTrattative({ throwOnError = false } = {}) {
  const { data, error } = await supabase.from('trattative').select('*').order('created_at', { ascending: false });
  if (error && throwOnError) throw error;
  if (error) return [];
  return data;
}

export async function insertTrattativa(t) {
  _validazioneEconomicaTrattativa(t);
  // Le offerte fuori mercato sono ammesse adesso, ma il prestito non può
  // scadere prima (o lo stesso giorno) dell'apertura effettiva del mercato.
  if (String(t.tipo||'').startsWith('prestito') && t.scadenza_prestito) {
    const avvio = getStatoMercatoRegolamento(new Date()).aperto ? new Date() : getProssimaAperturaMercato(new Date());
    const partenza = `${avvio.getFullYear()}-${String(avvio.getMonth()+1).padStart(2,'0')}-${String(avvio.getDate()).padStart(2,'0')}`;
    if (t.scadenza_prestito <= partenza) throw new Error(`Scadenza prestito non valida: il trasferimento è previsto dal ${partenza}.`);
  }

  // Un giocatore attualmente in prestito è "in limbo": non può essere oggetto
  // di nessuna trattativa (né dal cedente né dal ricevente) finché non torna
  // definitivamente in una delle due rose (rientro o riscatto).
  if (t.giocatore && t.a_squadra) {
    const { data: targetRows } = await supabase.from('rosa')
      .select('in_prestito').eq('squadra', t.a_squadra).ilike('nome', t.giocatore).limit(1);
    if (targetRows?.[0]?.in_prestito) {
      throw new Error(`${t.giocatore} è attualmente in prestito: non può essere oggetto di trattative finché non rientra o viene riscattato.`);
    }
  }

  const payload = { ...t };
  if (String(payload.tipo || '').startsWith('prestito') && !payload.scadenza_prestito) {
    const from = getStatoMercatoRegolamento(new Date()).aperto ? new Date() : getProssimaAperturaMercato(new Date());
    payload.scadenza_prestito = _prossimaScadenzaPrestitoValida(from);
  }

  if (payload.tipo === 'clausola') {
    const quot = _numero(payload.quot_giocatore ?? payload.quota_giocatore ?? payload.quot, 0);
    const clausola = await _calcolaClausolaPerSquadra(payload.a_squadra || payload.squadra || '', quot, new Date());
    if (quot > 0 && Math.abs(_numero(payload.prezzo) - clausola) > 0.01) {
      throw new Error(`Clausola non valida: deve essere pari alla clausola regolamentare (${clausola.toFixed(2)}M).`);
    }
  }

  // "oneroso" non serve a niente fuori dai prestiti con riscatto (diritto/
  // obbligo): non includerlo per gli altri tipi, così una trattativa normale
  // (cessione, clausola, prestito secco) non dipende dall'esistenza di quella
  // colonna. Se anche così la colonna manca ancora (migrazione non applicata)
  // e serve davvero (diritto/obbligo), ripieghiamo comunque sull'insert senza
  // il campo piuttosto che bloccare del tutto l'offerta.
  if (!['prestito_diritto', 'prestito_obbligo', 'prestito_condizionato'].includes(payload.tipo)) {
    delete payload.oneroso;
  }

  let { data, error } = await supabase.from('trattative').insert(payload).select().single();
  if (error && isMissingColumnError(error) && 'oneroso' in payload) {
    const { oneroso: _drop, ...fallbackPayload } = payload;
    ({ data, error } = await supabase.from('trattative').insert(fallbackPayload).select().single());
  }
  if (error) throw error;
  return data;
}

export async function updateTrattativa(id, fields) {
  const { error } = await supabase.from('trattative').update({ ...fields, updated_at: new Date().toISOString() }).eq('id', id);
  if (error) throw error;
}

export function getDestinatarioTrattativa(t) {
  return t.risposta_da || (t.stato === 'controproposta' || t.offerta_spontanea ? t.da_squadra : t.a_squadra);
}

export async function rispondiTrattativaMercato(t, azione, prezzo = null) {
  const { data, error } = await supabase.rpc('mercato_risposta', {
    p_id: t.id, p_azione: azione, p_aggiornata_at: t.updated_at ?? null, p_prezzo: prezzo,
  });
  if (error) throw error;
  if (data?.errore) throw new Error(data.errore);
  return data;
}

export async function deleteTrattativa(id) {
  const { error } = await supabase.from('trattative').delete().eq('id', id);
  if (error) throw error;
}

export function subscribeTrattative(callback) {
  if (REALTIME_SAFE_MODE) return disabledRealtimeChannel('trattative');
  return supabase.channel('trattative-changes')
    .on('postgres_changes', { event: '*', schema: 'public', table: 'trattative' }, callback)
    .subscribe();
}

// ─── ASTE ─────────────────────────────────────────────────────────────────────
export async function getAste({ throwOnError = false } = {}) {
  const { data, error } = await supabase.from('aste').select('*').order('created_at', { ascending: false });
  if (error && throwOnError) throw error;
  if (error) return [];
  return data;
}

export async function insertAsta(a) {
  const quot = _numero(a.quot ?? a.quot_giocatore ?? a.quota_giocatore, 0);
  const tipo = a.tipo || a.modalita || 'rialzo';
  const prezzoBase = _numero(a.prezzo_base ?? a.prezzo_corrente ?? a.prezzo, 0);
  if (quot > 0 && tipo === 'rialzo' && prezzoBase < quot / 2) {
    throw new Error(`Asta a rialzo non valida: prezzo base minimo ½ quotazione (${(quot/2).toFixed(2)}M).`);
  }
  if (quot > 0 && tipo === 'discesa' && prezzoBase < quot / 2) {
    throw new Error(`Asta a discesa non valida: il prezzo non può partire sotto ½ quotazione (${(quot/2).toFixed(2)}M).`);
  }
  const { data, error } = await supabase.from('aste').insert(a).select().single();
  if (error) throw error;
  return data;
}

export async function updateAsta(id, fields) {
  // Validazioni minime backend per aste proprietario: no rilanci nulli/negativi e no prezzo sotto ½Q se noto.
  if (fields && ('offerta_corrente' in fields || 'prezzo_corrente' in fields || 'prezzo' in fields)) {
    const val = _numero(fields.offerta_corrente ?? fields.prezzo_corrente ?? fields.prezzo, 0);
    if (val <= 0) throw new Error('Offerta/prezzo asta non valido.');
  }
  const { error } = await supabase.from('aste').update({ ...fields, updated_at: new Date().toISOString() }).eq('id', id);
  if (error) throw error;
}

// ── Rilancio su asta a rialzo con lock ottimistico ────────────────────────────
// Legge il prezzo attuale direttamente dal DB (non da uno stato client che
// potrebbe essere qualche secondo indietro) e applica l'aggiornamento solo se
// nessun altro ha già rilanciato nel frattempo. Senza questo controllo, due
// rilanci quasi simultanei basati su un prezzo "vecchio" potrebbero far
// risultare vincitore chi ha offerto per ultimo anche senza aver davvero
// rilanciato sopra al prezzo reale.
export async function piazzaOffertaRialzo(astaId, squadra, { nuovaScadenza, incremento = 0.1 } = {}) {
  const { data: asta, error: e1 } = await supabase.from('aste').select('*').eq('id', astaId).single();
  if (e1 || !asta) throw new Error('Asta non trovata');
  if (asta.stato !== 'attiva') throw new Error('Questa asta non è più attiva.');
  if (asta.proprietario === squadra) throw new Error('Non puoi offrire sulla tua stessa asta.');
  if (asta.miglior_offerente === squadra) throw new Error('Sei già il miglior offerente su questa asta.');

  const offertaAttualeLetta = Number(asta.offerta_attuale || 0);
  const nuovaOfferta = parseFloat((offertaAttualeLetta + incremento).toFixed(2));

  const { data: updated, error } = await supabase.from('aste')
    .update({
      offerta_attuale: nuovaOfferta,
      miglior_offerente: squadra,
      ultima_offerta_at: new Date().toISOString(),
      scadenza_asta: nuovaScadenza,
      updated_at: new Date().toISOString(),
    })
    .eq('id', astaId)
    .eq('offerta_attuale', offertaAttualeLetta) // fallisce se qualcuno ha rilanciato nel frattempo
    .select();
  if (error) throw error;
  if (!updated?.length) throw new Error('Qualcuno ha rilanciato proprio ora — ricarica per vedere il nuovo prezzo e riprova.');
  return updated[0];
}

// ── Assegnazione vincitore con lock ottimistico ───────────────────────────────
// Usata sia per "Acquista ora" (discesa) sia per la chiusura manuale di un'asta
// a rialzo: garantisce che due acquisti/chiusure quasi simultanei non possano
// entrambi "vincere" lo stesso giocatore.
export async function assegnaAsta(astaId, vincitore, prezzoFinale) {
  const { data: updated, error } = await supabase.from('aste')
    .update({ stato: 'aggiudicata', vincitore, prezzo_finale: prezzoFinale, updated_at: new Date().toISOString() })
    .eq('id', astaId)
    .eq('stato', 'attiva') // fallisce se già assegnata/chiusa da qualcun altro
    .select();
  if (error) throw error;
  if (!updated?.length) throw new Error('Questa asta è già stata assegnata o chiusa da qualcun altro.');
  return updated[0];
}

// ── Chiusura senza vincitore (nessuna offerta ricevuta) ───────────────────────
export async function scadeAstaSenzaVincitore(astaId) {
  const { data: updated, error } = await supabase.from('aste')
    .update({ stato: 'scaduta', updated_at: new Date().toISOString() })
    .eq('id', astaId)
    .eq('stato', 'attiva')
    .select();
  if (error) throw error;
  return (updated?.length || 0) > 0;
}

export function subscribeAste(callback) {
  if (REALTIME_SAFE_MODE) return disabledRealtimeChannel('aste');
  return supabase.channel('aste-changes')
    .on('postgres_changes', { event: '*', schema: 'public', table: 'aste' }, callback)
    .subscribe();
}

// ─── TRASFERIMENTO AUTOMATICO ─────────────────────────────────────────────────
// Esegue atomicamente tutto quello che serve quando una trattativa viene accettata:
// 1. Sposta il giocatore nella rosa della squadra acquirente
// 2. Aggiorna lo stipendio in base alla nuova quotazione (art. 5.9)
// 3. Registra i movimenti di entrata/uscita per entrambe le squadre
// 4. Aggiorna i bilanci di entrambe le squadre
// 5. Marca la trattativa come "completata"
// Per prestiti: tiene traccia della scadenza, non sposta definitivamente
// Quando un giocatore viene rivenduto prima che i bonus del suo acquisto
// precedente siano stati raggiunti, quell'accordo decadrebbe senza che il
// vecchio cedente incassi mai nulla. Alla rivendita liquidiamo quei bonus
// ancora pendenti al 50% forfettario del loro valore, indipendentemente da
// quanto il giocatore si sia avvicinato alla soglia.
async function _liquidaBonusPendentiAllaRivendita(giocatoreNome, squadraCedente) {
  // L'acquisto più recente con cui squadraCedente (che ora sta rivendendo)
  // aveva ottenuto questo giocatore — era lei l'acquirente in quella trattativa.
  const { data: acquisti } = await supabase
    .from('trattative')
    .select('id, da_squadra, a_squadra')
    .ilike('giocatore', giocatoreNome)
    .eq('da_squadra', squadraCedente)
    .in('stato', ['completata', 'accettata', 'clausola_eseguita'])
    .order('updated_at', { ascending: false })
    .limit(1);
  const acquisto = acquisti?.[0];
  if (!acquisto) return [];

  const { data: bonusPendenti } = await supabase
    .from('trattative_bonus')
    .select('*')
    .eq('trattativa_id', acquisto.id)
    .eq('completato', false)
    .is('data_completamento', null);
  if (!bonusPendenti?.length) return [];

  const oggi = new Date().toISOString().slice(0, 10);
  const liquidati = [];
  for (const bonus of bonusPendenti) {
    const importo = parseFloat((Number(bonus.valore_mln || 0) * 0.5).toFixed(2));
    if (importo <= 0) continue;
    // Stessa convenzione di checkECompletaBonus: acquirente_paga = paga chi
    // aveva comprato (squadraCedente, ora rivenditore) verso chi glielo aveva
    // ceduto in origine; cedente_paga = il contrario.
    const squadraPaga   = bonus.direzione === 'acquirente_paga' ? acquisto.da_squadra : acquisto.a_squadra;
    const squadraRiceve = bonus.direzione === 'acquirente_paga' ? acquisto.a_squadra : acquisto.da_squadra;

    const { data: sqs } = await supabase.from('squadre').select('name, bilancio').in('name', [squadraPaga, squadraRiceve]);
    const bilPaga   = sqs?.find(s => s.name === squadraPaga)?.bilancio   || 0;
    const bilRiceve = sqs?.find(s => s.name === squadraRiceve)?.bilancio || 0;
    await supabase.from('squadre').update({ bilancio: parseFloat((bilPaga   - importo).toFixed(2)) }).eq('name', squadraPaga);
    await supabase.from('squadre').update({ bilancio: parseFloat((bilRiceve + importo).toFixed(2)) }).eq('name', squadraRiceve);

    const descBonus = _labelBonus(bonus.tipo_bonus);
    await supabase.from('movimenti').insert([
      { squadra: squadraPaga,   descrizione: `Liquidazione 50% bonus alla rivendita: ${giocatoreNome} — ${descBonus} ≥${bonus.soglia} (pagamento)`, uscita: importo,  data: oggi },
      { squadra: squadraRiceve, descrizione: `Liquidazione 50% bonus alla rivendita: ${giocatoreNome} — ${descBonus} ≥${bonus.soglia} (incasso)`,   entrata: importo, data: oggi },
    ]);

    await supabase.from('trattative_bonus').update({
      completato: true,
      data_completamento: oggi,
    }).eq('id', bonus.id);

    // Qui invece si cancella del tutto dalla pagina Altro di entrambe le
    // squadre coinvolte nell'accordo originale: non è stato "raggiunto" per
    // davvero, è stato liquidato forfettariamente perché il giocatore è stato
    // rivenduto — non ha senso restasse visibile come "Attivata".
    await supabase.from('clausole').delete().eq('trattativa_bonus_id', bonus.id);

    liquidati.push({ bonus: bonus.id, giocatore: giocatoreNome, importo, squadraPaga, squadraRiceve });
  }
  return liquidati;
}

// Svincolo estero: come una rivendita, i bonus pendenti decadono ma vengono
// liquidati al 50% forfettario — con una differenza fondamentale rispetto a
// _liquidaBonusPendentiAllaRivendita: il 50% è "preso dalla lega" (non viene
// mai addebitato a chi avrebbe dovuto pagarlo), quindi entrambe le squadre
// coinvolte nell'accordo originale incassano la loro quota senza che l'altra
// ci rimetta nulla dal proprio bilancio.
async function _liquidaBonusPendentiSvincoloEstero(giocatoreNome, squadraCedente) {
  const { data: acquisti } = await supabase
    .from('trattative')
    .select('id, da_squadra, a_squadra')
    .ilike('giocatore', giocatoreNome)
    .eq('da_squadra', squadraCedente)
    .in('stato', ['completata', 'accettata', 'clausola_eseguita'])
    .order('updated_at', { ascending: false })
    .limit(1);
  const acquisto = acquisti?.[0];
  if (!acquisto) return [];

  const { data: bonusPendenti } = await supabase
    .from('trattative_bonus')
    .select('*')
    .eq('trattativa_id', acquisto.id)
    .eq('completato', false)
    .is('data_completamento', null);
  if (!bonusPendenti?.length) return [];

  const oggi = new Date().toISOString().slice(0, 10);
  const liquidati = [];
  for (const bonus of bonusPendenti) {
    const importo = parseFloat((Number(bonus.valore_mln || 0) * 0.5).toFixed(2));
    if (importo <= 0) continue;
    // Stessa convenzione delle altre funzioni bonus: chi avrebbe incassato se
    // il traguardo fosse stato raggiunto normalmente.
    const squadraRiceve = bonus.direzione === 'acquirente_paga' ? acquisto.a_squadra : acquisto.da_squadra;

    const { data: sq } = await supabase.from('squadre').select('bilancio').eq('name', squadraRiceve).single();
    await supabase.from('squadre').update({ bilancio: parseFloat((Number(sq?.bilancio || 0) + importo).toFixed(2)) }).eq('name', squadraRiceve);

    const descBonus = _labelBonus(bonus.tipo_bonus);
    await supabase.from('movimenti').insert({
      squadra: squadraRiceve, descrizione: `Liquidazione 50% bonus (svincolo estero, a carico della lega): ${giocatoreNome} — ${descBonus} ≥${bonus.soglia}`, entrata: importo, data: oggi,
    });

    await supabase.from('trattative_bonus').update({
      completato: true,
      data_completamento: oggi,
    }).eq('id', bonus.id);

    // Come nella rivendita: non è stato "raggiunto" per davvero, quindi va
    // rimosso dalla pagina Clausole di entrambe le squadre coinvolte.
    await supabase.from('clausole').delete().eq('trattativa_bonus_id', bonus.id);

    liquidati.push({ bonus: bonus.id, giocatore: giocatoreNome, importo, squadraRiceve });
  }
  return liquidati;
}

// Svincolo (ordinario/straordinario, non estero) e clausola rescissoria: i
// bonus pendenti dell'acquisto con cui squadraCedente aveva preso questo
// giocatore decadono senza alcun pagamento (a differenza della cessione a
// titolo definitivo o dello svincolo estero, che li liquidano al 50% — vedi
// _liquidaBonusPendentiAllaRivendita / _liquidaBonusPendentiSvincoloEstero).
// NON vengono più cancellati da trattative_bonus: devono restare visibili
// nello storico della trattativa originale (con cui erano stati negoziati),
// solo "chiusi" — completato resta false (non sono stati pagati) ma
// data_completamento viene valorizzata per segnare che sono stati chiusi/decaduti
// e per farli escludere da checkECompletaBonus (che altrimenti, non verificando
// la proprietà attuale del giocatore, potrebbe pagarli anche a distanza di
// tempo). Vengono invece rimossi da clausole, che traccia solo gli obblighi
// ancora davvero pendenti nella pagina Club > Bonus.
async function _annullaBonusPendenti(giocatoreNome, squadraCedente) {
  const { data: acquisti } = await supabase
    .from('trattative')
    .select('id, da_squadra, a_squadra')
    .ilike('giocatore', giocatoreNome)
    .eq('da_squadra', squadraCedente)
    .in('stato', ['completata', 'accettata', 'clausola_eseguita'])
    .order('updated_at', { ascending: false })
    .limit(1);
  const acquisto = acquisti?.[0];
  if (!acquisto) return [];

  const { data: bonusPendenti } = await supabase
    .from('trattative_bonus')
    .select('id')
    .eq('trattativa_id', acquisto.id)
    .eq('completato', false)
    .is('data_completamento', null);
  if (!bonusPendenti?.length) return [];

  const ids = bonusPendenti.map(b => b.id);
  const oggi = new Date().toISOString().slice(0, 10);
  await supabase.from('clausole').delete().in('trattativa_bonus_id', ids);
  await supabase.from('trattative_bonus').update({ data_completamento: oggi }).in('id', ids);
  return ids;
}

export async function eseguiTrasferimento(trattativa) {
  if (trattativa.stato === 'accettata_differita' && ['cessione', 'clausola'].includes(trattativa.tipo)) {
    const result = await rispondiTrattativaMercato(trattativa, 'finalizza');
    if (result?.differito) throw new Error('Il mercato è ancora chiuso.');
    if (result?.annullata) throw new Error('Giocatore indisponibile. L’eventuale addebito è stato rimborsato.');
    return result;
  }
  const { da_squadra, a_squadra, giocatore, prezzo, tipo, quota_giocatore, quot_giocatore,
          scadenza_prestito, stipendio_a_chi, fuori_mercato, id, oneroso,
          giocatore_scambio } = trattativa;

  const oggi = new Date().toISOString().slice(0, 10);
  const tipoLabel = {
    cessione: "Cessione", prestito_diritto: "Prestito c/Dir.",
    prestito_obbligo: "Prestito c/Obl.", prestito_condizionato: "Prestito c/Obl. Condizionato", prestito_secco: "Prestito Secco",
    clausola: "Clausola Rescissoria", scambio: "Scambio",
  };
  const descLabel = tipoLabel[tipo] || tipo;
  const descLabelAcquirente = tipo === 'cessione' ? 'Acquisto'
    : tipo === 'clausola' ? 'Acquisto clausola'
    : tipo === 'scambio' ? 'Scambio in entrata'
    : descLabel;
  const isPrestito = tipo.startsWith('prestito');

  // Convenzione trattative: da_squadra = acquirente/mittente; a_squadra = cedente/proprietario.
  const squadraAcquirente = da_squadra;
  const squadraCedente = a_squadra;

  // Art. 5.1/5.1.1: fuori mercato l'accordo resta differito; giocatore e soldi si muovono alla riapertura.
  const mercato = getStatoMercatoRegolamento(new Date());
  if (!mercato.aperto && !trattativa.esegui_ora) {
    if (id) {
      await supabase.from('trattative').update({
        stato: 'accettata_differita',
        trasferimento_previsto_il: getProssimaAperturaMercato(new Date()).toISOString().slice(0, 10),
        updated_at: new Date().toISOString(),
      }).eq('id', id);
    }
    return { differito: true, previstoIl: getProssimaAperturaMercato(new Date()).toISOString().slice(0, 10) };
  }

  _validazioneEconomicaTrattativa(trattativa);

  // Salary cap negativo: nessun acquisto può completarsi finché la squadra
  // che riceve il giocatore non è tornata in positivo — le sole cessioni pure
  // in uscita restano sempre permesse (non controllate qui). In uno scambio
  // entrambe le squadre ricevono un giocatore, quindi vanno controllate entrambe.
  const scAcquirente = await _calcolaSalaryCapSquadra(squadraAcquirente);
  if (scAcquirente.negativo) {
    throw new Error(`Operazione annullata: ${squadraAcquirente} ha il salary cap negativo (${scAcquirente.usato.toFixed(2)}/${scAcquirente.limite.toFixed(2)}M) e non può completare acquisti finché non rientra in positivo.`);
  }
  if (tipo === 'scambio') {
    const scCedente = await _calcolaSalaryCapSquadra(squadraCedente);
    if (scCedente.negativo) {
      throw new Error(`Operazione annullata: ${squadraCedente} ha il salary cap negativo (${scCedente.usato.toFixed(2)}/${scCedente.limite.toFixed(2)}M) e non può completare acquisti finché non rientra in positivo.`);
    }
  }

  // Art. 5.5: clausola = 1,75×Q e solo dopo due rifiuti/controfferte o 48h.
  if (tipo === 'clausola') {
    const quotClausola = _numero(quot_giocatore ?? quota_giocatore, 0);
    const valoreClausola = await _calcolaClausolaPerSquadra(squadraCedente, quotClausola, new Date());
    if (quotClausola > 0 && Math.abs(_numero(prezzo) - valoreClausola) > 0.01) {
      throw new Error(`Clausola non valida: valore richiesto ${valoreClausola.toFixed(2)}M.`);
    }
    if (!_isClausolaAttivabile(trattativa)) {
      throw new Error('Clausola non ancora attivabile: servono due rifiuti/controfferte o 48 ore dalla prima offerta.');
    }
  }

  // ── 1. Trova il giocatore nella rosa della squadra cedente ──────────────────
  const { data: rosaRows } = await supabase
    .from('rosa')
    .select('*')
    .eq('squadra', squadraCedente)
    .ilike('nome', `%${giocatore}%`);

  const player = rosaRows?.[0];
  if (!player) throw new Error(`${giocatore} non risulta nella rosa di ${squadraCedente}`);
  // Backstop (già controllato anche in insertTrattativa): un giocatore in
  // prestito non può essere scambiato/ceduto finché non torna in una rosa.
  if (player.in_prestito) throw new Error(`${giocatore} è attualmente in prestito: non può essere trasferito finché non rientra o viene riscattato.`);

  // Art. 3: il trasferimento non può portare la rosa acquirente oltre i limiti regolamentari.
  await assertRosaDopoAggiunta(squadraAcquirente, { ...player, squadra: squadraAcquirente, in_vivaio: false });

  // Art. 5.6: blocco passaggi prima di muovere giocatore/soldi.
  await checkEAggiornaPassaggi(giocatore, squadraAcquirente, tipo, { soloControllo: true });

  let nuovaQuot = null;
  if (player) {
    // ── 2. Calcola nuovo stipendio (art. 5.9): basato su quotazione attuale ──
    // Un trasferimento "scongela" la quotazione: il giocatore passa alla nuova
    // squadra con la quotazione reale di mercato (quot_reale), non con quella
    // congelata che aveva nella rosa di provenienza — coerente con la regola
    // per cui solo un cambio di proprietà (o le finestre 01/06/01/08/01/01)
    // possono far muovere la Q di un giocatore già in rosa.
    nuovaQuot = Number(player.quot_reale) > 0 ? Number(player.quot_reale) : (trattativa.quot_giocatore || player.quot);
    const nuovoStip = parseFloat((nuovaQuot / 5).toFixed(2));
    const nuovaClausola = await _calcolaClausolaPerSquadra(squadraAcquirente, nuovaQuot);

    if (isPrestito) {
      // Prestito: aggiorna squadra temporanea, mantieni traccia del proprietario
      // Chi paga lo stipendio dipende da stipendio_a_chi
      await supabase.from('rosa').update({
        squadra: squadraAcquirente,
        quot: nuovaQuot,
        quot_precedente: player.quot,
        clausola: nuovaClausola,
        in_prestito: true,
        prestito_tipo: tipo,
        tag_rosa: tipo === 'prestito_secco' ? 'PRESTITO SECCO' : tipo === 'prestito_obbligo' ? 'PRESTITO OBBLIGO' : tipo === 'prestito_condizionato' ? 'PRESTITO CONDIZIONATO' : 'PRESTITO DIRITTO',
        squadra_originale: squadraCedente,
        scadenza_prestito: scadenza_prestito || _prossimaScadenzaPrestitoValida(),
        stip: stipendio_a_chi === 'cedente' ? 0 : nuovoStip, // cedente paga → 0 per ricevente
        stip_prestito_cedente: stipendio_a_chi === 'cedente' ? nuovoStip : 0,
        anni_contratto: 1, // il ricevente lo tratta come un nuovo arrivo: se poi lo riscatta, resta a 1
        // Il badge "cedibile" del cedente non deve seguire il giocatore dal ricevente.
        cedibile_stato: null,
        cedibile_richiesta: null,
      }).eq('id', player.id);
    } else {
      // Cessione definitiva: aggiorna squadra e stipendio
      await supabase.from('rosa').update({
        squadra: squadraAcquirente,
        quot: nuovaQuot,
        quot_precedente: player.quot,
        clausola: nuovaClausola,
        stip: nuovoStip,
        stip_originale: nuovoStip,
        anni_contratto: 1, // reimposta da anno 1 (art. 5.9)
        rinnovo_confermato: false,
        rinnovo_ribasso: false,
        da_cedere: false,
        data_acquisto: oggi,
        in_prestito: false,
        prestito_tipo: null,
        tag_rosa: null,
        squadra_originale: null,
        scadenza_prestito: null,
        // Cambio di proprietà: il badge "cedibile" impostato dal vecchio
        // proprietario non deve restare visibile sotto il nuovo.
        cedibile_stato: null,
        cedibile_richiesta: null,
      }).eq('id', player.id);
    }
  }
  // ── 2b. Per scambio: muovi anche il giocatore di contropartita ─────────────
  if (tipo === 'scambio' && giocatore_scambio) {
    const { data: rows2 } = await supabase.from('rosa').select('*')
      .eq('squadra', squadraAcquirente).ilike('nome', `%${giocatore_scambio}%`);
    const p2 = rows2?.[0];
    if (p2) {
      const nuovoStip2 = parseFloat((Number(p2.quot || 0) / 5).toFixed(2));
      await supabase.from('rosa').update({
        squadra: squadraCedente, stip: nuovoStip2, stip_originale: nuovoStip2,
        anni_contratto: 1, data_acquisto: oggi,
        in_prestito: false, prestito_tipo: null, tag_rosa: null, squadra_originale: null, scadenza_prestito: null,
        cedibile_stato: null,
        cedibile_richiesta: null,
      }).eq('id', p2.id);
    }
  }

  // ── 2c. Bonus pendenti di un precedente acquisto di questo giocatore da
  // parte del cedente. Un prestito non cambia davvero la proprietà, quindi i
  // bonus restano attivi e verranno controllati normalmente. Una cessione a
  // titolo definitivo li liquida al 50% forfettario. Una clausola rescissoria
  // (acquisto unilaterale, non una trattativa negoziata) li fa decadere senza
  // alcun pagamento, come confermato dalla lega.
  if (!isPrestito) {
    try {
      if (tipo === 'clausola') await _annullaBonusPendenti(giocatore, squadraCedente);
      else await _liquidaBonusPendentiAllaRivendita(giocatore, squadraCedente);
    } catch (e) { console.warn('Gestione bonus pendenti alla cessione fallita:', e.message); }
  }

  // Se il giocatore non è trovato nella rosa (es. svincolato), non sposta nulla
  // ma registra comunque i movimenti finanziari

  // ── 3. Calcola importo da pagare SUBITO ──────────────────────────────────────
  // Art. 5.7: nei prestiti con diritto/obbligo di riscatto si paga subito solo
  // l'oneroso (minimo 10% Q, ma pattuibile più alto tra le parti — già
  // validato in _validazioneEconomicaTrattativa) — la cifra per il riscatto
  // (50%-150% Q) NON si paga ora: si paga solo alla scadenza, e solo se
  // viene davvero esercitato (obbligo: sempre; diritto: solo se il ricevente
  // lo sceglie — vedi eseguiScadenzaPrestito).
  const isPrestitoConRiscatto = ['prestito_diritto', 'prestito_obbligo', 'prestito_condizionato'].includes(tipo);
  const baseOnorario = nuovaQuot ?? Number(quot_giocatore ?? quota_giocatore ?? 0);
  const importoSubito = isPrestitoConRiscatto
    ? parseFloat((Number(oneroso ?? baseOnorario * 0.10)).toFixed(2))
    : prezzo;
  // Art. 5.5.2: nella clausola rescissoria 3/4 vanno al venditore, 1/4 trattenuto.
  const importoCedente = tipo === 'clausola'
    ? parseFloat((importoSubito * 3 / 4).toFixed(2))
    : importoSubito;
  const importoAcquirente = importoSubito;

  // ── 4. Aggiorna bilanci ─────────────────────────────────────────────────────
  // Leggi bilanci attuali
  const { data: squadreData } = await supabase
    .from('squadre')
    .select('name, bilancio')
    .in('name', [squadraCedente, squadraAcquirente]);

  const bilCedente = squadreData?.find(s => s.name === squadraCedente)?.bilancio || 0;
  const bilAcquirente = squadreData?.find(s => s.name === squadraAcquirente)?.bilancio || 0;

  const nuovoBilCedente = parseFloat((bilCedente + importoCedente).toFixed(2));
  const nuovoBilAcquirente = parseFloat((bilAcquirente - importoAcquirente).toFixed(2));

  await supabase.from('squadre').update({ bilancio: nuovoBilCedente }).eq('name', squadraCedente);
  await supabase.from('squadre').update({ bilancio: nuovoBilAcquirente }).eq('name', squadraAcquirente);

  // ── 5. Registra movimenti ───────────────────────────────────────────────────
  const notaFuori = fuori_mercato ? " (trasf. differito)" : "";
  const notaOneroso = isPrestitoConRiscatto ? ` — oneroso ${importoSubito}M (riscatto di ${prezzo}M da pagare solo se/quando esercitato)` : '';
  await supabase.from('movimenti').insert([
    {
      squadra: squadraCedente,
      descrizione: `${descLabel}: ${giocatore} → ${squadraAcquirente}${notaFuori}${notaOneroso}`,
      entrata: importoCedente,
      uscita: null,
      data: oggi,
    },
    {
      squadra: squadraAcquirente,
      descrizione: `${descLabelAcquirente}: ${giocatore} da ${squadraCedente}${notaFuori}${notaOneroso}`,
      entrata: null,
      uscita: importoAcquirente,
      data: oggi,
    },
  ]);

  // Per clausola: registra la quota trattenuta (1/4 del valore — art. 5.5.2)
  if (tipo === 'clausola') {
    const diff = parseFloat((prezzo - importoCedente).toFixed(2));
    if (diff > 0) await supabase.from('movimenti').insert({
      squadra: squadraCedente,
      descrizione: `Ritenuta clausola rescissoria (1/4): ${giocatore}`,
      entrata: null, uscita: diff, data: oggi,
    });
  }

  // ── 6. Marca trattativa completata ─────────────────────────────────────────
  await supabase.from('trattative').update({
    stato: 'completata',
    updated_at: new Date().toISOString(),
  }).eq('id', id);

  // ── 7. Aggiorna tracciamento passaggi sessione (art. 5.6 — max 3 squadre) ─
  await checkEAggiornaPassaggi(giocatore, squadraAcquirente, tipo);

  // ── 8. Inserisce bonus trattativa nella tab Clausole di entrambe le squadre ─
  try {
    const { data: bonusList } = await supabase
      .from('trattative_bonus')
      .select('*')
      .eq('trattativa_id', id);

    for (const bonus of bonusList || []) {
      const labelTipo = {
        partite_voto: 'Partite a voto', gol_fatti: 'Gol fatti', assist: 'Assist',
        bonus_tot: 'Bonus (Gol+Assist)', ammonizioni: 'Ammonizioni',
        espulsioni: 'Espulsioni', gol_subiti: 'Gol subiti', malus_tot: 'Malus',
      };
      const desc = `${labelTipo[bonus.tipo_bonus] || bonus.tipo_bonus} ≥ ${bonus.soglia}`;
      const squadraPaga = bonus.direzione === 'acquirente_paga' ? squadraAcquirente : squadraCedente;
      const squadraRiceve = bonus.direzione === 'acquirente_paga' ? squadraCedente : squadraAcquirente;

      // Inserisci per entrambe le squadre
      await supabase.from('clausole').insert([
        {
          squadra: squadraPaga,
          giocatore,
          tipo: 'bonus_trasf',
          condizione: desc,
          valore: bonus.valore_mln,
          note: `Paga ${bonus.valore_mln}M a ${squadraRiceve} al completamento · trattativa #${id}`,
          trattativa_bonus_id: bonus.id,
          completata: false,
        },
        {
          squadra: squadraRiceve,
          giocatore,
          tipo: 'bonus_trasf',
          condizione: desc,
          valore: bonus.valore_mln,
          note: `Riceve ${bonus.valore_mln}M da ${squadraPaga} al completamento · trattativa #${id}`,
          trattativa_bonus_id: bonus.id,
          completata: false,
        },
      ]);
    }
  } catch(bonusErr) {
    console.warn('Bonus clausole insert:', bonusErr.message);
  }

  await notificaListaDesideri(giocatore, [squadraAcquirente, squadraCedente], `è passato da ${squadraCedente} a ${squadraAcquirente}`);

  return { ok: true, player, nuovoBilCedente, nuovoBilAcquirente };
}

// Processa i rientri programmati dopo rescissione anticipata (art. 5.8.2)
export async function processaRientriPrestitoProgrammato() {
  const oggi = new Date().toISOString().slice(0, 10);
  const { data } = await supabase.from('rosa')
    .select('id,nome,squadra_originale,rescissione_prestito_scadenza')
    .eq('in_prestito', true)
    .eq('rescissione_prestito_attiva', true)
    .lte('rescissione_prestito_scadenza', oggi);

  const rientrati = [];
  for (const p of data || []) {
    if (!p.squadra_originale) continue;
    await eseguiRientroPrestito(p.id, p.squadra_originale);
    rientrati.push(p.nome);
  }
  return rientrati;
}

// Rientro da prestito: riporta il giocatore alla squadra originale
export async function eseguiRientroPrestito(playerId, squadraOriginale) {
  const oggi = new Date().toISOString().slice(0, 10);
  const { data: player } = await supabase.from('rosa').select('*').eq('id', playerId).single();
  if (!player) return;

  // Il cedente lo riprende al 2° anno di contratto (era entrato al ricevente
  // come se fosse un nuovo arrivo al 1° anno; se non viene riscattato torna
  // al cedente "invecchiato" di una stagione) — stipendio ricalcolato di
  // conseguenza con la formula vera (art. 4.8), non semplicemente Q/5.
  // La quotazione in rosa torna allineata alla quotazione reale attuale (può
  // essere cambiata durante il prestito): non resta congelata al valore che
  // aveva quando è partito in prestito.
  const nuovoQuot = Number(player.quot_reale ?? player.quot ?? 0);
  const nuovoAnniContratto = 2;
  const nuovoStip = _calcolaStipCorretto(nuovoQuot, nuovoAnniContratto, player.anni);
  await supabase.from('rosa').update({
    squadra: squadraOriginale,
    in_prestito: false,
    prestito_tipo: null,
    tag_rosa: null,
    squadra_originale: null,
    scadenza_prestito: null,
    rescissione_prestito_attiva: false,
    rescissione_prestito_scadenza: null,
    rescissione_prestito_da: null,
    quot: nuovoQuot,
    stip: nuovoStip,
    stip_prestito_cedente: 0,
    anni_contratto: nuovoAnniContratto,
    // Il badge "cedibile" (lista trasferimenti) impostato da chi lo aveva in
    // prestito non ha senso per il cedente che lo riprende — va azzerato.
    cedibile_stato: null,
    cedibile_richiesta: null,
  }).eq('id', playerId);

  await supabase.from('movimenti').insert({
    squadra: squadraOriginale,
    descrizione: `Rientro da prestito: ${player.nome}`,
    entrata: null, uscita: null, data: oggi,
  });

  // Il Listone deve tornare a mostrare il cedente come proprietario.
  try { await aggiornaFantaSquadraListone(player.nome, squadraOriginale); }
  catch (e) { console.warn('Sync listone dopo rientro prestito fallita:', e.message); }
}

// ── Controllo e gestione prestiti scaduti (art. 5.8) ─────────────────────────
export async function getPrestitiScaduti() {
  const oggi = new Date().toISOString().slice(0, 10);
  const { data } = await supabase.from('rosa')
    .select('id, nome, squadra, squadra_originale, quot, scadenza_prestito')
    .eq('in_prestito', true)
    .lte('scadenza_prestito', oggi);
  if (!data?.length) return [];

  // Per ogni prestito scaduto, cerca la trattativa originale per il tipo
  const results = [];
  for (const p of data) {
    const { data: tratt } = await supabase.from('trattative')
      .select('tipo, prezzo, id, condizione_tipo, condizione_soglia, condizione_raggiunta_at')
      .eq('giocatore', p.nome)
      .in('tipo', ['prestito_secco', 'prestito_diritto', 'prestito_obbligo', 'prestito_condizionato'])
      .order('created_at', { ascending: false })
      .limit(1);
    const t = tratt?.[0];
    results.push({ player: p, tipo: t?.tipo || 'prestito_secco', prezzo: t?.prezzo || 0, trattativaId: t?.id,
      condizioneRaggiunta: !!t?.condizione_raggiunta_at, condizioneTipo: t?.condizione_tipo, condizioneSoglia: t?.condizione_soglia });
  }
  return results;
}

// azione: rilevante solo per 'prestito_diritto' — 'riscatto' | 'rientro'
// (per 'prestito_obbligo' il riscatto è sempre forzato; per 'prestito_secco'
// il rientro è sempre forzato: in entrambi i casi il parametro viene ignorato).
export async function eseguiScadenzaPrestito(item, azione = null) {
  const { player, tipo, prezzo } = item;
  const oggi = new Date().toISOString().slice(0, 10);

  const condizioneObbligatoria = tipo === 'prestito_condizionato' && !!item.condizioneRaggiunta;
  if ((tipo === 'prestito_diritto' || (tipo === 'prestito_condizionato' && !condizioneObbligatoria)) && !azione) {
    throw new Error('Prestito con diritto di riscatto: specifica se il ricevente esercita il riscatto o se il giocatore rientra al cedente.');
  }

  const eseguiRiscatto = tipo === 'prestito_obbligo' || condizioneObbligatoria
    || ((tipo === 'prestito_diritto' || tipo === 'prestito_condizionato') && azione === 'riscatto');

  if (eseguiRiscatto) {
    const squadraRicevente = player.squadra;
    const squadraCedente = player.squadra_originale;
    if (!squadraCedente) throw new Error('Squadra cedente del prestito non disponibile');
    // Riscatto (obbligo sempre, diritto se esercitato): il giocatore passa
    // definitivamente al ricevente, che paga ora la cifra pattuita (art. 5.7)
    // — l'oneroso 10% era già stato pagato all'accettazione del prestito.
    const nuovoStip = parseFloat((Number(player.quot || 0) / 5).toFixed(2));
    await supabase.from('rosa').update({
      squadra: squadraRicevente, // rimane al ricevente
      in_prestito: false, prestito_tipo: null, tag_rosa: null, squadra_originale: null, scadenza_prestito: null,
      rescissione_prestito_attiva: false, rescissione_prestito_scadenza: null, rescissione_prestito_da: null,
      stip: nuovoStip, stip_originale: nuovoStip, anni_contratto: 1,
    }).eq('id', player.id);
    if (prezzo > 0) {
      const { data: sqs } = await supabase.from('squadre').select('name,bilancio').in('name', [squadraRicevente, squadraCedente]);
      const bilRic = sqs?.find(s => s.name === squadraRicevente)?.bilancio || 0;
      const bilCed = sqs?.find(s => s.name === squadraCedente)?.bilancio || 0;
      await supabase.from('squadre').update({ bilancio: parseFloat((bilRic - prezzo).toFixed(2)) }).eq('name', squadraRicevente);
      await supabase.from('squadre').update({ bilancio: parseFloat((bilCed + prezzo).toFixed(2)) }).eq('name', squadraCedente);
      const labelRiscatto = tipo === 'prestito_obbligo' ? 'Riscatto obbligo' : 'Riscatto diritto (esercitato)';
      await supabase.from('movimenti').insert([
        { squadra: squadraRicevente, descrizione: `${labelRiscatto} ${player.nome}`, uscita: prezzo, data: oggi },
        { squadra: squadraCedente, descrizione: `${labelRiscatto} ${player.nome} (incasso)`, entrata: prezzo, data: oggi },
      ]);
    }
  } else {
    // Secco, o diritto non esercitato: torna al cedente, nessun altro costo
    // (l'oneroso 10% pagato all'inizio non viene restituito).
    await eseguiRientroPrestito(player.id, player.squadra_originale);
  }
}

// Le uniche due scadenze prestito valide sono 01/06 e 01/01 (vedi
// _prossimaScadenzaPrestitoValida/prossimeScadenzePrestito): il riscatto
// anticipato apre esattamente all'ALTRA di queste due date, non a un generico
// "6 mesi prima" calcolato sui giorni — se scade 01/06 si apre il 01/01 dello
// stesso anno, se scade 01/01 si apre il 01/06 dell'anno precedente.
// Formatta una data come YYYY-MM-DD usando i componenti LOCALI, mai
// .toISOString() su una data-senza-ora: quella converte in UTC e sposta la
// data indietro di un giorno per chiunque sia in un fuso orario diverso da
// UTC+0 (Italia inclusa, es. mezzanotte locale CEST → sera precedente UTC).
function _formatDataLocale(d) {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

function _inizioFinestraRiscattoAnticipato(scadenzaPrestitoStr) {
  if (!scadenzaPrestitoStr) return null;
  const scad = new Date(`${scadenzaPrestitoStr}T00:00:00`);
  const inizio = new Date(scad);
  if (scad.getMonth() === 5) { // scade 01/06 → apre 01/01 stesso anno
    inizio.setMonth(0);
  } else { // scade 01/01 (o altro) → apre 01/06 dell'anno precedente
    inizio.setFullYear(inizio.getFullYear() - 1);
    inizio.setMonth(5);
  }
  return inizio;
}

// Riscatto ANTICIPATO di un prestito con diritto O obbligo di riscatto (art.
// 5.7): possibile non prima di 6 mesi dalla scadenza naturale del prestito
// (cioè dall'altra finestra di mercato standard, vedi
// _inizioFinestraRiscattoAnticipato) — non in qualsiasi momento. Riusa la
// stessa logica di eseguiScadenzaPrestito, recuperando la cifra pattuita
// dalla trattativa originale (mai stata ancora addebitata, dato che
// all'accettazione si paga solo l'oneroso 10%).
export async function eseguiRiscattoAnticipatoDiritto(playerId) {
  const { data: player } = await supabase.from('rosa').select('*').eq('id', playerId).single();
  if (!player || !player.in_prestito || !['prestito_diritto', 'prestito_obbligo', 'prestito_condizionato'].includes(player.prestito_tipo)) {
    throw new Error('Riscatto anticipato disponibile solo per un prestito con diritto o obbligo di riscatto in corso.');
  }
  if (player.rescissione_prestito_attiva) {
    throw new Error('Per questo giocatore è già stata attivata una rescissione anticipata: non è più possibile riscattarlo.');
  }
  const inizioFinestra = _inizioFinestraRiscattoAnticipato(player.scadenza_prestito);
  if (inizioFinestra && new Date() < inizioFinestra) {
    throw new Error(`Riscatto anticipato disponibile solo a partire dal ${_formatDataLocale(inizioFinestra)} (non prima di 6 mesi dalla scadenza naturale del ${player.scadenza_prestito}).`);
  }
  const { data: tratt } = await supabase.from('trattative')
    .select('id,prezzo,condizione_raggiunta_at').eq('giocatore', player.nome)
    .eq('a_squadra', player.squadra_originale).eq('da_squadra', player.squadra)
    .eq('tipo', player.prestito_tipo).order('created_at', { ascending: false }).limit(1);
  const prezzo = Number(tratt?.[0]?.prezzo || 0);
  return await eseguiScadenzaPrestito({ player, tipo: player.prestito_tipo, prezzo,
    condizioneRaggiunta: !!tratt?.[0]?.condizione_raggiunta_at }, 'riscatto');
}

// ── Rescissione anticipata prestito (art. 5.8.1) ─────────────────────────────
// chiPaga: 'ricevente' (25% Q) | 'cedente' (50% Q)
export async function eseguiRescissioneAnticipataPrestito(playerId, chiPaga) {
  const oggi = new Date();
  const oggiStr = oggi.toISOString().slice(0, 10);
  const { data: player } = await supabase.from('rosa').select('*').eq('id', playerId).single();
  if (!player || !player.in_prestito) throw new Error('Giocatore non in prestito');
  if (player.rescissione_prestito_attiva) throw new Error('Rescissione già attivata per questo prestito.');

  const squadraRicevente = player.squadra;
  const squadraCedente   = player.squadra_originale;
  const quotReale = _numero(player.quot_reale ?? player.quot, 0);

  // Art. 5.8.1: 25% quotazione reale per chi ha ricevuto, 50% per chi ha dato in prestito.
  const pct = chiPaga === 'ricevente' ? 0.25 : 0.50;
  const indennizzo = parseFloat((quotReale * pct).toFixed(2));

  const squadraPaga    = chiPaga === 'ricevente' ? squadraRicevente : squadraCedente;
  const squadraIncassa = chiPaga === 'ricevente' ? squadraCedente   : squadraRicevente;

  const { data: sqs } = await supabase.from('squadre').select('name,bilancio')
    .in('name', [squadraPaga, squadraIncassa]);
  const bilPaga    = sqs?.find(s => s.name === squadraPaga)?.bilancio    || 0;
  const bilIncassa = sqs?.find(s => s.name === squadraIncassa)?.bilancio || 0;
  await supabase.from('squadre').update({ bilancio: parseFloat((bilPaga    - indennizzo).toFixed(2)) }).eq('name', squadraPaga);
  await supabase.from('squadre').update({ bilancio: parseFloat((bilIncassa + indennizzo).toFixed(2)) }).eq('name', squadraIncassa);

  // Art. 5.8.2: se mercato aperto rientra dopo 7 giorni esatti; fuori mercato al primo giorno utile.
  const mercato = getStatoMercatoRegolamento(oggi);
  const scadenza = mercato.aperto
    ? new Date(oggi.getTime() + 7 * 86400000)
    : getProssimaAperturaMercato(oggi);
  const scadenzaStr = scadenza.toISOString().slice(0, 10);

  await supabase.from('rosa').update({
    rescissione_prestito_attiva: true,
    rescissione_prestito_da: chiPaga,
    rescissione_prestito_scadenza: scadenzaStr,
    tag_rosa: 'PRESTITO - RIENTRO PROGRAMMATO',
  }).eq('id', playerId);

  await supabase.from('movimenti').insert([
    { squadra: squadraPaga,    descrizione: `Indennizzo rescissione prestito ${player.nome} (${Math.round(pct*100)}% Q reale)`, uscita: indennizzo, data: oggiStr },
    { squadra: squadraIncassa, descrizione: `Indennizzo rescissione prestito ${player.nome} (incasso)`, entrata: indennizzo, data: oggiStr },
  ]);

  return { indennizzo, squadraCedente, squadraRicevente, rientroProgrammatoIl: scadenzaStr };
}

// ── Tracciamento passaggi giocatore in sessione (art. 5.6) ────────────────────
// Max 3 squadre nella sessione: squadra iniziale conta come 1, quindi max 2 cambi.
// Il vivaio non conta mai come squadra: promozioni/acquisti vivaio non incrementano.
export async function checkEAggiornaPassaggi(giocatoreNome, squadraDestinazione, tipo, options = {}) {
  if (tipo === 'vivaio' || tipo === 'promozione_vivaio') return { ok: true, passaggi: 0, vivaio: true };

  const stagioneSessione = stagioneDaData(new Date());
  const { data: rows } = await supabase.from('rosa')
    .select('id,nome,squadra,passaggi_sessione,ultima_sessione_mercato,in_vivaio')
    .ilike('nome', giocatoreNome)
    .limit(1);
  const player = rows?.[0];
  if (!player || player.in_vivaio) return { ok: true, passaggi: 0 };

  const stessaSessione = player.ultima_sessione_mercato === stagioneSessione;
  const passaggi = stessaSessione ? Number(player.passaggi_sessione || 0) : 0;

  if (passaggi >= 2) {
    throw new Error(`${giocatoreNome} ha già raggiunto il limite di 3 squadre in questa sessione (art. 5.6).`);
  }

  if (options.soloControllo) return { ok: true, passaggi };

  await supabase.from('rosa').update({
    passaggi_sessione: passaggi + 1,
    ultima_sessione_mercato: stagioneSessione,
  }).eq('id', player.id);
  return { ok: true, passaggi: passaggi + 1 };
}

// Reset passaggi a fine sessione di mercato (da chiamare quando si chiude il mercato)
export async function resetPassaggiSessione() {
  await supabase.from('rosa').update({ passaggi_sessione: 0 });
}

// ── Notifiche offerta — calcola scadenze risposta (art. 5.3) ─────────────────
// Restituisce per ogni offerta in attesa quanto tempo rimane e la penalità attuale
// Numero offerte che richiedono risposta da mySquadra
export async function getOfferteInAttesa(mySquadra, { throwOnError = false } = {}) {
  const perSquadra = lato => supabase.from('trattative').select('*')
    .in('stato', ['in attesa', 'in_attesa', 'controproposta']).eq(lato, mySquadra);
  const [cedente, acquirente] = await Promise.all([perSquadra('a_squadra'), perSquadra('da_squadra')]);
  if (throwOnError && (cedente.error || acquirente.error)) throw cedente.error || acquirente.error;
  return [...(cedente.data || []), ...(acquirente.data || [])]
    .filter(t => t.opzione_53_scade_at
      ? t.da_squadra === mySquadra && Date.parse(t.opzione_53_scade_at) > Date.now()
      : getDestinatarioTrattativa(t) === mySquadra)
    .sort((a, b) => Date.parse(a.created_at) - Date.parse(b.created_at));
}

// ─── CLAUSOLE ────────────────────────────────────────────────────────────────

export async function getClausole(squadra) {
  const q = supabase.from('clausole').select('*').order('created_at', { ascending: false });
  if (squadra) q.eq('squadra', squadra);
  const { data, error } = await q;
  if (error) return [];
  return data;
}

export async function insertClausola(c) {
  const { data, error } = await supabase.from('clausole').insert(c).select().single();
  if (error) throw error;
  return data;
}

export async function updateClausola(id, fields) {
  const { error } = await supabase.from('clausole').update({ ...fields, updated_at: new Date().toISOString() }).eq('id', id);
  if (error) throw error;
}

export async function deleteClausola(id) {
  const { error } = await supabase.from('clausole').delete().eq('id', id);
  if (error) throw error;
}

export function subscribeClausole(squadra, callback) {
  if (REALTIME_SAFE_MODE) return disabledRealtimeChannel('clausole');
  return supabase.channel(`clausole-${squadra}`)
    .on('postgres_changes', { event: '*', schema: 'public', table: 'clausole', filter: `squadra=eq.${squadra}` }, callback)
    .subscribe();
}

// Rosa in prestito attivi
export async function getPrestitiAttivi(squadra, { throwOnError = false } = {}) {
  const { data, error } = await supabase.from('rosa').select('*')
    .eq('in_prestito', true)
    .or(`squadra.eq.${squadra},squadra_originale.eq.${squadra}`);
  if (error && throwOnError) throw error;
  if (error) return [];
  return data;
}

// ─── CLASSIFICA ───────────────────────────────────────────────────────────────
export async function getClassifica({ throwOnError = false } = {}) {
  const { data, error } = await supabase
    .from('classifica')
    .select('*')
    .order('pt', { ascending: false });
  if (error && throwOnError) throw error;
  if (error) return [];
  return data;
}

export async function updateClassificaSquadra(squadra, fields) {
  const { error } = await supabase
    .from('classifica')
    .update({ ...fields, updated_at: new Date().toISOString() })
    .eq('squadra', squadra);
  if (error) throw error;
}

export async function upsertClassifica(rows) {
  // rows: array di oggetti { squadra, g, v, n, p, gf, gs, dr, pt, pt_totali }
  const { error } = await supabase
    .from('classifica')
    .upsert(rows, { onConflict: 'squadra' });
  if (error) throw error;
}

export function subscribeClassifica(callback) {
  if (REALTIME_SAFE_MODE) return disabledRealtimeChannel('classifica');
  return supabase.channel('classifica-changes')
    .on('postgres_changes', { event: '*', schema: 'public', table: 'classifica' }, callback)
    .subscribe();
}

// ─── SVINCOLI ────────────────────────────────────────────────────────────────

export async function getSvincoli(squadra, { throwOnError = false } = {}) {
  const q = supabase.from('svincoli').select('*').order('data_svincolo', { ascending: false });
  if (squadra) q.eq('squadra', squadra);
  const { data, error } = await q;
  if (error && throwOnError) throw error;
  if (error) return [];
  return data;
}

export async function insertSvincolo(s) {
  const { data, error } = await supabase.from('svincoli').insert(s).select().single();
  if (error) throw error;
  return data;
}

function _rangeStagioneSvincoli(date = new Date()) {
  const y = date.getFullYear();
  const startYear = (date.getMonth() > 5 || (date.getMonth() === 5 && date.getDate() >= 1)) ? y : y - 1;
  return {
    start: `${startYear}-06-01`,
    end: `${startYear + 1}-05-31`,
  };
}

function _conteggiaSvincoliDaStorico(svincoli = []) {
  const ordinari = svincoli.filter(s => s.tipo === 'ordinario').length;
  // Gli svincoli esteri non contano più nella quota straordinari né nel tetto
  // dei 14 annuali (art. 6.1 aggiornato) — restano solo nello storico/cooldown.
  const straord = svincoli.filter(s => ['straordinario', 'straordinario_u21'].includes(s.tipo) && !s.estero);
  // Il periodo (estivo/invernale) si deduce normalmente dal mese di
  // data_svincolo, MA può essere forzato con periodo_override (valori
  // 'estivo'/'invernale') per i casi patteggiati tra i presidenti in cui lo
  // svincolo resta storicamente datato in un periodo ma va contato nella
  // quota dell'altro — senza questo override, ogni ricostruzione (che gira
  // ad ogni apertura della pagina) cancellerebbe silenziosamente l'accordo.
  const periodoDi = s => {
    if (s.periodo_override === 'estivo' || s.periodo_override === 'invernale') return s.periodo_override;
    const m = new Date(s.data_svincolo).getMonth() + 1;
    if ([6, 7, 8, 9].includes(m)) return 'estivo';
    if ([1, 2].includes(m)) return 'invernale';
    return null;
  };
  const estivi = straord.filter(s => periodoDi(s) === 'estivo').length;
  const invernali = straord.filter(s => periodoDi(s) === 'invernale').length;
  const countTotale = svincoli.filter(s => s.tipo !== 'straordinario_u21_nc' && !s.estero).length;
  const history = svincoli
    .filter(s => s.tipo !== 'straordinario_u21_nc')
    .map(s => {
      const d = new Date(s.data_svincolo);
      const riacq = new Date(d);
      riacq.setDate(riacq.getDate() + 60);
      return {
        nome: s.giocatore || s.nome || s.player || '',
        tipo: s.tipo,
        data_svincolo: s.data_svincolo,
        riacquistabile_dal: riacq.toISOString().slice(0, 10),
      };
    });
  return {
    count_ordinari: ordinari,
    count_straord_estivi: estivi,
    count_straord_invernali: invernali,
    count_totale: countTotale,
    svincolati_history: history,
  };
}

// Conteggi puramente informativi (non persistiti in stagione_svincoli, quindi
// non serve toccare lo schema): esteri e U21 gratuiti non incidono mai sul
// totale/quota, ma la Control Room li vuole comunque visibili per tracciarli.
function _conteggiaSvincoliExtra(svincoli = []) {
  return {
    count_estero: svincoli.filter(s => s.estero).length,
    count_u21_nc: svincoli.filter(s => s.tipo === 'straordinario_u21_nc').length,
    // Svincoli con periodo forzato a mano (accordi tra presidenti) — utile da
    // vedere in Control Room per non dimenticarsene in caso di contestazioni.
    overrides: svincoli
      .filter(s => s.periodo_override === 'estivo' || s.periodo_override === 'invernale')
      .map(s => ({ nome: s.giocatore, data_svincolo: s.data_svincolo, periodo_override: s.periodo_override })),
  };
}

// Come getStagioneSvincoli ma include anche i conteggi extra (esteri, U21
// gratuiti) usati solo per la panoramica in Control Room — non scrive nulla.
export async function getDettaglioSvincoliStagione(squadra) {
  const { start, end } = _rangeStagioneSvincoli();
  const { data, error } = await supabase
    .from('svincoli')
    .select('*')
    .eq('squadra', squadra)
    .gte('data_svincolo', start)
    .lte('data_svincolo', end);
  if (error) throw error;
  return { ..._conteggiaSvincoliDaStorico(data || []), ..._conteggiaSvincoliExtra(data || []) };
}

export async function ricostruisciStagioneSvincoli(squadra) {
  const { start, end } = _rangeStagioneSvincoli();
  const { data, error } = await supabase
    .from('svincoli')
    .select('*')
    .eq('squadra', squadra)
    .gte('data_svincolo', start)
    .lte('data_svincolo', end)
    .order('data_svincolo', { ascending: true });
  if (error) throw error;
  return _conteggiaSvincoliDaStorico(data || []);
}

export async function getStagioneSvincoli(squadra) {
  const ricostruito = await ricostruisciStagioneSvincoli(squadra);

  const { data, error } = await supabase.from('stagione_svincoli').select('*').eq('squadra', squadra).limit(1);
  if (error) throw error;

  let record = data?.[0];
  if (!record) {
    const iniziale = { squadra, ...ricostruito };
    const { data: creato, error: insErr } = await supabase
      .from('stagione_svincoli')
      .insert(iniziale)
      .select()
      .single();
    if (insErr) throw insErr;
    return { ...creato, _ricostruito_da_storico: true };
  }

  const mismatch =
    Number(record.count_ordinari || 0) !== ricostruito.count_ordinari ||
    Number(record.count_straord_estivi || 0) !== ricostruito.count_straord_estivi ||
    Number(record.count_straord_invernali || 0) !== ricostruito.count_straord_invernali ||
    Number(record.count_totale || 0) !== ricostruito.count_totale;

  if (mismatch) {
    const { data: aggiornato, error: updErr } = await supabase
      .from('stagione_svincoli')
      .update({ ...ricostruito, updated_at: new Date().toISOString() })
      .eq('squadra', squadra)
      .select()
      .single();
    if (!updErr && aggiornato) return { ...aggiornato, _ricostruito_da_storico: true };
    return { ...record, ...ricostruito, _ricostruito_da_storico: true };
  }

  return record;
}

export async function updateStagioneSvincoli(squadra, fields) {
  const { error } = await supabase.from('stagione_svincoli').update(fields).eq('squadra', squadra);
  if (error) throw error;
}

// Esegue lo svincolo completo:
// 1. Rimuove il giocatore dalla rosa
// 2. Registra il movimento finanziario (penale o indennizzo)
// 3. Inserisce il record in svincoli
// 4. Aggiorna i contatori in stagione_svincoli
// 5. Aggiorna il bilancio della squadra
function stagioneDaData(data = new Date()) {
  const y = data.getFullYear();
  const start = (data.getMonth() > 5 || (data.getMonth() === 5 && data.getDate() >= 1)) ? y : y - 1;
  return `${start}-${String(start + 1).slice(2)}`;
}

function giorniTra(a, b) {
  return Math.floor((b.getTime() - a.getTime()) / 86400000);
}

// ─── COSTANTI / DATE REGOLAMENTO ─────────────────────────────────────────────
export const SALARY_CAP = 75;

export function isMeseEsenteSalaryCap(date = new Date()) {
  const m = date.getMonth(); // 5=giugno, 6=luglio
  return m === 5 || m === 6;
}

// Salary cap fresco al momento della chiamata (non si fida di mercato_bloccato,
// che è aggiornato solo quando un client apre la tab Finanze e può essere
// stale proprio nel momento in cui serve controllarlo per bloccare un acquisto).
async function _calcolaSalaryCapSquadra(squadra, date = new Date()) {
  if (isMeseEsenteSalaryCap(date)) return { usato: 0, limite: Infinity, negativo: false };
  const [{ data: rosa }, { data: all }, { data: sq }, effetti] = await Promise.all([
    supabase.from('rosa').select('quot, anni_contratto, anni').eq('squadra', squadra).eq('in_vivaio', false),
    supabase.from('allenatori_carte').select('stipendio_sc').eq('squadra', squadra).limit(1),
    supabase.from('squadre').select('sc_bonus_obiettivi').eq('name', squadra).single(),
    getEffettiInvestimenti(squadra, getStagioneQuota(date)),
  ]);
  const scRosa = (rosa || []).reduce((s, p) => s + _calcolaStipCorretto(p.quot, p.anni_contratto, p.anni), 0);
  const scAllenatore = Number(all?.[0]?.stipendio_sc || 0);
  const usato = parseFloat((scRosa + scAllenatore).toFixed(2));
  const limite = SALARY_CAP + Number(sq?.sc_bonus_obiettivi || 0) + Number(effetti?.scBonusInvestimenti || 0);
  return { usato, limite, negativo: usato > limite };
}

export function getStatoMercatoRegolamento(date = new Date()) {
  const m = date.getMonth() + 1;
  const d = date.getDate();
  const h = date.getHours();
  const min = date.getMinutes();
  const minutes = h * 60 + min;
  const inEstivo = (m === 6 && minutes >= 9 * 60) || (m > 6 && m < 9) || (m === 9 && d <= 15);
  const inInvernale = (m === 1 && minutes >= 9 * 60) || (m === 2 && d <= 15);
  return { aperto: inEstivo || inInvernale, periodo: inEstivo ? 'estivo' : inInvernale ? 'invernale' : null };
}

export function getProssimaAperturaMercato(date = new Date()) {
  const y = date.getFullYear();
  const candidates = [
    new Date(y, 0, 1, 9, 0, 0, 0),
    new Date(y, 5, 1, 9, 0, 0, 0),
    new Date(y + 1, 0, 1, 9, 0, 0, 0),
    new Date(y + 1, 5, 1, 9, 0, 0, 0),
  ].filter(d => d > date).sort((a,b) => a - b);
  return candidates[0];
}

function _numero(value, fallback = 0) {
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
}

function _calcolaStipBaseDaQuotazione(quot) {
  return parseFloat((_numero(quot) / 5).toFixed(2));
}

function _calcolaClausolaRegolamento(quot) {
  return parseFloat((_numero(quot) * 1.75).toFixed(2));
}

// Art. 5.8: le uniche scadenze ammesse per un prestito sono 01/01 o 01/06,
// scelte direttamente (niente più "durata in mesi" da convertire: portava a
// risultati poco intuitivi/inconsistenti a seconda della data di firma).
function _prossimaScadenzaPrestitoValida(dataInizio = new Date()) {
  const d = new Date(dataInizio);
  d.setHours(0, 0, 0, 0);
  const year = d.getFullYear();
  const candidates = [
    new Date(year, 0, 1), new Date(year, 5, 1),
    new Date(year + 1, 0, 1), new Date(year + 1, 5, 1),
  ].filter(x => x > d).sort((a, b) => a - b);
  const c = candidates[0];
  // Niente toISOString(): convertirebbe a UTC e su un fuso avanti (Italia)
  // farebbe slittare la data indietro di un giorno (es. 01/01 → 31/12).
  return `${c.getFullYear()}-${String(c.getMonth() + 1).padStart(2, '0')}-${String(c.getDate()).padStart(2, '0')}`;
}

function _isScadenzaPrestitoValida(scadenza) {
  if (!scadenza) return false;
  const m = String(scadenza).match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (!m) return false;
  return (m[2] === '01' && m[3] === '01') || (m[2] === '06' && m[3] === '01');
}

function _validazioneEconomicaTrattativa(t = {}) {
  const tipo = t.tipo || 'cessione';
  const prezzo = _numero(t.prezzo, 0);
  const quot = _numero(t.quot_giocatore ?? t.quota_giocatore ?? t.quot ?? t.quotazione, 0);
  const isPrestito = String(tipo).startsWith('prestito');

  if (['cessione', 'scambio'].includes(tipo) && quot > 0 && prezzo > 0 && prezzo < quot / 2) {
    throw new Error(`Offerta non valida: il minimo è ½ quotazione (${(quot / 2).toFixed(2)}M).`);
  }

  if (tipo === 'prestito_secco') {
    const min = quot * 0.10;
    if (quot > 0 && prezzo < min) throw new Error(`Prestito secco non valido: minimo 10% della quotazione (${min.toFixed(2)}M).`);
    if (prezzo <= 0) throw new Error('Non sono ammessi prestiti gratuiti.');
  }

  if (['prestito_diritto','prestito_obbligo','prestito_condizionato'].includes(tipo)) {
    const min = quot * 0.50;
    const max = quot * 1.50;
    if (quot > 0 && (prezzo < min || prezzo > max)) {
      throw new Error(`Prestito con riscatto non valido: costo tra ${min.toFixed(2)}M e ${max.toFixed(2)}M.`);
    }
    if (prezzo <= 0) throw new Error('Non sono ammessi prestiti gratuiti.');
    // Art. 5.7: l'oneroso pagato subito alla firma è ALMENO il 10% della
    // quotazione (come il prestito secco), ma non è fisso: le due parti
    // possono pattuirne uno più alto.
    const oneroso = _numero(t.oneroso, 0);
    const minOneroso = quot * 0.10;
    if (quot > 0 && oneroso < minOneroso) {
      throw new Error(`Oneroso non valido: minimo 10% della quotazione (${minOneroso.toFixed(2)}M).`);
    }
  }

  if (isPrestito) {
    if (t.scadenza_prestito && !_isScadenzaPrestitoValida(t.scadenza_prestito)) {
      throw new Error('Scadenza prestito non valida: deve essere 01/01 o 01/06.');
    }
  }
}

function _isClausolaAttivabile(t = {}) {
  const rifiuti = Number(t.n_rifiuti || t.rifiuti || t.controffertate || 0);
  if (rifiuti >= 2) return true;
  const start = t.prima_offerta_at || t.created_at || t.data_offerta;
  if (!start) return false;
  return (new Date() - new Date(start)) >= 48 * 3600000;
}

function _inizioGiorno(date = new Date()) {
  return new Date(date.getFullYear(), date.getMonth(), date.getDate());
}

function _isPeriodoSvincoliConsentito(date = new Date()) {
  const m = date.getMonth();
  // Art. 6.1: svincoli ammessi dal 01/08 al 31/05.
  return !(m === 5 || m === 6); // giugno, luglio
}

function _getPeriodoStraordinariSvincoli(date = new Date()) {
  const m = date.getMonth();
  const d = date.getDate();
  // Estivo = mercato estivo 01/06-15/09; giugno/luglio restano bloccati sopra,
  // quindi gli straordinari estivi effettivamente utilizzabili sono 01/08-15/09.
  if ((m === 5) || (m === 6) || (m === 7) || (m === 8 && d <= 15)) return 'estivo';
  // Invernale = mercato invernale 01/01-15/02.
  if (m === 0 || (m === 1 && d <= 15)) return 'invernale';
  return null;
}

function _contaMensilitaGiaPagate(date = new Date()) {
  // Stagione stipendiale nuova: reset immediato il 01/06 dopo il pagamento finale della stagione precedente.
  // Conteggio mensile: giugno=0, luglio=1, agosto=2, ..., maggio=11.
  const m = date.getMonth(); // 0=gennaio, ..., 5=giugno, 11=dicembre
  if (m >= 5) return m - 5;      // giu 0, lug 1, ..., dic 6
  return m + 7;                  // gen 7, feb 8, ..., mag 11
}

function _contaMensilitaResidueDaPagare(date = new Date()) {
  // Le mensilità residue sono quelle ancora da pagare fino al prossimo 01/06 incluso.
  return 12 - _contaMensilitaGiaPagate(date);
}

export async function eseguiSvincolo({ squadra, player, tipo, estero = false, bilancioAttuale }) {
  const oggi = new Date();
  const oggiStr = oggi.toISOString().slice(0, 10);

  // Gli svincoli straordinari "estero" sono un caso a parte: sempre possibili
  // (non solo durante le finestre di mercato) e senza vincolo dei 30 giorni
  // dall'acquisto, validi quindi per qualsiasi giocatore in qualsiasi momento.
  const isStraordinarioEstero = (tipo === 'straordinario' || tipo === 'straordinario_u21') && estero;

  if (isStraordinarioEstero && !player.fuori_lista) {
    throw new Error(`${player.nome} non ha il badge "fuori rosa": lo svincolo estero è consentito solo per giocatori trasferiti all'estero e segnati fuori lista.`);
  }

  if (!isStraordinarioEstero && !_isPeriodoSvincoliConsentito(oggi)) {
    throw new Error('Svincoli non consentiti a giugno/luglio: sono ammessi solo dal 01/08 al 31/05.');
  }

  if (player.in_prestito) {
    throw new Error(`${player.nome} è attualmente in prestito: non può essere svincolato finché non rientra alla squadra originale o viene riscattato.`);
  }

  const periodoStraordinari = _getPeriodoStraordinariSvincoli(oggi);
  if (!isStraordinarioEstero && (tipo === 'straordinario' || tipo === 'straordinario_u21') && !periodoStraordinari) {
    throw new Error('Gli svincoli straordinari sono consentiti solo durante il mercato estivo (01/06-15/09, con giugno/luglio bloccati per gli svincoli) o invernale (01/01-15/02).');
  }

  if (!isStraordinarioEstero && player.data_acquisto) {
    const acquistatoIl = new Date(`${player.data_acquisto}T00:00:00`);
    const trascorsi = giorniTra(acquistatoIl, oggi);
    if (trascorsi < 30) {
      const disponibileDal = new Date(acquistatoIl.getTime() + 30 * 86400000).toISOString().slice(0, 10);
      throw new Error(`Non puoi svincolare ${player.nome} prima di 30 giorni dall'acquisto. Disponibile dal ${disponibileDal}.`);
    }
  }

  const contatoriPre = await getStagioneSvincoli(squadra);
  const totalePre = Number(contatoriPre?.count_totale || 0);

  // ── Calcola costi/indennizzi ──────────────────────────────────────────────
  const quot = Number(player.quot || 0);
  // Usa lo stesso stipendio corretto della UI, così preview e registrazione reale coincidono.
  const stip = _calcolaStipCorretto(player.quot, player.anni_contratto, player.anni);
  const isU21 = player.anni > 0 && player.anni <= 21;

  let costoTotale = 0;
  let indennizzo = 0;
  let mesiRimborsati = 0;
  let costoPenale = 0;
  let movDesc = '';

  if (tipo === 'ordinario') {
    // Penale per quotazione (art. 6.1)
    costoPenale = quot <= 10 ? 0.5 : quot <= 20 ? 1 : quot <= 30 ? 1.5 : 2;

    // Mensilità residue da pagare: prossime scadenze mensili dopo lo svincolo fino al 01/06 incluso.
    const mesiRimasti = _contaMensilitaResidueDaPagare(oggi);
    const costoMensile = parseFloat((stip / 12).toFixed(2));
    const costoStipendi = parseFloat((mesiRimasti * costoMensile).toFixed(2));

    costoTotale = parseFloat((costoPenale + costoStipendi).toFixed(2));
    movDesc = `Svincolo ordinario: ${player.nome} (penale ${costoPenale}M + ${mesiRimasti} mens. residue ${costoStipendi}M)`;

  } else if (tipo === 'straordinario' || tipo === 'straordinario_u21') {
    // Indennizzo: ½ quot (o ¾ se estero) — art. 6.1
    indennizzo = estero
      ? parseFloat((quot * 0.75).toFixed(2))
      : parseFloat((quot * 0.5).toFixed(2));

    // Rimborso delle mensilità già pagate nella stagione: 01/07, 01/08, ..., fino alla data di svincolo.
    // Se il giocatore è stato acquisito a mercato aperto durante la stagione corrente
    // (data_acquisto dopo l'01/06), vanno rimborsate SOLO le mensilità pagate da questa
    // squadra da quando lo possiede — non quelle già pagate dal venditore prima della cessione.
    mesiRimborsati = _contaMensilitaGiaPagate(oggi);
    if (player.data_acquisto) {
      const acquistatoIl = new Date(`${player.data_acquisto}T00:00:00`);
      const inizioStagione = new Date(stagioneStartYear(oggi), 5, 1);
      if (acquistatoIl > inizioStagione) {
        const mesiPagatiAllAcquisto = _contaMensilitaGiaPagate(acquistatoIl);
        mesiRimborsati = Math.max(0, mesiRimborsati - mesiPagatiAllAcquisto);
      }
    }
    const rimborsoStipendi = parseFloat((mesiRimborsati * stip / 12).toFixed(2));

    // Netto: indennizzo + rimborso stipendi (entrate per la squadra)
    indennizzo = parseFloat((indennizzo + rimborsoStipendi).toFixed(2));
    costoTotale = -indennizzo; // negativo = entrata
    movDesc = `Svincolo straordinario: ${player.nome} (+${indennizzo}M ind.${estero?' estero':''}+rimb.)`;

  } else if (tipo === 'straordinario_u21_nc') {
    // U21 non conteggiato: costo e guadagno 0
    costoTotale = 0;
    movDesc = `Svincolo U21 (nc): ${player.nome}`;
  }

  // Penale extra: 2M per ogni svincolo conteggiato oltre il 14° (art. 6.5).
  // Gli svincoli esteri non contano più né nella quota straordinari né nel
  // tetto dei 14 annuali (art. 6.1 aggiornato).
  const isConteggiatoPerTotale = tipo !== 'straordinario_u21_nc' && !estero;
  const numeroProgressivo = totalePre + (isConteggiatoPerTotale ? 1 : 0);
  const penaleOltre14 = isConteggiatoPerTotale && numeroProgressivo > 14 ? 2 : 0;
  if (penaleOltre14 > 0) {
    costoTotale = parseFloat((costoTotale + penaleOltre14).toFixed(2));
    movDesc += ` + penale oltre 14 svincoli ${penaleOltre14}M`;
  }

  // ── 1. Salva stats nella tabella svincolati prima di rimuovere ───────────────
  // IMPORTANTE: controlliamo l'errore. Se questa scrittura fallisce NON dobbiamo
  // procedere a cancellare il giocatore dalla rosa, altrimenti il giocatore
  // sparisce del tutto (né in rosa, né tra gli svincolati).
  let svincErr = null;
  try {
    await upsertSvincolatoSafe({
      nome: player.nome,
      ruolo: player.ruolo,
      anni: player.anni || 0,
      quot: player.quot || 0,
      stip: player.stip || 0,
      clausola: parseFloat(((player.quot || 0) * 1.75).toFixed(2)),
      fuori_lista: player.fuori_lista || false,
      squadra_serie_a: player.squadra_serie_a || null,
      partite: player.partite || 0,
      media_voto: player.media_voto || 0,
      media_fantavoto: player.media_fantavoto || 0,
      gol: player.gol || 0,
      assist: player.assist || 0,
      ammonizioni: player.ammonizioni || 0,
      espulsioni: player.espulsioni || 0,
      autogol: player.autogol || 0,
      rigori_parati: player.rigori_parati || 0,
      rigori_segnati: player.rigori_segnati || 0,
      rigori_sbagliati: player.rigori_sbagliati || 0,
      gol_subiti: player.gol_subiti || 0,
    }, stagioneDaData(oggi));
  } catch (e) { svincErr = e; }

  if (svincErr) {
    console.error('eseguiSvincolo: scrittura in svincolati fallita, ANNULLO lo svincolo per evitare di perdere il giocatore:', player.nome, svincErr);
    throw new Error(`Impossibile completare lo svincolo di ${player.nome}: errore nel salvataggio tra gli svincolati (${svincErr.message || svincErr.code || 'errore sconosciuto'}). Il giocatore è rimasto in rosa, nessuna modifica è stata applicata.`);
  }

  // ── 2. Rimuovi dalla rosa ─────────────────────────────────────────────────
  const { error: delErr } = await supabase.from('rosa').delete().eq('id', player.id);
  if (delErr) {
    console.error('eseguiSvincolo: cancellazione dalla rosa fallita dopo aver già scritto tra gli svincolati:', player.nome, delErr);
    throw new Error(`${player.nome} è stato salvato tra gli svincolati ma non è stato possibile rimuoverlo dalla rosa (${delErr.message || delErr.code || 'errore sconosciuto'}). Controlla manualmente per evitare un doppione.`);
  }

  // Il Listone (usato per la ricerca globale) deve riflettere subito che il
  // giocatore è tornato svincolato, non solo dopo il prossimo import Excel.
  try { await aggiornaFantaSquadraListone(player.nome, null); }
  catch (e) { console.warn('Sync listone dopo svincolo fallita:', e.message); }

  // Bonus pendenti dell'acquisto con cui questa squadra aveva preso il giocatore:
  // per uno svincolo ordinario/straordinario decadono senza alcun pagamento
  // (come confermato dalla lega); per uno svincolo estero vengono invece
  // liquidati al 50% a carico della lega (vedi _liquidaBonusPendentiSvincoloEstero).
  try {
    if (isStraordinarioEstero) await _liquidaBonusPendentiSvincoloEstero(player.nome, squadra);
    else await _annullaBonusPendenti(player.nome, squadra);
  }
  catch (e) { console.warn('Gestione bonus pendenti allo svincolo fallita:', e.message); }

  // ── 3. Aggiorna bilancio ──────────────────────────────────────────────────
  const nuovoBilancio = parseFloat((bilancioAttuale - costoTotale).toFixed(2));
  await supabase.from('squadre').update({ bilancio: nuovoBilancio }).eq('name', squadra);

  // ── 4. Movimento finanziario ──────────────────────────────────────────────
  await supabase.from('movimenti').insert({
    squadra,
    descrizione: movDesc,
    entrata: costoTotale < 0 ? Math.abs(costoTotale) : null,
    uscita: costoTotale > 0 ? costoTotale : null,
    data: oggiStr,
  });

  // ── 5. Record svincolo ────────────────────────────────────────────────────
  // Il trigger DB riforma_svincolo_rivendita gestisce l'eventuale clausola
  // sulla PRIMA rivendita: ordinario = decade; straordinario non estero =
  // quota pagata dal presidente; straordinario estero = quota pagata dalla lega.
  // Non ripetere il pagamento nel browser. Il saldo finale può quindi essere
  // diverso dal "nuovoBilancio" calcolato prima dell'INSERT qui sotto.
  // CRITICO: se questo insert fallisce silenziosamente (come accaduto in
  // passato), il record dello svincolo non finisce nello storico e la pagina
  // "Svincoli stagionali" — che periodicamente RICOSTRUISCE i contatori dallo
  // storico — può poi silenziosamente riportare indietro anche l'incremento
  // fatto correttamente al passo 6. Va quindi sempre controllato l'errore.
  const { error: svincoliInsErr } = await supabase.from('svincoli').insert({
    squadra, giocatore: player.nome, quot, anni: player.anni,
    tipo, costo_penale: costoPenale, indennizzo,
    mesi_rimborsati: mesiRimborsati, estero,
    data_svincolo: oggiStr,
  });
  if (svincoliInsErr) {
    console.error('eseguiSvincolo: insert in svincoli fallito:', player.nome, svincoliInsErr);
    throw new Error(`${player.nome} è stato rimosso dalla rosa e il movimento finanziario è stato registrato, ma la registrazione nello storico svincoli è FALLITA (${svincoliInsErr.message || svincoliInsErr.code || 'errore sconosciuto'}). I contatori "svincoli stagionali" NON sono stati aggiornati per evitare disallineamenti — serve un intervento manuale per completare la registrazione.`);
  }

  // ── 6. Aggiorna contatori stagione ────────────────────────────────────────
  const contatori = contatoriPre;
  if (contatori) {
    const history = Array.isArray(contatori.svincolati_history) ? contatori.svincolati_history : [];
    const riacquistabileDal = new Date(oggi.getTime() + 60 * 86400000).toISOString().slice(0, 10);
    history.push({ nome: player.nome, data_svincolo: oggiStr, riacquistabile_dal: riacquistabileDal });

    const isConteggiato = tipo !== 'straordinario_u21_nc' && !estero;
    const isStraord = tipo === 'straordinario' || tipo === 'straordinario_u21';
    const periodo = _getPeriodoStraordinariSvincoli(oggi);
    const isEstivo = periodo === 'estivo';
    const isInvernale = periodo === 'invernale';

    await updateStagioneSvincoli(squadra, {
      count_ordinari:            contatori.count_ordinari + (tipo === 'ordinario' ? 1 : 0),
      count_straord_estivi:      contatori.count_straord_estivi + (isStraord && isEstivo && isConteggiato ? 1 : 0),
      count_straord_invernali:   contatori.count_straord_invernali + (isStraord && isInvernale && isConteggiato ? 1 : 0),
      count_totale:              contatori.count_totale + (isConteggiato ? 1 : 0),
      svincolati_history:        history,
    });
  }

  return { ok: true, costoTotale, nuovoBilancio, movDesc };
}

// ─── RIFORMA ECONOMICA 2026: entrata in vigore dal 13/11/2026 ───────────────
// Data confrontata nel fuso orario della Lega. Nessun ricalcolo dei movimenti
// già registrati. La formula giornata si applica al momento del salvataggio.
export const RIFORMA_ECONOMICA_DAL = '2026-11-13';

function _dataLocaleRegole(data = new Date()) {
  if (typeof data === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(data)) return data;
  const date = data instanceof Date ? data : new Date(data);
  if (Number.isNaN(date.getTime())) throw new Error('Data non valida per il calcolo della riforma economica.');
  return new Intl.DateTimeFormat('sv-SE', {
    timeZone: 'Europe/Stockholm', year: 'numeric', month: '2-digit', day: '2-digit',
  }).format(date);
}

export function isRiformaEconomicaAttiva(data = new Date()) {
  return _dataLocaleRegole(data) >= RIFORMA_ECONOMICA_DAL;
}

// Il netto precedente comprende gol, risultato, bonus/malus dei giocatori e
// l'eventuale penalità 'formazione non schierata'. Gli investimenti, che il
// Calcolatore Giornata paga con movimenti separati, restano separati.
export function calcolaGuadagnoGiornataRiformato(nettoPrecedente, data = new Date()) {
  const netto = Number(nettoPrecedente);
  if (!Number.isFinite(netto)) throw new Error('Guadagno netto non valido.');
  const nuovo = isRiformaEconomicaAttiva(data) ? 0.5 + 0.6 * netto : netto;
  return Number(nuovo.toFixed(2));
}

// ─── TASSE SETTIMANALI (art. 7.1) ─────────────────────────────────────────────

// Calcola la tassa settimanale per un dato bilancio
// art. 7.1 + 7.1.2: tassa sempre attiva. Prima della riforma il flat 1%
// in modalita auto valeva per giugno-luglio; dal 13/11/2026 per giugno-agosto.
// Un admin può ancora forzare manualmente 'flat' o 'scaglioni' dalla Control Room.
export function calcolaTassa(bilancio, modalitaOverride = 'auto', dataRiferimento = new Date()) {
  const saldo = Number(bilancio);
  if (!Number.isFinite(saldo) || saldo <= 0) return { perc: 0, importo: 0, flat: false, marginale: false };

  const dataLocale = _dataLocaleRegole(dataRiferimento);
  const mese = Number(dataLocale.slice(5, 7));
  const riformaAttiva = isRiformaEconomicaAttiva(dataRiferimento);

  // Fino al 15/11/2026 manteniamo ESATTAMENTE il vecchio calcolo retroattivo.
  // Dal 13/11/2026 in estate (giugno-agosto) il regime auto resta flat 1%.
  const mesiFlatAuto = riformaAttiva ? [6, 7, 8] : [6, 7];
  let isPeriodoFlat;
  if (modalitaOverride === 'flat') isPeriodoFlat = true;
  else if (modalitaOverride === 'scaglioni') isPeriodoFlat = false;
  else isPeriodoFlat = mesiFlatAuto.includes(mese);

  if (isPeriodoFlat) return {
    perc: 1, importo: Number((saldo * 0.01).toFixed(2)),
    flat: true, marginale: false,
  };

  if (!riformaAttiva) {
    // Regolamento storico: percentuale applicata all'INTERO saldo.
    if (saldo <= 20)  return { perc: 1,  importo: Number((saldo * 0.01).toFixed(2)) };
    if (saldo <= 40)  return { perc: 2,  importo: Number((saldo * 0.02).toFixed(2)) };
    if (saldo <= 60)  return { perc: 3,  importo: Number((saldo * 0.03).toFixed(2)) };
    if (saldo <= 80)  return { perc: 5,  importo: Number((saldo * 0.05).toFixed(2)) };
    if (saldo <= 100) return { perc: 8,  importo: Number((saldo * 0.08).toFixed(2)) };
    return                   { perc: 10, importo: Number((saldo * 0.10).toFixed(2)) };
  }

  // Regime NUOVO: ogni aliquota tassa SOLO la quota di saldo nel suo scaglione.
  const scaglioni = [
    { fino: 20, aliquota: 1 },
    { fino: 40, aliquota: 3 },
    { fino: 60, aliquota: 5 },
    { fino: 80, aliquota: 8 },
    { fino: 100, aliquota: 12 },
    { fino: Infinity, aliquota: 15 },
  ];
  let da = 0;
  let importo = 0;
  let perc = 0;
  const dettagli = [];
  for (const scaglione of scaglioni) {
    const base = Math.max(0, Math.min(saldo, scaglione.fino) - da);
    if (base <= 0) break;
    const impostaFascia = base * scaglione.aliquota / 100;
    importo += impostaFascia;
    perc = scaglione.aliquota;
    dettagli.push({ da, a: Math.min(saldo, scaglione.fino), base, perc, importo: Number(impostaFascia.toFixed(2)) });
    da = scaglione.fino;
  }
  const importoArrotondato = Number(importo.toFixed(2));
  return {
    perc, importo: importoArrotondato, flat: false, marginale: true,
    aliquotaEffettiva: Number((importoArrotondato / saldo * 100).toFixed(2)),
    dettagli,
  };
}

// 'auto' (calendario estivo) | 'flat' (forza 1%) | 'scaglioni' (forza scaglioni)
export async function getModalitaTassazione() {
  const { data } = await supabase.from('impostazioni').select('valore').eq('chiave', 'modalita_tassazione').limit(1);
  return data?.[0]?.valore || 'auto';
}
export async function setModalitaTassazione(valore) {
  await supabase.from('impostazioni').upsert({ chiave: 'modalita_tassazione', valore }, { onConflict: 'chiave' });
}

// Tassa sempre attiva (art. 7.1 + 7.1.2: giu-ago = 1% flat, resto = scaglioni)
export function isTassaAttiva() {
  return true;
}

export async function getTassePagate(squadra, { throwOnError = false } = {}) {
  const { data, error } = await supabase.from('tasse_settimanali')
    .select('*').eq('squadra', squadra).order('data_controllo', { ascending: false });
  if (error && throwOnError) throw error;
  if (error) return [];
  return data;
}

// Applica la tassa settimanale (domenica alle 23:00)
export async function applicaTassaSettimana(squadra, bilancioCorrente, dataControllo = null, settimanaLabel = null, modalitaOverride = 'auto') {
  const { perc, importo, flat, marginale } = calcolaTassa(bilancioCorrente, modalitaOverride, dataControllo || new Date());
  if (importo <= 0) return { skip: true, motivo: 'Bilancio 0 o negativo' };

  const oggi = new Date().toISOString().slice(0, 10);
  const dataRef = dataControllo || oggi;
  const { week, year } = getWeekNumber(new Date(dataRef));
  const wLabel = settimanaLabel || `${week}/${year}`;

  // Deduplicazione per settimana ISO: controlla tutte le domeniche della stessa settimana
  // Questo previene doppi pagamenti quando la tassa viene applicata in giorni diversi
  // della stessa settimana (es. sabato E lunedì successivo) che hanno domeniche diverse.
  const lunedi = new Date(dataRef);
  const d = lunedi.getDay(); // 0=dom
  lunedi.setDate(lunedi.getDate() - (d === 0 ? 6 : d - 1)); // inizio settimana ISO (lunedì)
  const domenicaSettimana = new Date(lunedi);
  domenicaSettimana.setDate(lunedi.getDate() + 6); // domenica della stessa settimana ISO
  const lunediStr = lunedi.toISOString().slice(0, 10);
  const domenicaStr = domenicaSettimana.toISOString().slice(0, 10);

  const { data: giaSettimana } = await supabase
    .from('tasse_settimanali')
    .select('id')
    .eq('squadra', squadra)
    .gte('data_controllo', lunediStr)
    .lte('data_controllo', domenicaStr)
    .limit(1);
  if (giaSettimana?.length) return { skip: true, motivo: `Tassa settimana ${wLabel} già applicata` };

  // Inserisce record tassa — usa data_controllo = domenica per deduplicazione
  const { error: insErr } = await supabase.from('tasse_settimanali').insert({
    squadra, bilancio_al_controllo: bilancioCorrente,
    percentuale: perc, importo_tassa: importo,
    data_controllo: dataRef, applicata: true,
  });
  // Se l'insert fallisce (es. già inserito da altro client), salta silenziosamente
  if (insErr) return { skip: true, motivo: 'Già applicata (race condition)' };

  // Scala dal bilancio
  const nuovoBilancio = parseFloat((bilancioCorrente - importo).toFixed(2));
  await supabase.from('squadre').update({ bilancio: nuovoBilancio }).eq('name', squadra);
  const desc = flat
    ? `Tassa settimanale 1% flat (bilancio ${Number(bilancioCorrente).toFixed(2)}M) settimana ${wLabel}${modalitaOverride === 'flat' ? ' [flat impostata da admin]' : ''}`
    : marginale
      ? `Tassa settimanale marginale fino al ${perc}% (bilancio ${Number(bilancioCorrente).toFixed(2)}M) settimana ${wLabel}${modalitaOverride === 'scaglioni' ? ' [scaglioni impostati da admin]' : ''}`
      : `Tassa settimanale ${perc}% (bilancio ${Number(bilancioCorrente).toFixed(2)}M) settimana ${wLabel}${modalitaOverride === 'scaglioni' ? ' [scaglioni impostati da admin]' : ''}`;
  await supabase.from('movimenti').insert({ squadra, descrizione: desc, uscita: importo, data: oggi });
  return { ok: true, importo, nuovoBilancio };
}

// ─── PAGAMENTI AUTOMATICI ─────────────────────────────────────────────────────
// Replicato da App.jsx per uso server-side
function _calcolaStipCorretto(quot, anniContratto, anni) {
  const base = parseFloat((Number(quot || 0) / 5).toFixed(2));
  const isU21 = anni > 0 && anni <= 21;
  const ac = anniContratto || 0;
  if (isU21 || ac <= 1) return base;
  if (ac === 2) return parseFloat((base * 1.1).toFixed(2));
  if (ac === 3) return parseFloat((base * 1.2).toFixed(2));
  return parseFloat((base * 0.9).toFixed(2));
}

// Restituisce la data dell'ultima domenica (YYYY-MM-DD)
// La tassa scatta ogni domenica alle 23:00 — la domenica è la chiave di deduplicazione settimanale
export function getDomenicaCorrente() {
  const d = new Date();
  const giorno = d.getDay(); // 0=dom, 1=lun, ..., 6=sab
  const diff = giorno === 0 ? 0 : -giorno; // rimane domenica se è domenica, altrimenti torna alla domenica precedente
  d.setDate(d.getDate() + diff);
  return d.toISOString().slice(0, 10);
}

// Restituisce il primo giorno del mese corrente (YYYY-MM-DD)
function getPrimoDiMese() {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-01`;
}

function getMeseCorrenteRange() {
  const d = new Date();
  const start = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-01`;
  const next = new Date(d.getFullYear(), d.getMonth() + 1, 1);
  const end = `${next.getFullYear()}-${String(next.getMonth() + 1).padStart(2, '0')}-01`;
  return { start, end, meseISO: start.slice(0, 7) };
}

// Data odierna in formato YYYY-MM-DD basata sul calendario LOCALE (non UTC).
// Va usata al posto di `new Date().toISOString().slice(0,10)` per scrivere i movimenti datati:
// toISOString() converte prima in UTC, quindi nelle prime ore dopo mezzanotte locale (l'Italia è
// avanti rispetto a UTC) può restituire ancora il giorno precedente — un movimento registrato la
// notte del cambio mese finisce datato al mese sbagliato e getMeseCorrenteRange() (che usa il
// calendario locale) non lo trova più nel mese corrente.
export function getOggiLocale() {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

function isPagamentoStipendiDescrizione(descrizione = '') {
  const d = String(descrizione || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .trim();

  // Deve riconoscere tutti i formati storici/manuali usati nei movimenti:
  // - "Pagamento stipendi 2026-07"
  // - "Pagamento stipendi luglio 2026"
  // - "Stipendi mensili (luglio)"
  // - "Stipendi mensili luglio"
  // - "Stipendi luglio 2026"
  // Dal 1° del mese successivo lo stato torna da pagare perché il filtro data
  // di getControlRoomStatus/applicaStipendioATutti usa sempre il mese corrente.
  return (
    d.startsWith('pagamento stipendi') ||
    d.startsWith('paga stipendi') ||
    d.startsWith('stipendi mensili') ||
    d.startsWith('stipendio mensile') ||
    d === 'stipendi' ||
    /^stipendi(\s|\(|$)/.test(d)
  );
}

function isEntrateStadioDescrizione(descrizione = '') {
  const d = String(descrizione || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .trim();

  return (
    d.startsWith('entrate stadio') ||
    d.startsWith('entrata stadio') ||
    d.startsWith('guadagno stadio') ||
    d.startsWith('stadio mensile') ||
    d.includes('guadagno mensile stadio')
  );
}


// Numero settimana ISO (1-53) per identificare univocamente la settimana
function getWeekNumber(d = new Date()) {
  const date = new Date(Date.UTC(d.getFullYear(), d.getMonth(), d.getDate()));
  const dayNum = date.getUTCDay() || 7;
  date.setUTCDate(date.getUTCDate() + 4 - dayNum);
  const yearStart = new Date(Date.UTC(date.getUTCFullYear(), 0, 1));
  return { week: Math.ceil((((date - yearStart) / 86400000) + 1) / 7), year: date.getUTCFullYear() };
}

export async function applicaPagamentiAutomatici() {
  const oggi = new Date();
  const oggiStr = oggi.toISOString().slice(0, 10);
  const ora = oggi.getHours();
  const results = { tasse: [], stipendi: [], stadio: [], vivaio: [], vivaioDecisioni: [], errori: [] };
  try {
    const vivaioCheck = await processaDecisioniVivaio(null, { consentiSvincoloAutomatico: true });
    if (vivaioCheck?.richieste?.length || vivaioCheck?.svincolati?.length || vivaioCheck?.scadute?.length) results.vivaioDecisioni.push(vivaioCheck);
  } catch(e) { results.errori.push(`Decisioni vivaio: ${e.message}`); }
  try {
    const rientri = await processaRientriPrestitoProgrammato();
    if (rientri?.length) results.prestitiProgrammato = rientri;
  } catch(e) { results.errori.push(`Rientri prestito programmati: ${e.message}`); }

  // Carica tutte le squadre
  const { data: squadre } = await supabase.from('squadre').select('name, bilancio');
  if (!squadre?.length) return results;

  // NOTA: le tasse settimanali NON sono più automatiche.
  // Si applicano solo manualmente dalla Admin Control Room, così resta sempre possibile
  // decidere quando confermarle e annullarle in caso di errore.

  // ── STIPENDI MENSILI + STADIO ────────────────────────────────────────────
  // Applica il 1° del mese DALLE 9:00 in poi
  const primoDiMese = getPrimoDiMese();
  const meseISO = oggi.toISOString().slice(0, 7); // YYYY-MM
  if (oggiStr === primoDiMese && ora >= 9) {
    for (const sq of squadre) {
      try {
        // Controlla se gli stipendi sono già stati pagati in qualunque formato nel mese corrente.
        const stipDesc = `Pagamento stipendi ${meseISO}`;
        const { start: meseStartAuto, end: meseEndAuto } = getMeseCorrenteRange();
        const { data: gia } = await supabase
          .from('movimenti')
          .select('id, descrizione, data')
          .eq('squadra', sq.name)
          .gte('data', meseStartAuto)
          .lt('data', meseEndAuto);
        if ((gia || []).some(m => isPagamentoStipendiDescrizione(m.descrizione))) continue;

        // Calcola totale stipendi dalla rosa attiva
        const { data: rosa } = await supabase
          .from('rosa')
          .select('quot, anni_contratto, anni')
          .eq('squadra', sq.name)
          .eq('in_vivaio', false);

        const stipRosa = (rosa || []).reduce(
          (sum, p) => sum + _calcolaStipCorretto(p.quot, p.anni_contratto, p.anni), 0
        );

        // SC allenatore (5M fissi se carta scelta)
        const { data: all } = await supabase
          .from('allenatori_carte')
          .select('stipendio_sc')
          .eq('squadra', sq.name)
          .single()
          .catch(() => ({ data: null }));
        const stipAll = Number(all?.stipendio_sc || 0);

        const totalStip = parseFloat((stipRosa + stipAll).toFixed(2));
        const rata = parseFloat((totalStip / 12).toFixed(2));
        const nuovoBilancio = parseFloat((sq.bilancio - rata).toFixed(2));

        await supabase.from('movimenti').insert({
          squadra: sq.name,
          descrizione: stipDesc,
          uscita: rata,
          data: oggiStr,
        });
        await supabase.from('squadre').update({
          bilancio: nuovoBilancio,
          salary_used: totalStip,
        }).eq('name', sq.name);

        sq.bilancio = nuovoBilancio;
        results.stipendi.push({ squadra: sq.name, rata, nuovoBilancio });
      } catch(e) { results.errori.push(`Stipendi ${sq.name}: ${e.message}`); }
    }

    // Entrate stadio mensili: 4M base, 5.5M se "Ristrutturazione Stadio" presente
    const stadioDesc = `Entrate stadio ${meseISO}`;
    for (const sq of squadre) {
      try {
        const { start: meseStartStadio, end: meseEndStadio } = getMeseCorrenteRange();
        const { data: giaStadio } = await supabase
          .from('movimenti')
          .select('id, descrizione, data')
          .eq('squadra', sq.name)
          .gte('data', meseStartStadio)
          .lt('data', meseEndStadio);
        if ((giaStadio || []).some(m => isEntrateStadioDescrizione(m.descrizione))) continue;

        const { data: inv } = await supabase
          .from('investimenti')
          .select('id')
          .eq('squadra', sq.name)
          .eq('nome', 'Ristrutturazione Stadio')
          .limit(1);
        const entrata = inv?.length ? 5.5 : 4;
        const nuovoBilancio = parseFloat((Number(sq.bilancio || 0) + entrata).toFixed(2));

        await supabase.from('movimenti').insert({
          squadra: sq.name,
          descrizione: stadioDesc,
          entrata,
          data: oggiStr,
        });
        await supabase.from('squadre').update({ bilancio: nuovoBilancio }).eq('name', sq.name);

        sq.bilancio = nuovoBilancio;
        results.stadio.push({ squadra: sq.name, importo: entrata, nuovoBilancio });
      } catch(e) { results.errori.push(`Stadio ${sq.name}: ${e.message}`); }
    }

    if (results.stipendi.length > 0) {
      await sendTelegramNotification('stipendi_applicati', { mese: meseISO, automatico: true });
    }
    if (results.stadio.length > 0) {
      await sendTelegramNotification('stadio_applicato', { mese: meseISO, automatico: true });
    }
  }

  // ── COSTO VIVAIO ANNUALE ────────────────────────────────────────────────
  // Art. 3.4.4: 4M obbligatori per tutti entro il 15/08 alle 23:59.
  if (oggi.getMonth() + 1 === 8 && (oggi.getDate() > 15 || (oggi.getDate() === 15 && (oggi.getHours() > 23 || (oggi.getHours() === 23 && oggi.getMinutes() >= 59))))) {
    const stagione = getStagioneQuota(oggi);
    const desc = `Costo mantenimento vivaio ${stagione}`;
    for (const sq of squadre) {
      try {
        const { data: gia } = await supabase.from('movimenti')
          .select('id').eq('squadra', sq.name).eq('descrizione', desc).limit(1);
        if (gia?.length) continue;
        const nuovoBilancio = parseFloat((Number(sq.bilancio || 0) - 4).toFixed(2));
        await supabase.from('movimenti').insert({ squadra: sq.name, descrizione: desc, uscita: 4, data: oggiStr });
        await supabase.from('squadre').update({ bilancio: nuovoBilancio, vivaio_pagato: true, vivaio_stagione_pagata: stagione, vivaio_pagato_il: oggiStr }).eq('name', sq.name);
        sq.bilancio = nuovoBilancio;
        results.vivaio.push({ squadra: sq.name, importo: 4, nuovoBilancio });
      } catch(e) { results.errori.push(`Vivaio ${sq.name}: ${e.message}`); }
    }
  }

  return results;
}

// ─── BILANCIO NEGATIVO (art. 7.2) ─────────────────────────────────────────────

// Fasce penalità bilancio negativo (art. 7.2) — regolamento aggiornato
// Soglie -10/-20/-30: il periodo di tolleranza è sempre di sette giorni.
const FASCE_NEG = [
  { max: -10, pts: 5  },
  { max: -20, pts: 10 },
  { max: -30, pts: 15 },
];

export function getFasciaBilancioNeg(bilancio) {
  if (bilancio >= 0) return null;
  if (bilancio >= -10) return FASCE_NEG[0];
  if (bilancio >= -20) return FASCE_NEG[1];
  if (bilancio >= -30) return FASCE_NEG[2];
  return FASCE_NEG[2]; // oltre -30M: stessa fascia massima
}

export function getPenalitaNeg(bilancio, settimane) {
  const fascia = getFasciaBilancioNeg(bilancio);
  if (!fascia) return null;
  return {
    punti: fascia.pts,
    euro4: null,
    fallimento5: false, // rimosso nel nuovo regolamento
  };
}

// Il database registra l'inizio del periodo. Il conteggio usa settimane
// effettive e rimane compatibile con le date già registrate.
export async function aggiornaStatoBilancioNeg(squadra) {
  const { data: sq } = await supabase.from('squadre')
    .select('bilancio,bilancio_neg_iniziato_at,bilancio_neg_dal,bilancio_neg_settimane')
    .eq('name', squadra).single();
  if (!sq) return;
  if (Number(sq.bilancio) >= 0) return { reset: true, cambiato: false };

  const inizio = Date.parse(sq.bilancio_neg_iniziato_at || `${sq.bilancio_neg_dal}T00:00:00`);
  if (!Number.isFinite(inizio)) return;
  const settimane = Math.max(0, Math.floor((Date.now() - inizio) / (7 * 86400000))) + 1;
  if (settimane === sq.bilancio_neg_settimane) return { settimane, cambiato: false };
  const query = supabase.from('squadre').update({ bilancio_neg_settimane: settimane })
    .eq('name', squadra).lt('bilancio', 0);
  const { error } = await (sq.bilancio_neg_iniziato_at
    ? query.eq('bilancio_neg_iniziato_at', sq.bilancio_neg_iniziato_at)
    : query.eq('bilancio_neg_dal', sq.bilancio_neg_dal));
  return { settimane, cambiato: !error };
}

// ─── FAIR SPENDING (art. 7.3) ─────────────────────────────────────────────────

// Determina il semestre corrente
// Periodo 1 (estivo):    16/09 incluso → 15/02 incluso
// Periodo 2 (invernale): 16/02 incluso → 15/09 incluso
export function getSemestreCorrente() {
  const oggi = new Date();
  const m = oggi.getMonth() + 1, d = oggi.getDate(), y = oggi.getFullYear();

  // Siamo nel Periodo 1 se: dal 16/09 in poi, oppure fino al 15/02 incluso
  const isPeriodo1 =
    (m === 9 && d >= 16) || m > 9 ||   // dal 16/09 in poi
    m === 1 ||                           // tutto gennaio
    (m === 2 && d <= 15);               // fino al 15/02 incluso

  if (isPeriodo1) {
    const anno = m >= 9 ? y : y - 1;
    const inizioStr = `${anno}-09-16`;
    const fineStr   = `${anno+1}-02-15`;
    return {
      label:  `Periodo 1 (${anno}-${anno+1})`,
      inizio: new Date(`${inizioStr}T12:00:00`), // mezzogiorno evita shift UTC
      fine:   new Date(`${fineStr}T12:00:00`),
      inizioStr,
      fineStr,
    };
  }

  // Periodo 2: 16/02 → 15/09
  const inizioStr = `${y}-02-16`;
  const fineStr   = `${y}-09-15`;
  return {
    label:  `Periodo 2 (${y})`,
    inizio: new Date(`${inizioStr}T12:00:00`),
    fine:   new Date(`${fineStr}T12:00:00`),
    inizioStr,
    fineStr,
  };
}

// Calcola il netto speso in un semestre dai movimenti
export async function calcolaNettoSpeso(squadra, dataInizio, dataFine) {
  // Accetta sia oggetti Date che stringhe ISO (YYYY-MM-DD)
  const inizioStr = typeof dataInizio === 'string' ? dataInizio : dataInizio.toISOString().slice(0,10);
  const fineStr   = typeof dataFine   === 'string' ? dataFine   : dataFine.toISOString().slice(0,10);
  const movs = await getMovimentiFPF(squadra, inizioStr, fineStr);
  return parseFloat(movs.reduce((acc, m) => acc + m.contributo, 0).toFixed(2));
}

// Calcola la penalità fair spending per un dato netto
export function calcolaFairSpending(netto) {
  // art. 7.3 — soglia sicura 50M, 3 fasce di penalità
  if (netto <= 50) return { zona: 'sicura', multa: 0,  giorni: 0, pt: 0, euro: 0 };
  if (netto <= 55) return { zona: '50-55',  multa: 10, giorni: 0, pt: 0, euro: 0 };
  if (netto <= 60) return { zona: '55-60',  multa: 15, giorni: 0, pt: 2, euro: 0 };
  return             { zona: '>60',    multa: 20, giorni: 0, pt: 4, euro: 5  };
}

export async function getFairSpending(squadra) {
  const { data, error } = await supabase.from('fair_spending')
    .select('*').eq('squadra', squadra).order('created_at', { ascending: false });
  if (error) return [];
  return data;
}

// ─── ALLENATORI CARTE (art. 9) ────────────────────────────────────────────────

export async function getAllenatori(stagione = getStagioneQuota(), { throwOnError = false } = {}) {
  const { data, error } = await supabase.from('allenatori_carte')
    .select('*').eq('stagione', stagione).order('nome');
  if (error && throwOnError) throw error;
  if (error) return [];
  return data;
}

export async function getAllenatoreBySquadra(squadra, stagione = getStagioneQuota(), { throwOnError = false } = {}) {
  const { data, error } = await supabase.from('allenatori_carte')
    .select('*').eq('squadra', squadra).eq('stagione', stagione).limit(1);
  if (error && throwOnError) throw error;
  return data?.[0] ?? null;
}

export async function getObiettiviCarta(allenatore, stagione = getStagioneQuota(), { throwOnError = false } = {}) {
  const { data, error } = await supabase.from('obiettivi_carte')
    .select('*').eq('allenatore', allenatore).eq('stagione', stagione).order('ordine');
  if (error && throwOnError) throw error;
  if (error) return [];
  return data;
}

export async function getProgressoObiettivi(squadra, stagione = getStagioneQuota(), { throwOnError = false } = {}) {
  const { data, error } = await supabase.from('progresso_obiettivi')
    .select('*, obiettivi_carte(*)').eq('squadra', squadra).eq('stagione', stagione);
  if (error && throwOnError) throw error;
  if (error) return [];
  return data;
}

function _fineCampionatoObiettivi(stagione = getStagioneQuota()) {
  const startYear = Number(String(stagione).slice(0, 4)) || new Date().getFullYear();
  return `${startYear + 1}-05-31`;
}

function _oggiISO() {
  return new Date().toISOString().slice(0, 10);
}

function _isObiettivoFinale(tipo) {
  return ['ds', 'dg'].includes(String(tipo || '').toLowerCase());
}

async function _getObiettivoCartaById(obiettivoId) {
  const { data, error } = await supabase.from('obiettivi_carte').select('*').eq('id', obiettivoId).single();
  if (error) throw error;
  return data;
}

async function _getBilancioSquadra(squadra) {
  const { data, error } = await supabase.from('squadre').select('bilancio, guad_obiettivi, sc_bonus_obiettivi').eq('name', squadra).single();
  if (error) throw error;
  return data || { bilancio: 0, guad_obiettivi: 0, sc_bonus_obiettivi: 0 };
}

async function _applicaMovimentoObiettivo({ squadra, obiettivo, importo, descrizione, data = _oggiISO() }) {
  const sq = await _getBilancioSquadra(squadra);
  const nuovoBilancio = parseFloat((Number(sq.bilancio || 0) + Number(importo || 0)).toFixed(2));
  const nuovoGuadObiettivi = parseFloat((Number(sq.guad_obiettivi || 0) + Number(importo || 0)).toFixed(2));
  const updateFields = { bilancio: nuovoBilancio, guad_obiettivi: nuovoGuadObiettivi };
  // Art. 9.4: ogni obiettivo allenatore completato dà anche +1M al limite salary cap.
  if (importo > 0 && String(obiettivo.tipo || '').toLowerCase() === 'allenatore') {
    updateFields.sc_bonus_obiettivi = parseFloat((Number(sq.sc_bonus_obiettivi || 0) + 1).toFixed(2));
  }
  await supabase.from('squadre').update(updateFields).eq('name', squadra);
  await supabase.from('movimenti').insert({
    squadra,
    descrizione,
    entrata: importo > 0 ? Number(importo) : null,
    uscita: importo < 0 ? Math.abs(Number(importo)) : null,
    data,
  });
  return nuovoBilancio;
}

export async function upsertProgresso(squadra, obiettivoId, fields, stagione = getStagioneQuota()) {
  const obiettivo = await _getObiettivoCartaById(obiettivoId);
  const tipo = String(obiettivo.tipo || '').toLowerCase();
  const completato = Boolean(fields.completato);
  const fallito = Boolean(fields.fallito);
  const finale = _isObiettivoFinale(tipo);
  const fineCampionato = _fineCampionatoObiettivi(stagione);

  const payload = {
    squadra,
    obiettivo_id: obiettivoId,
    stagione,
    ...fields,
  };

  if (completato) {
    payload.fallito = false;
    payload.completato_il = payload.completato_il || _oggiISO();
    payload.incassabile_il = finale ? fineCampionato : _oggiISO();
  }
  if (fallito) {
    payload.completato = false;
    payload.fallito_il = payload.fallito_il || _oggiISO();
  }
  if (fields.completato === false) {
    payload.incassato = false;
    payload.incassato_il = null;
    payload.incassabile_il = null;
  }
  if (fields.fallito === false) {
    payload.malus_applicato = false;
    payload.malus_applicato_il = null;
  }

  const { error } = await supabase.from('progresso_obiettivi').upsert(payload, { onConflict: 'squadra,obiettivo_id,stagione' });
  if (error) throw error;

  // Obiettivi allenatore: il premio è incassabile subito al completamento.
  // DS/DG: restano completati/falliti ma premio e malus sono solo manuali,
  // applicabili dagli admin dal 31/05 in poi (art. 9.2) — vedi incassaObiettivo
  // e applicaMalusObiettivo, mai chiamati automaticamente qui per i DS/DG.
  if (completato && !finale) {
    await incassaObiettivo(squadra, obiettivoId, stagione);
  }
}

export async function incassaObiettivo(squadra, obiettivoId, stagione = getStagioneQuota()) {
  const obiettivo = await _getObiettivoCartaById(obiettivoId);
  const { data: prog, error: progErr } = await supabase.from('progresso_obiettivi')
    .select('*').eq('squadra', squadra).eq('obiettivo_id', obiettivoId).eq('stagione', stagione).single();
  if (progErr) throw progErr;
  if (!prog?.completato) throw new Error('Obiettivo non completato.');
  if (prog.incassato) return { giaIncassato: true };

  const tipo = String(obiettivo.tipo || '').toLowerCase();
  const finale = _isObiettivoFinale(tipo);
  const incassabileIl = prog.incassabile_il || (finale ? _fineCampionatoObiettivi(stagione) : _oggiISO());
  if (finale && _oggiISO() < incassabileIl) {
    throw new Error(`Gli obiettivi DS/DG sono incassabili dal ${incassabileIl}.`);
  }

  const importo = Number(obiettivo.guadagno || (finale ? 5 : 2));
  if (importo <= 0) throw new Error('Questo obiettivo non ha un premio economico configurato.');
  await _applicaMovimentoObiettivo({
    squadra,
    obiettivo,
    importo,
    descrizione: `Premio obiettivo ${tipo.toUpperCase()}: ${obiettivo.testo || obiettivo.nome || 'obiettivo'}`,
    data: _oggiISO(),
  });
  const { error } = await supabase.from('progresso_obiettivi').update({ incassato: true, incassato_il: _oggiISO() })
    .eq('squadra', squadra).eq('obiettivo_id', obiettivoId).eq('stagione', stagione);
  if (error) throw error;
  return { incassato: true, importo };
}

// Applica il malus di un obiettivo fallito. Per gli obiettivi allenatore non
// c'è un vincolo temporale (nessuna penalità prevista dal regolamento su quel
// tipo). Per DS/DG (art. 9.2: "i DG e DS daranno soldi solo a fine campionato")
// il malus, come il premio, è applicabile solo manualmente dal 31/05 in poi —
// non viene mai applicato automaticamente al solo segnare l'obiettivo fallito.
export async function applicaMalusObiettivo(squadra, obiettivoId, stagione = getStagioneQuota()) {
  const obiettivo = await _getObiettivoCartaById(obiettivoId);
  const tipo = String(obiettivo.tipo || '').toLowerCase();
  const finale = _isObiettivoFinale(tipo);
  const { data: prog, error: progErr } = await supabase.from('progresso_obiettivi')
    .select('*').eq('squadra', squadra).eq('obiettivo_id', obiettivoId).eq('stagione', stagione).single();
  if (progErr) throw progErr;
  if (!prog?.fallito) throw new Error('Obiettivo non segnato come fallito.');
  if (prog.malus_applicato) return { giaApplicato: true };
  if (finale) {
    const fine = _fineCampionatoObiettivi(stagione);
    if (_oggiISO() < fine) throw new Error(`Il malus degli obiettivi DS/DG è applicabile solo dal ${fine}.`);
  }
  const importo = Number(obiettivo.penalita || 0);
  if (importo <= 0) return { nessunMalus: true };
  await _applicaMovimentoObiettivo({
    squadra,
    obiettivo,
    importo: -importo,
    descrizione: `Malus obiettivo ${String(obiettivo.tipo || '').toUpperCase()}: ${obiettivo.testo || obiettivo.nome || 'obiettivo'}`,
    data: _oggiISO(),
  });
  const { error } = await supabase.from('progresso_obiettivi').update({ malus_applicato: true, malus_applicato_il: _oggiISO() })
    .eq('squadra', squadra).eq('obiettivo_id', obiettivoId).eq('stagione', stagione);
  if (error) throw error;
  return { applicato: true, importo };
}

export async function applicaMalusObiettiviFinali(squadra, stagione = getStagioneQuota()) {
  const fine = _fineCampionatoObiettivi(stagione);
  if (_oggiISO() < fine) throw new Error(`Il malus degli obiettivi DS/DG è applicabile solo dal ${fine}.`);
  const { data, error } = await supabase.from('progresso_obiettivi')
    .select('*, obiettivi_carte(*)')
    .eq('squadra', squadra).eq('stagione', stagione).eq('fallito', true).eq('malus_applicato', false);
  if (error) throw error;
  let tot = 0;
  for (const p of data || []) {
    const tipo = String(p.obiettivi_carte?.tipo || '').toLowerCase();
    if (!_isObiettivoFinale(tipo)) continue;
    const res = await applicaMalusObiettivo(squadra, p.obiettivo_id, stagione);
    tot += Number(res.importo || 0);
  }
  return { totale: parseFloat(tot.toFixed(2)) };
}

export async function incassaObiettiviFinali(squadra, stagione = getStagioneQuota()) {
  const fine = _fineCampionatoObiettivi(stagione);
  if (_oggiISO() < fine) throw new Error(`Gli obiettivi DS/DG sono incassabili dal ${fine}.`);
  const { data, error } = await supabase.from('progresso_obiettivi')
    .select('*, obiettivi_carte(*)')
    .eq('squadra', squadra).eq('stagione', stagione).eq('completato', true).eq('incassato', false);
  if (error) throw error;
  let tot = 0;
  for (const p of data || []) {
    const tipo = String(p.obiettivi_carte?.tipo || '').toLowerCase();
    if (!_isObiettivoFinale(tipo)) continue;
    const res = await incassaObiettivo(squadra, p.obiettivo_id, stagione);
    tot += Number(res.importo || 0);
  }
  return { totale: parseFloat(tot.toFixed(2)) };
}

export async function getModuloTracker(squadra, stagione = getStagioneQuota(), { throwOnError = false } = {}) {
  const { data, error } = await supabase.from('moduli_allenatore_tracker')
    .select('*').eq('squadra', squadra).eq('stagione', stagione).order('giornata');
  if (error && throwOnError) throw error;
  if (error) return [];
  return data || [];
}

export async function upsertModuloTracker(squadra, giornata, modulo, stagione = getStagioneQuota()) {
  const { error } = await supabase.from('moduli_allenatore_tracker').upsert({
    squadra,
    stagione,
    giornata: Number(giornata),
    modulo: String(modulo || '').trim(),
    updated_at: new Date().toISOString(),
  }, { onConflict: 'squadra,stagione,giornata' });
  if (error) throw error;
}

export async function deleteModuloTracker(squadra, giornata, stagione = getStagioneQuota()) {
  const { error } = await supabase.from('moduli_allenatore_tracker')
    .delete().eq('squadra', squadra).eq('stagione', stagione).eq('giornata', Number(giornata));
  if (error) throw error;
}

export function conteggioModuliAllenatore(rows = [], allenatore = null) {
  const m1 = allenatore?.modulo1;
  const m2 = allenatore?.modulo2;
  const validi = rows.filter(r => r.modulo && (r.modulo === m1 || r.modulo === m2));
  return { validi: validi.length, totale: rows.filter(r => r.modulo).length, richiesti: 27, ok: validi.length >= 27 };
}

export async function scegliAllenatore(squadra, nomeAllenatore, bilancioAttuale) {
  // 1. Assegna la carta alla squadra
  await supabase.from('allenatori_carte').update({ squadra }).eq('nome', nomeAllenatore);
  // 2. Scala 5M dal bilancio (costo carta)
  const nuovoBilancio = parseFloat((bilancioAttuale - 5).toFixed(2));
  await supabase.from('squadre').update({ bilancio: nuovoBilancio }).eq('name', squadra);
  // 3. Movimento (escluso dal FPF: la scelta della carta allenatore non deve
  //    gravare sul netto speso del semestre, resta solo un costo a bilancio)
  await supabase.from('movimenti').insert({
    squadra, descrizione: `[~FPF] Scelta carta allenatore: ${nomeAllenatore}`,
    uscita: 5, data: new Date().toISOString().slice(0, 10),
  });
  await sendTelegramNotification('scelta_allenatore', { squadra, nomeAllenatore });
  return nuovoBilancio;
}

// Calcola FPF (netto speso semestre corrente) per tutte le squadre in un colpo solo
export async function getFpfTutteSquadre({ throwOnError = false } = {}) {
  const sem = getSemestreCorrente();
  const inizio = sem.inizioStr;
  const fine   = sem.fineStr;

  const { data: movs, error } = await supabase.from('movimenti')
    .select('squadra, descrizione, entrata, uscita, data')
    .gte('data', inizio)
    .lte('data', fine);

  if (error && throwOnError) throw error;
  if (!movs) return {};
  const map = {};
  for (const m of movs) {
    if (isFPFEscluso(m.descrizione)) continue;
    if (!map[m.squadra]) map[m.squadra] = 0;
    if (m.uscita)  map[m.squadra] += Number(m.uscita);
    if (m.entrata) map[m.squadra] -= Number(m.entrata);
  }
  for (const k of Object.keys(map)) map[k] = parseFloat(map[k].toFixed(2));
  return map;
}


// Variante mirata per Realtime: quando cambia un solo movimento, evita di
// riscaricare i movimenti semestrali di tutte le squadre.
export async function getFpfSquadra(squadra) {
  if (!squadra) return 0;
  const sem = getSemestreCorrente();
  const { data: movs, error } = await supabase.from('movimenti')
    .select('descrizione, entrata, uscita, data')
    .eq('squadra', squadra)
    .gte('data', sem.inizioStr)
    .lte('data', sem.fineStr);
  if (error) throw error;
  let totale = 0;
  for (const m of movs || []) {
    if (isFPFEscluso(m.descrizione)) continue;
    if (m.uscita) totale += Number(m.uscita);
    if (m.entrata) totale -= Number(m.entrata);
  }
  return parseFloat(totale.toFixed(2));
}

// Salary cap allenatore: aggiunge 5M fissi al SC se la squadra ha una carta allenatore
export async function getSCAllenatore(squadra, { throwOnError = false } = {}) {
  const { data, error } = await supabase.from('allenatori_carte')
    .select('stipendio_sc').eq('squadra', squadra).limit(1);
  if (error && throwOnError) throw error;
  return Number(data?.[0]?.stipendio_sc || 0);
}

// ─── INVESTIMENTI (art. 10) ───────────────────────────────────────────────────

const MAX_INVESTIMENTI_STAGIONE = 30;
const MAX_INVESTIMENTI_INVERNALI = 10;

function _stagioneStartFromLabel(stagione = getStagioneQuota(new Date())) {
  const m = String(stagione || '').match(/^(\d{4})/);
  return m ? Number(m[1]) : stagioneStartYear(new Date());
}
function _inRangeDateTime(date, start, end) {
  return date >= start && date <= end;
}
export function isFinestraInvestimentiEstiva(date = new Date()) {
  const start = stagioneStartYear(date);
  return _inRangeDateTime(date, new Date(start, 7, 1, 9, 0, 0, 0), new Date(start, 8, 21, 23, 59, 59, 999));
}
export function isFinestraInvestimentiInvernale(date = new Date()) {
  const y = date.getFullYear();
  return _inRangeDateTime(date, new Date(y, 11, 24, 0, 0, 0, 0), new Date(y, 11, 31, 23, 59, 59, 999));
}
async function _getInvestimentiStagione(squadra, stagione) {
  const { data } = await supabase.from('investimenti').select('*').eq('squadra', squadra).eq('stagione', stagione);
  return data || [];
}
export async function _hasInvestimentoAttivo(squadra, nome, { stagione = getStagioneQuota(new Date()), date = new Date(), includePrecedenti = false } = {}) {
  let q = supabase.from('investimenti').select('*').eq('squadra', squadra).eq('nome', nome).eq('attivo', true);
  if (!includePrecedenti) q = q.eq('stagione', stagione);
  const { data } = await q;
  if (!data?.length) return false;
  if (nome === 'Clausola Segreta' || nome === 'Deroga U-21') {
    const start = stagioneStartYear(date);
    const fine = new Date(start + 1, 5, 1, 0, 0, 0, 0); // 01/06 successivo
    return date < fine;
  }
  return true;
}
async function _getVivaioLimit(squadra, date = new Date()) {
  const stagione = getStagioneQuota(date);
  const currentStart = _stagioneStartFromLabel(stagione);
  const { data } = await supabase.from('investimenti')
    .select('stagione')
    .eq('squadra', squadra)
    .eq('nome', 'Settore Giovanile Avanzato')
    .eq('attivo', true);
  const active = (data || []).some(inv => {
    const invStart = _stagioneStartFromLabel(inv.stagione);
    return currentStart >= invStart + 1 && currentStart <= invStart + 2;
  });
  return active ? 4 : 2;
}
async function _getU21RichiestiConDeroga(squadra, totale, date = new Date()) {
  const deroga = await _hasInvestimentoAttivo(squadra, 'Deroga U-21', { stagione: getStagioneQuota(date), date });
  if (deroga && totale >= 28) return 1;
  return totale >= 30 ? 3 : totale === 29 ? 2 : totale === 28 ? 1 : 0;
}
async function _getSalaryCapInvestimenti(squadra, stagione = getStagioneQuota(new Date())) {
  const hasSuperClub = await _hasInvestimentoAttivo(squadra, 'SuperClub', { stagione });
  return hasSuperClub ? 3 : 0;
}

// Tutte le squadre con SuperClub attivo in una sola query, per le pagine di
// overview multi-squadra (evita N query, una per squadra).
export async function getSquadreConSuperClub(stagione = getStagioneQuota(new Date()), { throwOnError = false } = {}) {
  const { data, error } = await supabase.from('investimenti')
    .select('squadra').eq('nome', 'SuperClub').eq('attivo', true).eq('stagione', stagione);
  if (error && throwOnError) throw error;
  return new Set((data || []).map(r => r.squadra));
}

// Tutte le squadre con Deroga U-21 attiva e ancora in finestra (fino al 01/06),
// in una sola query, per le pagine di overview multi-squadra.
export async function getSquadreConDerogaU21(stagione = getStagioneQuota(new Date()), { throwOnError = false } = {}) {
  const { data, error } = await supabase.from('investimenti')
    .select('squadra').eq('nome', 'Deroga U-21').eq('attivo', true).eq('stagione', stagione);
  if (error && throwOnError) throw error;
  const date = new Date();
  const start = stagioneStartYear(date);
  const fine = new Date(start + 1, 5, 1, 0, 0, 0, 0);
  if (date >= fine) return new Set();
  return new Set((data || []).map(r => r.squadra));
}
async function _calcolaClausolaPerSquadra(squadra, quot, date = new Date()) {
  const segreta = await _hasInvestimentoAttivo(squadra, 'Clausola Segreta', { stagione: getStagioneQuota(date), date });
  const moltiplicatore = segreta ? 2.0 : 1.75;
  return parseFloat((Number(quot || 0) * moltiplicatore).toFixed(2));
}

// Tutte le squadre con Clausola Segreta attiva e ancora in finestra (fino al
// 01/06), in una sola query — da usare al posto di _calcolaClausolaPerSquadra
// dentro un ciclo su molti giocatori (import listone, aggiornamento quote di
// massa): interrogare il DB una volta per squadra invece che una volta per
// OGNI giocatore evita un N+1 che pesa inutilmente sul Disk IO quando il
// ciclo tocca centinaia di righe.
export async function getSquadreConClausolaSegreta(stagione = getStagioneQuota(new Date()), date = new Date()) {
  const { data } = await supabase.from('investimenti')
    .select('squadra').eq('nome', 'Clausola Segreta').eq('attivo', true).eq('stagione', stagione);
  const start = stagioneStartYear(date);
  const fine = new Date(start + 1, 5, 1, 0, 0, 0, 0);
  if (date >= fine) return new Set();
  return new Set((data || []).map(r => r.squadra));
}
function _calcolaClausolaConSet(squadra, quot, squadreConClausolaSegreta) {
  const moltiplicatore = squadreConClausolaSegreta.has(squadra) ? 2.0 : 1.75;
  return parseFloat((Number(quot || 0) * moltiplicatore).toFixed(2));
}
export async function getEffettiInvestimenti(squadra, stagione = getStagioneQuota(new Date()), { throwOnError = false } = {}) {
  const date = new Date();
  const nomi = ['Settore Giovanile Avanzato', 'SuperClub', 'Deroga U-21', 'Clausola Segreta'];
  const { data, error } = await supabase.from('investimenti')
    .select('nome, stagione, attivo')
    .eq('squadra', squadra)
    .eq('attivo', true)
    .in('nome', nomi);
  if (error && throwOnError) throw error;
  if (error) return { vivaioLimit: 2, scBonusInvestimenti: 0, derogaU21: false, clausolaSegreta: false, clausolaMoltiplicatore: 1.75 };

  const rows = data || [];
  const currentStart = _stagioneStartFromLabel(stagione);
  const fineStagione = new Date(stagioneStartYear(date) + 1, 5, 1, 0, 0, 0, 0);
  const inFinestra = date < fineStagione;

  const vivaioAvanzato = rows.some(inv => {
    if (inv.nome !== 'Settore Giovanile Avanzato') return false;
    const invStart = _stagioneStartFromLabel(inv.stagione);
    return currentStart >= invStart + 1 && currentStart <= invStart + 2;
  });
  const corrente = nome => rows.some(inv => inv.nome === nome && inv.stagione === stagione);
  const scBonusInvestimenti = corrente('SuperClub') ? 3 : 0;
  const derogaU21 = inFinestra && corrente('Deroga U-21');
  const clausolaSegreta = inFinestra && corrente('Clausola Segreta');

  return {
    vivaioLimit: vivaioAvanzato ? 4 : 2,
    scBonusInvestimenti,
    derogaU21,
    clausolaSegreta,
    clausolaMoltiplicatore: clausolaSegreta ? 2.0 : 1.75,
  };
}

export async function getInvestimenti(squadra, stagione = getStagioneQuota(new Date()), { throwOnError = false } = {}) {
  const { data, error } = await supabase.from('investimenti')
    .select('*').eq('squadra', squadra).eq('stagione', stagione)
    .order('data_acquisto', { ascending: false });
  if (error && throwOnError) throw error;
  if (error) return [];
  return data;
}

export async function insertInvestimento(inv) {
  const { data, error } = await supabase.from('investimenti').insert(inv).select().single();
  if (error) throw error;
  return data;
}

export async function updateInvestimento(id, fields) {
  const { error } = await supabase.from('investimenti').update(fields).eq('id', id);
  if (error) throw error;
}

export async function deleteInvestimento(id) {
  const { error } = await supabase.from('investimenti').delete().eq('id', id);
  if (error) throw error;
}

// Acquista un investimento: valida finestre/budget, scala il costo dal bilancio, inserisce movimento e record
export async function acquistaInvestimento({ squadra, nome, categoria, costo, stagione = getStagioneQuota(new Date()), dati = {}, note = '', forceAdmin = false }) {
  const now = new Date();
  const oggi = isoDateLocal(now);
  const costoNum = Number(costo || 0);
  const isInvernale = categoria === 'invernale';

  if (!forceAdmin) {
    if (isInvernale && !isFinestraInvestimentiInvernale(now)) {
      throw new Error('Investimenti invernali consentiti solo dal 24/12 al 31/12.');
    }
    if (!isInvernale && !isFinestraInvestimentiEstiva(now)) {
      throw new Error('Investimenti estivi consentiti solo dal 01/08 alle 09:00 al 21/09 alle 23:59.');
    }
  }

  const invStagione = await _getInvestimentiStagione(squadra, stagione);
  const totaleStagione = invStagione.reduce((s, i) => s + Number(i.costo || 0), 0);
  const totaleInvernale = invStagione.filter(i => i.categoria === 'invernale').reduce((s, i) => s + Number(i.costo || 0), 0);
  if (!forceAdmin && totaleStagione + costoNum > MAX_INVESTIMENTI_STAGIONE) {
    throw new Error(`Budget investimenti superato: ${totaleStagione.toFixed(1)}M/${MAX_INVESTIMENTI_STAGIONE}M già usati.`);
  }
  if (!forceAdmin && isInvernale && totaleInvernale + costoNum > MAX_INVESTIMENTI_INVERNALI) {
    throw new Error(`Budget investimenti invernali superato: ${totaleInvernale.toFixed(1)}M/${MAX_INVESTIMENTI_INVERNALI}M già usati.`);
  }

  // Investimenti non ripetibili nella stessa stagione.
  if (invStagione.some(i => i.nome === nome && i.attivo !== false)) {
    throw new Error(`Investimento già attivo in questa stagione: ${nome}.`);
  }

  // Ristrutturazione Stadio: devono passare 3 anni prima di ripeterla.
  if (nome === 'Ristrutturazione Stadio') {
    const currentStart = _stagioneStartFromLabel(stagione);
    const { data: precedenti } = await supabase.from('investimenti')
      .select('stagione')
      .eq('squadra', squadra)
      .eq('nome', 'Ristrutturazione Stadio');
    const troppoRecente = (precedenti || []).some(i => currentStart - _stagioneStartFromLabel(i.stagione) < 3);
    if (!forceAdmin && troppoRecente) throw new Error('Ristrutturazione Stadio ripetibile solo dopo 3 anni.');
  }

  // Ricapitalizzazione: limite specifico 05/09.
  if (!forceAdmin && nome === 'Ricapitalizzazione') {
    const start = stagioneStartYear(now);
    if (now > new Date(start, 8, 5, 23, 59, 59, 999)) throw new Error('Ricapitalizzazione attivabile solo entro il 05/09.');
  }

  const { data: sq } = await supabase.from('squadre').select('bilancio').eq('name', squadra).single();
  if (Number(sq?.bilancio || 0) < costoNum) throw new Error('Bilancio insufficiente per acquistare questo investimento.');
  const nuovoBilancio = parseFloat((Number(sq?.bilancio || 0) - costoNum).toFixed(2));
  await supabase.from('squadre').update({ bilancio: nuovoBilancio }).eq('name', squadra);

  await supabase.from('movimenti').insert({
    squadra, descrizione: `Investimento: ${nome}`,
    uscita: costoNum, data: oggi,
  });

  const datiFinali = { ...(dati || {}) };
  if (nome === 'Settore Giovanile Avanzato') datiFinali.effetto = 'vivaio_limit_4_prossime_2_stagioni';
  if (nome === 'SuperClub') datiFinali.effetto = '+3M salary cap stagione';
  if (nome === 'Deroga U-21') datiFinali.effetto = 'rosa_30_con_1_u21_fino_01_06';
  if (nome === 'Clausola Segreta') datiFinali.effetto = 'clausola_2x_fino_31_05';

  const inv = await insertInvestimento({ squadra, nome, categoria, costo: costoNum, stagione, dati: datiFinali, note, data_acquisto: oggi, attivo: true });

  // Effetti immediati o agganciati a regole già presenti.
  if (nome === 'Clausola Segreta') {
    const { data: rosa } = await supabase.from('rosa').select('id, quot').eq('squadra', squadra).eq('in_vivaio', false);
    for (const p of rosa || []) {
      await supabase.from('rosa').update({ clausola: parseFloat((Number(p.quot || 0) * 2).toFixed(2)) }).eq('id', p.id);
    }
  }

  // Ricapitalizzazione: effetto immediato tracciato nei movimenti FPF come entrata specifica.
  if (nome === 'Ricapitalizzazione') {
    await supabase.from('movimenti').insert({ squadra, descrizione: 'Ricapitalizzazione investimento — riduzione FPF', entrata: 3, data: oggi });
  }

  await sendTelegramNotification('investimento_acquistato', { squadra, nome, costo: costoNum.toFixed(1) });

  return { inv, nuovoBilancio };
}

// Registra un guadagno da investimento attivo
export async function registraGuadagnoInvestimento(id, importo, squadra) {
  const oggi = new Date().toISOString().slice(0, 10);
  // Aggiorna valore accumulato nell'investimento
  const { data: inv } = await supabase.from('investimenti').select('valore_accumulato').eq('id', id).single();
  const nuovoValore = parseFloat(((inv?.valore_accumulato || 0) + importo).toFixed(2));
  await supabase.from('investimenti').update({ valore_accumulato: nuovoValore }).eq('id', id);
  // Aggiorna bilancio squadra
  const { data: sq } = await supabase.from('squadre').select('bilancio').eq('name', squadra).single();
  const nuovoBilancio = parseFloat(((sq?.bilancio || 0) + importo).toFixed(2));
  await supabase.from('squadre').update({ bilancio: nuovoBilancio }).eq('name', squadra);
  // Movimento
  await supabase.from('movimenti').insert({
    squadra, descrizione: `Guadagno investimento`,
    entrata: importo, data: oggi,
  });
  return nuovoBilancio;
}


export async function aggiornaTrackerInvestimento(id, voce) {
  const { data: inv, error } = await supabase.from('investimenti').select('dati').eq('id', id).single();
  if (error) throw error;
  const dati = inv?.dati || {};
  const tracker = Array.isArray(dati.tracker) ? dati.tracker : [];
  tracker.push({ ...voce, data: new Date().toISOString() });
  const { error: updErr } = await supabase.from('investimenti').update({ dati: { ...dati, tracker } }).eq('id', id);
  if (updErr) throw updErr;
  return tracker;
}

// ─── Tracker per meccanica (vedi CATALOGO_INVESTIMENTI in App.jsx) ────────────
// Contatore d'uso semplice (es. Vice Allenatore Premium 3/stagione, Corso
// Analisi Video 1/stagione): nessun movimento di denaro, solo un contatore
// che blocca oltre il massimo consentito.
export async function usaContatoreInvestimento(id, max, nota = '') {
  const { data: inv, error } = await supabase.from('investimenti').select('dati').eq('id', id).single();
  if (error) throw error;
  const dati = inv?.dati || {};
  const utilizzi = Number(dati.utilizzi || 0);
  if (utilizzi >= max) throw new Error(`Utilizzi esauriti (${max}/${max}).`);
  const tracker = Array.isArray(dati.tracker) ? dati.tracker : [];
  tracker.push({ tipo: 'utilizzo', nota: nota || `Utilizzo ${utilizzi + 1}/${max}`, data: new Date().toISOString() });
  const { error: updErr } = await supabase.from('investimenti')
    .update({ dati: { ...dati, utilizzi: utilizzi + 1, tracker } }).eq('id', id);
  if (updErr) throw updErr;
  return utilizzi + 1;
}

// Contatore economico "+1 evento" (es. Accordi TV, Clean Sheet, MVP, Avvocato,
// Abbonamenti Premium): ogni click incrementa un contatore namespaced su
// `chiave` (default 'default', usato per le varianti di Abbonamenti Premium)
// e — se scatta il pagamento (ogniNEventi, es. 5 per l'Avvocato) — accredita
// l'importo fisso invece di farlo digitare a mano.
export async function registraEventoInvestimento(id, squadra, valorePerEvento, etichetta, { ogniNEventi = 1, chiave = 'default' } = {}) {
  const { data: inv, error } = await supabase.from('investimenti').select('dati, valore_accumulato').eq('id', id).single();
  if (error) throw error;
  const dati = inv?.dati || {};
  const contatori = dati.contatori || {};
  const eventi = Number(contatori[chiave] || 0) + 1;
  const scatta = eventi % ogniNEventi === 0;
  const importo = scatta ? valorePerEvento : 0;
  const tracker = Array.isArray(dati.tracker) ? dati.tracker : [];
  tracker.push({ tipo: 'evento', nota: `${etichetta} (#${eventi})${importo > 0 ? ` → +${importo}M` : ''}`, data: new Date().toISOString() });
  const update = { dati: { ...dati, contatori: { ...contatori, [chiave]: eventi }, tracker } };
  if (importo > 0) {
    update.valore_accumulato = parseFloat((Number(inv.valore_accumulato || 0) + importo).toFixed(2));
    const { data: sq } = await supabase.from('squadre').select('bilancio').eq('name', squadra).single();
    await supabase.from('squadre').update({ bilancio: parseFloat((Number(sq?.bilancio || 0) + importo).toFixed(2)) }).eq('name', squadra);
    await supabase.from('movimenti').insert({ squadra, descrizione: `Investimento: ${etichetta}`, entrata: importo, data: new Date().toISOString().slice(0, 10) });
  }
  const { error: updErr } = await supabase.from('investimenti').update(update).eq('id', id);
  if (updErr) throw updErr;
  return { eventi, importo };
}

// Annulla l'ultimo evento registrato per una data chiave (correzione errori):
// storna il movimento se quell'evento aveva scatenato un pagamento.
export async function annullaEventoInvestimento(id, squadra, valorePerEvento, etichetta, { ogniNEventi = 1, chiave = 'default' } = {}) {
  const { data: inv, error } = await supabase.from('investimenti').select('dati, valore_accumulato').eq('id', id).single();
  if (error) throw error;
  const dati = inv?.dati || {};
  const contatori = dati.contatori || {};
  const eventi = Number(contatori[chiave] || 0);
  if (eventi <= 0) throw new Error('Nessun evento da annullare.');
  const eraPagante = eventi % ogniNEventi === 0;
  const importo = eraPagante ? valorePerEvento : 0;
  const tracker = Array.isArray(dati.tracker) ? dati.tracker.slice(0, -1) : [];
  const update = { dati: { ...dati, contatori: { ...contatori, [chiave]: eventi - 1 }, tracker } };
  if (importo > 0) {
    update.valore_accumulato = parseFloat((Number(inv.valore_accumulato || 0) - importo).toFixed(2));
    const { data: sq } = await supabase.from('squadre').select('bilancio').eq('name', squadra).single();
    await supabase.from('squadre').update({ bilancio: parseFloat((Number(sq?.bilancio || 0) - importo).toFixed(2)) }).eq('name', squadra);
    await supabase.from('movimenti').insert({ squadra, descrizione: `Storno: ${etichetta} (annullato)`, uscita: importo, data: new Date().toISOString().slice(0, 10) });
  }
  const { error: updErr } = await supabase.from('investimenti').update(update).eq('id', id);
  if (updErr) throw updErr;
  return { eventi: eventi - 1 };
}

// Evento economico legato a UNA SPECIFICA giornata (Accordi TV, Clean Sheet,
// The MVP, Abbonamenti Premium): a differenza di registraEventoInvestimento
// (contatore libero, incrementato ad ogni click — usato per Avvocato che è
// cumulativo sull'intera stagione) qui l'idempotenza è per numero di
// giornata: se la giornata è già stata elaborata per questo investimento,
// non paga una seconda volta anche se richiamata di nuovo (es. il Calcolatore
// Giornata viene risalvato per correggere un errore).
export async function registraEventoGiornataInvestimento(id, squadra, giornata, valorePerEvento, etichetta, { chiave = 'default' } = {}) {
  const { data: inv, error } = await supabase.from('investimenti').select('dati, valore_accumulato').eq('id', id).single();
  if (error) throw error;
  const dati = inv?.dati || {};
  const giornateProcessate = Array.isArray(dati.giornateProcessate) ? dati.giornateProcessate : [];
  const giornataNum = Number(giornata);
  if (giornateProcessate.includes(giornataNum)) {
    return { skip: true, motivo: `Giornata ${giornataNum} già elaborata per questo investimento` };
  }
  const contatori = dati.contatori || {};
  const eventi = Number(contatori[chiave] || 0) + 1;
  const tracker = Array.isArray(dati.tracker) ? dati.tracker : [];
  tracker.push({ tipo: 'evento_giornata', giornata: giornataNum, nota: `${etichetta} (G${giornataNum}) → +${valorePerEvento}M`, data: new Date().toISOString() });
  await supabase.from('investimenti').update({
    dati: { ...dati, contatori: { ...contatori, [chiave]: eventi }, giornateProcessate: [...giornateProcessate, giornataNum], tracker },
    valore_accumulato: parseFloat((Number(inv.valore_accumulato || 0) + valorePerEvento).toFixed(2)),
  }).eq('id', id);
  const { data: sq } = await supabase.from('squadre').select('bilancio').eq('name', squadra).single();
  await supabase.from('squadre').update({ bilancio: parseFloat((Number(sq?.bilancio || 0) + valorePerEvento).toFixed(2)) }).eq('name', squadra);
  await supabase.from('movimenti').insert({ squadra, descrizione: `Investimento: ${etichetta} (G${giornataNum})`, entrata: valorePerEvento, data: new Date().toISOString().slice(0, 10) });
  return { eventi, importo: valorePerEvento, giornata: giornataNum, cambiato: true };
}

// Come registraEventoGiornataInvestimento, ma per un investimento (Avvocato)
// il cui contatore avanza di N unità in una sola giornata (il numero di
// ammonizioni inserite nel Calcolatore Giornata), non di 1 per click, e paga
// ogni volta che il totale cumulativo attraversa una soglia multipla di
// ogniNEventi — anche più di una volta nella stessa giornata se n è grande
// abbastanza da superare più soglie insieme (es. da 4 a 11 ammonizioni paga
// due volte, per le soglie 5 e 10). Idempotente per giornata come l'altra.
export async function registraContatoreGiornataInvestimento(id, squadra, giornata, n, valorePerEvento, ogniNEventi, etichetta, { chiave = 'default' } = {}) {
  if (!n || n <= 0) return { skip: true, motivo: 'Nessun evento da registrare' };
  const { data: inv, error } = await supabase.from('investimenti').select('dati, valore_accumulato').eq('id', id).single();
  if (error) throw error;
  const dati = inv?.dati || {};
  const giornateProcessate = Array.isArray(dati.giornateProcessate) ? dati.giornateProcessate : [];
  const giornataNum = Number(giornata);
  if (giornateProcessate.includes(giornataNum)) {
    return { skip: true, motivo: `Giornata ${giornataNum} già elaborata per questo investimento` };
  }
  const contatori = dati.contatori || {};
  const vecchio = Number(contatori[chiave] || 0);
  const nuovo = vecchio + Number(n);
  const soglieScattate = Math.floor(nuovo / ogniNEventi) - Math.floor(vecchio / ogniNEventi);
  const importo = parseFloat((soglieScattate * valorePerEvento).toFixed(2));
  const tracker = Array.isArray(dati.tracker) ? dati.tracker : [];
  tracker.push({ tipo: 'contatore_giornata', giornata: giornataNum, nota: `${etichetta}: +${n} (tot. ${nuovo})${importo > 0 ? ` → +${importo}M` : ''}`, data: new Date().toISOString() });
  const update = { dati: { ...dati, contatori: { ...contatori, [chiave]: nuovo }, giornateProcessate: [...giornateProcessate, giornataNum], tracker } };
  if (importo > 0) {
    update.valore_accumulato = parseFloat((Number(inv.valore_accumulato || 0) + importo).toFixed(2));
    const { data: sq } = await supabase.from('squadre').select('bilancio').eq('name', squadra).single();
    await supabase.from('squadre').update({ bilancio: parseFloat((Number(sq?.bilancio || 0) + importo).toFixed(2)) }).eq('name', squadra);
    await supabase.from('movimenti').insert({ squadra, descrizione: `Investimento: ${etichetta} (G${giornataNum})`, entrata: importo, data: new Date().toISOString().slice(0, 10) });
  }
  const { error: updErr } = await supabase.from('investimenti').update(update).eq('id', id);
  if (updErr) throw updErr;
  return { nuovo, importo, giornata: giornataNum, cambiato: true };
}

// Traguardo per giocatore selezionato (es. Scommessa Rendimento, Rientro in
// Grande, Scouting Estero): toggle raggiunto/non raggiunto, con eventuale
// importo fisso accreditato/stornato di conseguenza.
export async function toggleTraguardoInvestimento(id, squadra, chiave, etichetta, raggiunto, valore = 0) {
  const { data: inv, error } = await supabase.from('investimenti').select('dati, valore_accumulato').eq('id', id).single();
  if (error) throw error;
  const dati = inv?.dati || {};
  const traguardi = dati.traguardi || {};
  if (!!traguardi[chiave] === raggiunto) return; // già in quello stato, nessuna azione
  const tracker = Array.isArray(dati.tracker) ? dati.tracker : [];
  tracker.push({ tipo: 'traguardo', nota: `${etichetta}: ${raggiunto ? 'raggiunto ✓' : 'annullato'}${valore > 0 ? ` (${raggiunto ? '+' : '-'}${valore}M)` : ''}`, data: new Date().toISOString() });
  const update = { dati: { ...dati, traguardi: { ...traguardi, [chiave]: raggiunto }, tracker } };
  if (valore > 0) {
    const delta = raggiunto ? valore : -valore;
    update.valore_accumulato = parseFloat((Number(inv.valore_accumulato || 0) + delta).toFixed(2));
    const { data: sq } = await supabase.from('squadre').select('bilancio').eq('name', squadra).single();
    await supabase.from('squadre').update({ bilancio: parseFloat((Number(sq?.bilancio || 0) + delta).toFixed(2)) }).eq('name', squadra);
    await supabase.from('movimenti').insert(
      delta >= 0
        ? { squadra, descrizione: `Investimento: ${etichetta}`, entrata: Math.abs(delta), data: new Date().toISOString().slice(0, 10) }
        : { squadra, descrizione: `Storno: ${etichetta}`, uscita: Math.abs(delta), data: new Date().toISOString().slice(0, 10) }
    );
  }
  const { error: updErr } = await supabase.from('investimenti').update(update).eq('id', id);
  if (updErr) throw updErr;
}

// Base manuale per "Scommessa Rendimento": la base calcolata automaticamente da
// storico_quotazioni può essere inaffidabile (dati residui di stagioni passate,
// nomi ambigui, ecc.). Questa funzione permette all'admin di forzare a mano la
// quotazione di partenza per un giocatore puntato, sovrascrivendo il calcolo
// automatico. Passare valore=null per tornare al calcolo automatico.
export async function setBaseManualeInvestimento(id, chiave, nome, valore) {
  const { data: inv, error } = await supabase.from('investimenti').select('dati').eq('id', id).single();
  if (error) throw error;
  const dati = inv?.dati || {};
  const baseManuale = { ...(dati.baseManuale || {}) };
  if (valore == null) delete baseManuale[chiave];
  else baseManuale[chiave] = Number(valore);
  const tracker = Array.isArray(dati.tracker) ? dati.tracker : [];
  tracker.push({ tipo: 'base_manuale', nota: valore == null ? `Base manuale rimossa per ${nome}` : `Base manuale impostata per ${nome}: ${valore}`, data: new Date().toISOString() });
  const { error: updErr } = await supabase.from('investimenti').update({ dati: { ...dati, baseManuale, tracker } }).eq('id', id);
  if (updErr) throw updErr;
}

// "Avvocato": il contatore ammonizioni (dati.contatori.default) si accumula da
// solo, giornata per giornata, senza mai pagare in automatico (vedi
// registraContatoreGiornataInvestimento chiamata con valorePerEvento 0). Ogni
// gruppo di 5 ammonizioni completato va riscattato manualmente una volta sola:
// il numero di gruppi già pagati si deduce da valore_accumulato/valorePerGruppo
// (ogni riscatto paga esattamente valorePerGruppo), così non serve un contatore
// separato per "gruppi riscattati".
export async function riscattaGruppoAvvocato(id, squadra, valorePerGruppo, ogniNEventi) {
  const { data: inv, error } = await supabase.from('investimenti').select('dati, valore_accumulato').eq('id', id).single();
  if (error) throw error;
  const dati = inv?.dati || {};
  const totale = Number(dati.contatori?.default || 0);
  const gruppiCompletati = Math.floor(totale / ogniNEventi);
  const gruppiPagati = Math.round(Number(inv.valore_accumulato || 0) / valorePerGruppo);
  if (gruppiCompletati <= gruppiPagati) return { skip: true, motivo: 'Nessun gruppo da riscattare' };
  const importo = valorePerGruppo;
  const tracker = Array.isArray(dati.tracker) ? dati.tracker : [];
  tracker.push({ tipo: 'riscatto_avvocato', nota: `Riscattato gruppo ${gruppiPagati + 1} (${ogniNEventi} ammonizioni) → +${importo}M`, data: new Date().toISOString() });
  const nuovoAccumulato = parseFloat((Number(inv.valore_accumulato || 0) + importo).toFixed(2));
  const { data: sq } = await supabase.from('squadre').select('bilancio').eq('name', squadra).single();
  await supabase.from('squadre').update({ bilancio: parseFloat((Number(sq?.bilancio || 0) + importo).toFixed(2)) }).eq('name', squadra);
  await supabase.from('movimenti').insert({ squadra, descrizione: `Investimento: Avvocato (gruppo ${gruppiPagati + 1})`, entrata: importo, data: new Date().toISOString().slice(0, 10) });
  const { error: updErr } = await supabase.from('investimenti').update({ dati: { ...dati, tracker }, valore_accumulato: nuovoAccumulato }).eq('id', id);
  if (updErr) throw updErr;
  return { importo, gruppo: gruppiPagati + 1, cambiato: true };
}

// "Rientro in Grande": 5 box indipendenti (una per giornata dal rientro), in ognuna
// si registra il voto preso; voto >= 6 paga valorePerGiornata per quella giornata.
export async function registraVotoRientroInvestimento(id, squadra, indice, voto, valorePerGiornata) {
  const { data: inv, error } = await supabase.from('investimenti').select('dati, valore_accumulato').eq('id', id).single();
  if (error) throw error;
  const dati = inv?.dati || {};
  const voti = dati.voti || {};
  const traguardi = dati.traguardi || {};
  const chiave = `g${indice}`;
  const votoNum = (voto === '' || voto === null || voto === undefined) ? null : Number(voto);
  const nuovoRaggiunto = votoNum !== null && votoNum >= 6;
  const eraRaggiunto = !!traguardi[chiave];
  const tracker = Array.isArray(dati.tracker) ? dati.tracker : [];
  tracker.push({ tipo: 'voto_rientro', nota: `Giornata ${indice}: voto ${votoNum ?? '—'}${nuovoRaggiunto ? ` → +${valorePerGiornata}M` : ''}`, data: new Date().toISOString() });
  const update = { dati: { ...dati, voti: { ...voti, [chiave]: votoNum }, traguardi: { ...traguardi, [chiave]: nuovoRaggiunto }, tracker } };
  if (nuovoRaggiunto !== eraRaggiunto) {
    const delta = nuovoRaggiunto ? valorePerGiornata : -valorePerGiornata;
    update.valore_accumulato = parseFloat((Number(inv.valore_accumulato || 0) + delta).toFixed(2));
    const { data: sq } = await supabase.from('squadre').select('bilancio').eq('name', squadra).single();
    await supabase.from('squadre').update({ bilancio: parseFloat((Number(sq?.bilancio || 0) + delta).toFixed(2)) }).eq('name', squadra);
    await supabase.from('movimenti').insert(
      delta >= 0
        ? { squadra, descrizione: `Investimento: Rientro in Grande (G${indice})`, entrata: Math.abs(delta), data: new Date().toISOString().slice(0, 10) }
        : { squadra, descrizione: `Storno: Rientro in Grande (G${indice})`, uscita: Math.abs(delta), data: new Date().toISOString().slice(0, 10) }
    );
  }
  const { error: updErr } = await supabase.from('investimenti').update(update).eq('id', id);
  if (updErr) throw updErr;
}

// "Re del Girone di Ritorno": 2 box (punti alla 19ª giornata, punti finali di stagione).
// Se finali - prima >= soglia (8), paga importo (10M) una tantum a fine anno.
export async function registraPuntiGironeRitorno(id, squadra, campo, valore, soglia, importo) {
  const { data: inv, error } = await supabase.from('investimenti').select('dati, valore_accumulato').eq('id', id).single();
  if (error) throw error;
  const dati = inv?.dati || {};
  const punti = dati.punti || {};
  const valoreNum = (valore === '' || valore === null || valore === undefined) ? null : Number(valore);
  const nuoviPunti = { ...punti, [campo]: valoreNum };
  const traguardi = dati.traguardi || {};
  const delta = (nuoviPunti.prima != null && nuoviPunti.finali != null) ? nuoviPunti.finali - nuoviPunti.prima : null;
  const nuovoRaggiunto = delta != null && delta >= soglia;
  const eraRaggiunto = !!traguardi.default;
  const tracker = Array.isArray(dati.tracker) ? dati.tracker : [];
  tracker.push({ tipo: 'punti_girone_ritorno', nota: `${campo === 'prima' ? 'Punti alla 19ª' : 'Punti finali'}: ${valoreNum ?? '—'}${nuovoRaggiunto ? ` → +${importo}M` : ''}`, data: new Date().toISOString() });
  const update = { dati: { ...dati, punti: nuoviPunti, traguardi: { ...traguardi, default: nuovoRaggiunto }, tracker } };
  if (nuovoRaggiunto !== eraRaggiunto) {
    const deltaBil = nuovoRaggiunto ? importo : -importo;
    update.valore_accumulato = parseFloat((Number(inv.valore_accumulato || 0) + deltaBil).toFixed(2));
    const { data: sq } = await supabase.from('squadre').select('bilancio').eq('name', squadra).single();
    await supabase.from('squadre').update({ bilancio: parseFloat((Number(sq?.bilancio || 0) + deltaBil).toFixed(2)) }).eq('name', squadra);
    await supabase.from('movimenti').insert(
      deltaBil >= 0
        ? { squadra, descrizione: `Investimento: Re del Girone di Ritorno`, entrata: Math.abs(deltaBil), data: new Date().toISOString().slice(0, 10) }
        : { squadra, descrizione: `Storno: Re del Girone di Ritorno`, uscita: Math.abs(deltaBil), data: new Date().toISOString().slice(0, 10) }
    );
  }
  const { error: updErr } = await supabase.from('investimenti').update(update).eq('id', id);
  if (updErr) throw updErr;
}

// ─── SPONSOR ─────────────────────────────────────────────────────────────────

export async function getSponsor(squadra, stagione = getStagioneQuota()) {
  const { data, error } = await supabase.from('sponsor')
    .select('*').eq('squadra', squadra).eq('stagione', stagione);
  if (error) return [];
  return data;
}

export async function insertSponsor(s) {
  const { data, error } = await supabase.from('sponsor').insert(s).select().single();
  if (error) throw error;
  return data;
}

export async function updateSponsor(id, fields) {
  const { error } = await supabase.from('sponsor').update(fields).eq('id', id);
  if (error) throw error;
}

// ─── PENALITÀ (art. 11) ───────────────────────────────────────────────────────

export async function getPenalita(squadra, stagione) {
  const q = supabase.from('penalita').select('*').order('data_multa', { ascending: false });
  if (squadra) q.eq('squadra', squadra);
  if (stagione) q.eq('stagione', stagione);
  const { data, error } = await q;
  if (error) return [];
  return data;
}

export async function insertPenalita(p) {
  const { data, error } = await supabase.from('penalita').insert(p).select().single();
  if (error) throw error;
  return data;
}

export async function updatePenalita(id, fields) {
  const { error } = await supabase.from('penalita').update(fields).eq('id', id);
  if (error) throw error;
}

export async function deletePenalita(id) {
  const { error } = await supabase.from('penalita').delete().eq('id', id);
  if (error) throw error;
}

// Applica multa: scala M dal bilancio e registra movimento
export async function applicaMulta(squadra, importoMln, motivo, penaId) {
  const oggi = new Date().toISOString().slice(0, 10);
  const { data: sq } = await supabase.from('squadre').select('bilancio').eq('name', squadra).single();
  const nuovoBilancio = parseFloat(((sq?.bilancio || 0) - importoMln).toFixed(2));
  await supabase.from('squadre').update({ bilancio: nuovoBilancio }).eq('name', squadra);
  await supabase.from('movimenti').insert({ squadra, descrizione: `Multa: ${motivo}`, uscita: importoMln, data: oggi });
  await supabase.from('penalita').update({ applicata: true }).eq('id', penaId);
  return nuovoBilancio;
}

// Conta recidive di un tipo per una squadra
export async function countRecidive(squadra, codiceTipo, stagione = getStagioneQuota()) {
  const { count } = await supabase.from('penalita')
    .select('id', { count: 'exact', head: true })
    .eq('squadra', squadra).eq('codice_tipo', codiceTipo).eq('stagione', stagione);
  return count || 0;
}

// ─── PREMI (art. 12) ─────────────────────────────────────────────────────────

export async function getPremi(stagione, { throwOnError = false } = {}) {
  const q = supabase.from('premi').select('*').order('posizione', { ascending: true });
  if (stagione) q.eq('stagione', stagione);
  const { data, error } = await q;
  if (error && throwOnError) throw error;
  if (error) return [];
  return data;
}

export async function insertPremio(p) {
  const { data, error } = await supabase.from('premi').insert(p).select().single();
  if (error) throw error;
  return data;
}

export async function applicaPremio(squadra, importoMln, tipo, premioId) {
  const oggi = new Date().toISOString().slice(0, 10);
  const { data: sq } = await supabase.from('squadre').select('bilancio').eq('name', squadra).single();
  const nuovoBilancio = parseFloat(((sq?.bilancio || 0) + importoMln).toFixed(2));
  await supabase.from('squadre').update({ bilancio: nuovoBilancio }).eq('name', squadra);
  await supabase.from('movimenti').insert({ squadra, descrizione: `Premio ${tipo}`, entrata: importoMln, data: oggi });
  await supabase.from('premi').update({ applicato: true }).eq('id', premioId);
  return nuovoBilancio;
}

// Bonus "Branding Internazionale": se la squadra che incassa un premio finale/Coppa
// ha questo investimento attivo, aggiunge un importo extra (tabella dedicata, distinta
// dai premi base) e lo registra sia nello storico premi che nel tracker dell'investimento.
const BONUS_BRANDING = {
  finale: { 1: 20, 2: 15, 3: 12, 4: 8 },
  coppa: { vincitore: 5, finalista: 1 },
};

export async function applicaBonusBrandingSePresente(squadra, categoria, chiave, etichettaBase, stagione) {
  const importo = BONUS_BRANDING[categoria]?.[chiave];
  if (!importo) return null;
  const attivo = await _hasInvestimentoAttivo(squadra, 'Branding Internazionale', { stagione });
  if (!attivo) return null;
  const etichetta = `Branding Internazionale (${etichettaBase})`;
  const rec = await insertPremio({ squadra, tipo: 'premio_branding', importo, posizione: null, stagione, data_premio: new Date().toISOString().slice(0, 10) });
  await applicaPremio(squadra, importo, etichetta, rec.id);
  const { data: inv } = await supabase.from('investimenti').select('id, dati, valore_accumulato')
    .eq('squadra', squadra).eq('nome', 'Branding Internazionale').eq('attivo', true).eq('stagione', stagione).single();
  if (inv) {
    const dati = inv.dati || {};
    const tracker = Array.isArray(dati.tracker) ? dati.tracker : [];
    tracker.push({ tipo: 'bonus_premio', nota: `${etichettaBase} → +${importo}M`, data: new Date().toISOString() });
    await supabase.from('investimenti').update({ dati: { ...dati, tracker }, valore_accumulato: parseFloat((Number(inv.valore_accumulato || 0) + importo).toFixed(2)) }).eq('id', inv.id);
  }
  return importo;
}

// Calcola premio 19a giornata (art. 12.1)
// primoPoints = punti del primo in classifica
// mieiPoints  = punti della squadra
export function calcolaPremio19a(primoPoints, mieiPoints) {
  const distanza = primoPoints - mieiPoints;
  return parseFloat((3 + distanza * 1).toFixed(2));
}

// Calcola premi finali (art. 12.2) — inverso: 8° riceve di più
// art. 12.2 — premi finali aggiornati
const PREMI_FINALI = { 1: 20, 2: 25, 3: 30, 4: 35, 5: 40, 6: 45, 7: 50, 8: 55 };
export function calcolaPremiFinali(posizione) {
  return PREMI_FINALI[posizione] || 0;
}

// Premi coppa (art. 12.3)
const PREMI_COPPA = { 1: 5, 2: 3, 3: 1, 4: 1 };
export function calcolaPremiCoppa(posizione) {
  return PREMI_COPPA[posizione] || 0;
}

// ─── QUOTE (art. 1) ───────────────────────────────────────────────────────────

export const IMPORTO_QUOTA_EURO = 30;
export const IMPORTO_ISCRIZIONE_CAMPIONATO_MLN = 30;
export const MAX_EURO_EXTRA_BIENNIO = 10;
export const CAMBIO_EURO_MLN = 2.5;

function pad2(n) { return String(n).padStart(2, '0'); }
function isoDateLocal(date = new Date()) {
  return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}`;
}
function stagioneStartYear(date = new Date()) {
  const y = date.getFullYear();
  const m = date.getMonth() + 1;
  const d = date.getDate();
  return (m > 6 || (m === 6 && d >= 1)) ? y : y - 1;
}
export function getStagioneQuota(date = new Date()) {
  const start = stagioneStartYear(date);
  return `${start}-${String(start + 1).slice(2)}`;
}
export function getBiennioQuota(date = new Date()) {
  const start = stagioneStartYear(date);
  const bStart = start % 2 === 1 ? start : start - 1;
  return `${bStart}-${String(bStart + 2).slice(2)}`;
}
export function getDeadlineExtraBudget(date = new Date()) {
  const start = stagioneStartYear(date);
  return new Date(start, 7, 14, 23, 59, 59, 999); // 14/08 23:59:59
}
export function isFinestraExtraBudget(date = new Date()) {
  const start = stagioneStartYear(date);
  const apertura = new Date(start, 5, 1, 0, 0, 0, 0); // 01/06
  return date >= apertura && date <= getDeadlineExtraBudget(date);
}
export function getScadenzaQuotaEuro(date = new Date()) {
  const start = stagioneStartYear(date);
  return new Date(start, 7, 31, 23, 59, 59, 999); // 31/08 23:59:59
}
export function getScadenzaIscrizioneCampionato(date = new Date()) {
  const start = stagioneStartYear(date);
  return new Date(start, 6, 31, 23, 59, 0, 0); // 31/07 23:59
}

async function safeUpdateSquadraQuote(squadra, fullFields, fallbackFields = {}) {
  const { error } = await supabase.from('squadre').update(fullFields).eq('name', squadra);
  if (!error) return;
  const msg = (error.message || '').toLowerCase();
  const schemaError = msg.includes('column') || msg.includes('schema cache') || msg.includes('could not find');
  if (!schemaError || !Object.keys(fallbackFields).length) throw error;
  const retry = await supabase.from('squadre').update(fallbackFields).eq('name', squadra);
  if (retry.error) throw retry.error;
}

// Applica la quota iscrizione campionato (30M) — art. 1.3
// È stagionale: se esistono le colonne nuove usa iscrizione_stagione_pagata, altrimenti fallback su iscrizione_pagata.
export async function applicaIscrizioneCampionato(squadra, opts = {}) {
  const now = opts.data ? new Date(opts.data) : new Date();
  const stagione = opts.stagione || getStagioneQuota(now);
  if (Number(stagione.slice(0,4)) >= 2027) {
    throw new Error('Dal 2027-28 l’iscrizione deve essere applicata dal piano variabile congelato in Control Room.');
  }
  const scadenza = getScadenzaIscrizioneCampionato(now);
  if (!opts.force && now < scadenza) {
    throw new Error(`L'iscrizione campionato si applica automaticamente dal 31/07 alle 23:59 (${stagione}).`);
  }

  const oggi = isoDateLocal(now);
  const { data: sq, error } = await supabase
    .from('squadre')
    .select('*')
    .eq('name', squadra)
    .single();
  if (error || !sq) throw error || new Error('Squadra non trovata');

  const giaPagata = sq.iscrizione_stagione_pagata === stagione || (!sq.iscrizione_stagione_pagata && sq.iscrizione_pagata === true);
  if (giaPagata) return { skip: true, stagione };

  const nuovoBilancio = parseFloat((Number(sq.bilancio || 0) - IMPORTO_ISCRIZIONE_CAMPIONATO_MLN).toFixed(2));
  await safeUpdateSquadraQuote(
    squadra,
    {
      bilancio: nuovoBilancio,
      iscrizione_pagata: true,
      iscrizione_stagione_pagata: stagione,
      iscrizione_pagata_il: oggi,
      updated_at: new Date().toISOString(),
    },
    { bilancio: nuovoBilancio, iscrizione_pagata: true }
  );

  await supabase.from('movimenti').insert({
    squadra,
    descrizione: `Iscrizione campionato ${stagione} (automatica 31/07)` ,
    uscita: IMPORTO_ISCRIZIONE_CAMPIONATO_MLN,
    data: oggi,
  });
  return { ok: true, nuovoBilancio, stagione };
}

// Investi euro extra budget (art. 1.2) — 1€ = 2,5M, entro il 14/08 23:59
export async function investiEuroExtra(squadra, euroAggiuntivi, opts = {}) {
  const now = opts.data ? new Date(opts.data) : new Date();
  if (!opts.force && !isFinestraExtraBudget(now)) {
    throw new Error('La decisione sugli € extra può essere effettuata solo dal 01/06 al 14/08 alle 23:59.');
  }

  const stagione = opts.stagione || getStagioneQuota(now);
  const biennio = opts.biennio || getBiennioQuota(now);

  const { data: sq, error } = await supabase
    .from('squadre')
    .select('*')
    .eq('name', squadra)
    .single();
  if (error || !sq) throw error || new Error('Squadra non trovata');

  // Tetto biennale: normalmente MAX_EURO_EXTRA_BIENNIO (10€), ma può essere
  // personalizzato per singola squadra dalla Control Room (es. sanzioni/deroghe).
  const maxBiennio = (sq.max_euro_biennio !== null && sq.max_euro_biennio !== undefined)
    ? Number(sq.max_euro_biennio) : MAX_EURO_EXTRA_BIENNIO;

  const euro = Number(euroAggiuntivi);
  if (!Number.isFinite(euro) || euro <= 0 || euro > maxBiennio) throw new Error(`Importo non valido (1-${maxBiennio}€)`);

  // Se il DB è ancora al biennio vecchio, il conteggio biennale riparte da 0.
  const biennioCambiato = sq.biennio && sq.biennio !== biennio;
  const euroBiennioAttuale = biennioCambiato ? 0 : Number(sq.euro_biennio || 0);
  const euroStagioneAttuale = sq.extra_stagione && sq.extra_stagione !== stagione ? 0 : Number(sq.euro_investiti || 0);
  const maxDisponibili = Math.max(0, maxBiennio - euroBiennioAttuale);
  if (euro > maxDisponibili) throw new Error(`Puoi investire al massimo ${maxDisponibili}€ nel biennio ${biennio}`);

  const mlnGuadagnati = parseFloat((euro * CAMBIO_EURO_MLN).toFixed(2));
  const oggi = isoDateLocal(now);

  // Dettaglio per-stagione (per la Control Room): quanto investito in ciascuna delle
  // due stagioni del biennio corrente. Si azzera quando cambia il biennio.
  const stagioniPrec = biennioCambiato ? {} : (sq.euro_biennio_stagioni || {});
  const euroBiennioStagioni = { ...stagioniPrec, [stagione]: Number(stagioniPrec[stagione] || 0) + euro };

  await safeUpdateSquadraQuote(
    squadra,
    {
      bilancio: parseFloat((Number(sq.bilancio || 0) + mlnGuadagnati).toFixed(2)),
      euro_investiti: euroStagioneAttuale + euro,
      euro_biennio: euroBiennioAttuale + euro,
      euro_biennio_stagioni: euroBiennioStagioni,
      mln_extra: Number(sq.mln_extra || 0) + mlnGuadagnati,
      biennio,
      extra_stagione: stagione,
      extra_investito_il: oggi,
      updated_at: new Date().toISOString(),
    },
    {
      bilancio: parseFloat((Number(sq.bilancio || 0) + mlnGuadagnati).toFixed(2)),
      euro_investiti: euroStagioneAttuale + euro,
      euro_biennio: euroBiennioAttuale + euro,
      mln_extra: Number(sq.mln_extra || 0) + mlnGuadagnati,
      biennio,
    }
  );

  await supabase.from('movimenti').insert({
    squadra,
    descrizione: `Investimento extra budget ${stagione}: ${euro}€ → +${mlnGuadagnati}M`,
    entrata: mlnGuadagnati,
    data: oggi,
  });
  await sendTelegramNotification('euro_extra_investiti', { squadra, euro, mln: mlnGuadagnati });
  return mlnGuadagnati;
}

// Ritira budget extra: resta disponibile perché già presente nel sito, ma non è nella sezione quota 1.1-1.3.
export async function ritiraBudgetExtra(squadra) {
  const { data: sq } = await supabase.from('squadre').select('bilancio, mln_extra, euro_investiti').eq('name', squadra).single();
  if (!sq || !sq.mln_extra || sq.mln_extra <= 0) throw new Error('Nessun budget extra da ritirare');

  const costoRitiro = parseFloat((sq.mln_extra * 2).toFixed(2));
  if (sq.bilancio < costoRitiro) throw new Error(`Bilancio insufficiente: servono ${costoRitiro}M per ritirare ${sq.mln_extra}M`);

  const oggi = isoDateLocal(new Date());
  const nuovoBilancio = parseFloat((sq.bilancio - costoRitiro + sq.mln_extra).toFixed(2));

  await supabase.from('squadre').update({ bilancio: nuovoBilancio, mln_extra: 0 }).eq('name', squadra);
  await supabase.from('movimenti').insert([
    { squadra, descrizione: `Ritiro budget extra (rimborso ${sq.mln_extra}M)`, entrata: sq.mln_extra, data: oggi },
    { squadra, descrizione: `Costo ritiro budget extra (2× = ${costoRitiro}M)`, uscita: costoRitiro, data: oggi },
  ]);
  return { nuovoBilancio, costoRitiro, rimborso: sq.mln_extra };
}

// Correzione manuale admin dei campi budget extra (euro investiti stagione, euro
// cumulativi nel biennio, dettaglio per singola stagione del biennio, tetto biennale
// personalizzato, mln extra sbloccati). Usata dalla Control Room quando un valore
// risulta sbagliato rispetto al ledger reale (es. un versamento della stagione
// precedente non correttamente riportato nel nuovo biennio).
export async function aggiornaBudgetExtraSquadra(squadra, { euroInvestiti, euroBiennio, mlnExtra, euroBiennioStagioni, maxEuroBiennio } = {}) {
  const fields = {};
  if (euroInvestiti !== undefined && euroInvestiti !== null) fields.euro_investiti = Math.max(0, Number(euroInvestiti) || 0);
  if (mlnExtra !== undefined && mlnExtra !== null) fields.mln_extra = Math.max(0, Number(mlnExtra) || 0);
  if (maxEuroBiennio !== undefined) fields.max_euro_biennio = maxEuroBiennio === null ? null : Math.max(0, Number(maxEuroBiennio) || 0);

  if (euroBiennioStagioni !== undefined && euroBiennioStagioni !== null) {
    // Il dettaglio per-stagione è la fonte di verità: il totale del biennio viene
    // sempre ricalcolato come somma delle sue stagioni, così i due valori non
    // possono mai disallinearsi.
    const clean = {};
    for (const [stag, val] of Object.entries(euroBiennioStagioni)) clean[stag] = Math.max(0, Number(val) || 0);
    fields.euro_biennio_stagioni = clean;
    fields.euro_biennio = Object.values(clean).reduce((a, b) => a + b, 0);
  } else if (euroBiennio !== undefined && euroBiennio !== null) {
    fields.euro_biennio = Math.max(0, Number(euroBiennio) || 0);
  }

  if (!Object.keys(fields).length) return;
  fields.updated_at = new Date().toISOString();

  const { error } = await supabase.from('squadre').update(fields).eq('name', squadra);
  if (error) {
    // Fallback se la migrazione (euro_biennio_stagioni / max_euro_biennio) non è
    // ancora stata eseguita sul DB: riprova senza i campi nuovi.
    const msg = (error.message || '').toLowerCase();
    const schemaError = msg.includes('column') || msg.includes('schema cache') || msg.includes('could not find');
    if (!schemaError) throw error;
    const { euro_biennio_stagioni, max_euro_biennio, ...rest } = fields;
    if (!Object.keys(rest).length) throw error;
    const { error: retryErr } = await supabase.from('squadre').update(rest).eq('name', squadra);
    if (retryErr) throw retryErr;
  }
}

// Reset biennio (ogni 2 anni). Viene anche applicato automaticamente da sincronizzaQuoteStagione.
export async function resetBiennio(squadra, nuovoBiennio = getBiennioQuota(new Date())) {
  await safeUpdateSquadraQuote(
    squadra,
    { euro_biennio: 0, euro_investiti: 0, mln_extra: 0, euro_biennio_stagioni: {}, biennio: nuovoBiennio, extra_stagione: getStagioneQuota(new Date()), updated_at: new Date().toISOString() },
    { euro_biennio: 0, euro_investiti: 0, mln_extra: 0, biennio: nuovoBiennio }
  );
}

// Segna quota 30€ pagata al tesoriere (art. 1.1)
export async function segnaQuotaPagata(squadra, opts = {}) {
  const now = opts.data ? new Date(opts.data) : new Date();
  const stagione = opts.stagione || getStagioneQuota(now);
  const tesoriere = opts.tesoriere || opts.tesoriereLega || null;
  await safeUpdateSquadraQuote(
    squadra,
    {
      quota_pagata: true,
      quota_stagione_pagata: stagione,
      quota_pagata_il: isoDateLocal(now),
      quota_importo_euro: IMPORTO_QUOTA_EURO,
      quota_tesoriere: tesoriere,
      updated_at: new Date().toISOString(),
    },
    { quota_pagata: true }
  );
}

// Allinea campi stagionali/biennali quando cambia stagione o biennio.
// - Se inizia una nuova stagione, resetta i flag stagionali quota/iscrizione.
// - Se inizia un nuovo biennio, resetta euro_biennio.
export async function sincronizzaQuoteStagione(opts = {}) {
  const now = opts.data ? new Date(opts.data) : new Date();
  const stagione = opts.stagione || getStagioneQuota(now);
  const biennio = opts.biennio || getBiennioQuota(now);
  const { data: squadre, error } = await supabase
    .from('squadre')
    .select('*');
  if (error || !squadre) return [];

  const results = [];
  for (const sq of squadre) {
    const patch = {};
    const fallback = {};
    if (sq.quota_stagione_pagata && sq.quota_stagione_pagata !== stagione) {
      patch.quota_pagata = false;
      patch.quota_stagione_pagata = null;
      patch.quota_pagata_il = null;
      patch.quota_importo_euro = null;
      patch.quota_tesoriere = null;
      fallback.quota_pagata = false;
    }
    if (sq.iscrizione_stagione_pagata && sq.iscrizione_stagione_pagata !== stagione) {
      patch.iscrizione_pagata = false;
      patch.iscrizione_stagione_pagata = null;
      patch.iscrizione_pagata_il = null;
      fallback.iscrizione_pagata = false;
    }
    if (sq.extra_stagione && sq.extra_stagione !== stagione) {
      patch.euro_investiti = 0;
      patch.extra_stagione = stagione;
      fallback.euro_investiti = 0;
      // I mln extra di salary cap dagli obiettivi allenatore completati valgono solo
      // per la stagione in cui sono stati guadagnati: si azzerano al cambio stagione.
      patch.sc_bonus_obiettivi = 0;
      fallback.sc_bonus_obiettivi = 0;
    }
    if (!sq.biennio || sq.biennio !== biennio) {
      patch.biennio = biennio;
      patch.euro_biennio = 0;
      patch.euro_biennio_stagioni = {};
      fallback.biennio = biennio;
      fallback.euro_biennio = 0;
    }
    if (Object.keys(patch).length) {
      patch.updated_at = new Date().toISOString();
      await safeUpdateSquadraQuote(sq.name, patch, fallback);
      results.push({ squadra: sq.name, ok: true, patch });
    }
  }
  return results;
}

// Auto-applica iscrizione 30M a TUTTE le squadre dal 31/07 alle 23:59
export async function applicaIscrizioneATutti(opts = {}) {
  const now = opts.data ? new Date(opts.data) : new Date();
  const stagione = opts.stagione || getStagioneQuota(now);
  if (Number(stagione.slice(0,4)) >= 2027) {
    // Non sottrarre MAI 30M a testa nel nuovo regime: serve piano verificato e admin.
    return [];
  }
  if (!opts.force && now < getScadenzaIscrizioneCampionato(now)) {
    throw new Error(`L'iscrizione campionato ${stagione} si applica automaticamente dal 31/07 alle 23:59.`);
  }
  if (!opts.skipSync) await sincronizzaQuoteStagione({ data: now, stagione, biennio: opts.biennio });

  const { data: squadre } = await supabase.from('squadre')
    .select('name, iscrizione_pagata, iscrizione_stagione_pagata');
  if (!squadre) return [];

  // Nella normalita', dopo il primo pagamento stagionale, questo evita 8 SELECT
  // individuali a ogni login: interroghiamo nel dettaglio solo chi risulta non pagato.
  const daApplicare = squadre.filter(sq => !(
    sq.iscrizione_stagione_pagata === stagione ||
    (!sq.iscrizione_stagione_pagata && sq.iscrizione_pagata === true)
  ));
  if (!daApplicare.length) return [];

  const results = [];
  for (const sq of daApplicare) {
    const r = await applicaIscrizioneCampionato(sq.name, { data: now, stagione, force: true });
    results.push({ squadra: sq.name, ...r });
  }
  return results;
}

// Stato iscrizione campionato per tutte le squadre nella stagione indicata,
// incluso il conteggio dei movimenti "Iscrizione campionato" effettivamente
// registrati per ciascuna (per scoprire pagamenti duplicati).
export async function getStatoIscrizioneTutte(stagione = getStagioneQuota()) {
  const [{ data: squadre }, { data: movimenti }] = await Promise.all([
    supabase.from('squadre').select('name, bilancio, iscrizione_pagata, iscrizione_stagione_pagata, iscrizione_pagata_il'),
    supabase.from('movimenti').select('id, squadra, uscita, data, descrizione').ilike('descrizione', `Iscrizione campionato ${stagione}%`),
  ]);
  const bySquadra = new Map();
  for (const m of (movimenti || [])) {
    if (!bySquadra.has(m.squadra)) bySquadra.set(m.squadra, []);
    bySquadra.get(m.squadra).push(m);
  }
  return (squadre || []).map(sq => {
    const movs = bySquadra.get(sq.name) || [];
    return {
      squadra: sq.name,
      pagata: sq.iscrizione_stagione_pagata === stagione || (!sq.iscrizione_stagione_pagata && sq.iscrizione_pagata === true),
      pagataIl: sq.iscrizione_pagata_il,
      nMovimenti: movs.length,
      totaleAddebitato: parseFloat(movs.reduce((a, m) => a + Number(m.uscita || 0), 0).toFixed(2)),
      duplicato: movs.length > 1,
    };
  });
}

// Rimuove l'iscrizione campionato da TUTTE le squadre per la stagione indicata:
// rimborsa quanto effettivamente addebitato (anche se per errore fosse più di
// una volta), elimina i movimenti collegati e resetta i flag così l'iscrizione
// può essere riapplicata più avanti quando sarà il momento giusto.
export async function annullaIscrizioneATutti(stagione = getStagioneQuota()) {
  const { data: movimenti, error } = await supabase
    .from('movimenti')
    .select('id, squadra, uscita')
    .ilike('descrizione', `Iscrizione campionato ${stagione}%`);
  if (error) throw error;
  if (!movimenti?.length) return [];

  const bySquadra = new Map();
  for (const m of movimenti) {
    bySquadra.set(m.squadra, parseFloat(((bySquadra.get(m.squadra) || 0) + Number(m.uscita || 0)).toFixed(2)));
  }

  const results = [];
  for (const [squadra, rimborso] of bySquadra.entries()) {
    const { data: sq } = await supabase.from('squadre').select('bilancio').eq('name', squadra).single();
    const nuovoBilancio = parseFloat((Number(sq?.bilancio || 0) + rimborso).toFixed(2));
    await safeUpdateSquadraQuote(
      squadra,
      { bilancio: nuovoBilancio, iscrizione_pagata: false, iscrizione_stagione_pagata: null, iscrizione_pagata_il: null, updated_at: new Date().toISOString() },
      { bilancio: nuovoBilancio, iscrizione_pagata: false }
    );
    results.push({ squadra, rimborso, ok: true });
  }

  await supabase.from('movimenti').delete().ilike('descrizione', `Iscrizione campionato ${stagione}%`);
  return results;
}

// Ripulisce solo i DUPLICATI (una squadra addebitata più di una volta per la
// stessa iscrizione): tiene il primo addebito, rimborsa e cancella gli altri.
// A differenza di annullaIscrizioneATutti, chi ha pagato una volta sola resta
// regolarmente iscritto.
export async function ripulisciDuplicatiIscrizione(stagione = getStagioneQuota()) {
  const { data: movimenti, error } = await supabase
    .from('movimenti')
    .select('id, squadra, uscita, data')
    .ilike('descrizione', `Iscrizione campionato ${stagione}%`)
    .order('data', { ascending: true })
    .order('id', { ascending: true });
  if (error) throw error;

  const bySquadra = new Map();
  for (const m of (movimenti || [])) {
    if (!bySquadra.has(m.squadra)) bySquadra.set(m.squadra, []);
    bySquadra.get(m.squadra).push(m);
  }

  const results = [];
  for (const [squadra, list] of bySquadra.entries()) {
    if (list.length <= 1) continue; // nessun duplicato
    const [tieni, ...extra] = list;
    const rimborso = parseFloat(extra.reduce((a, m) => a + Number(m.uscita || 0), 0).toFixed(2));
    const { data: sq } = await supabase.from('squadre').select('bilancio').eq('name', squadra).single();
    const nuovoBilancio = parseFloat((Number(sq?.bilancio || 0) + rimborso).toFixed(2));
    await supabase.from('squadre').update({ bilancio: nuovoBilancio }).eq('name', squadra);
    await supabase.from('movimenti').delete().in('id', extra.map(m => m.id));
    results.push({ squadra, rimborso, rimossi: extra.length, tenuto: tieni.id });
  }
  return results;
}

export async function applicaQuoteAutomatiche(opts = {}) {
  const now = opts.data ? new Date(opts.data) : new Date();
  const results = { sync: [], iscrizioni: [], errori: [] };
  try { results.sync = await sincronizzaQuoteStagione({ data: now }); }
  catch(e) { results.errori.push(e.message); }
  if (now >= getScadenzaIscrizioneCampionato(now)) {
    try { results.iscrizioni = await applicaIscrizioneATutti({ data: now, force: true, skipSync: true }); }
    catch(e) { results.errori.push(e.message); }
  }
  return results;
}


// ─── ADMIN CONTROL ROOM ───────────────────────────────────────────────────────

// Restituisce gli upgrade stadio che danno bonus nella stagione indicata.
// Regola: l'investimento acquistato in una stagione produce +1,5M dalla stagione successiva.
export async function getStadioInvestimenti(stagione = getStagioneQuota()) {
  const currentStart = _stagioneStartFromLabel(stagione);
  const { data } = await supabase.from('investimenti')
    .select('*')
    .eq('nome', 'Ristrutturazione Stadio')
    .eq('attivo', true);
  return (data || []).filter(i => _stagioneStartFromLabel(i.stagione) < currentStart);
}

// Toggle admin del BONUS ATTIVO nella stagione indicata.
// Per ottenere effetto nella stagione corrente, crea/rimuove un record nella stagione precedente.
export async function setStadioUpgrade(squadra, attivo, stagione = getStagioneQuota()) {
  const currentStart = _stagioneStartFromLabel(stagione);
  const stagioneOrigine = `${currentStart - 1}-${String(currentStart).slice(2)}`;
  if (attivo) {
    const { data: gia } = await supabase.from('investimenti')
      .select('id')
      .eq('squadra', squadra)
      .eq('nome', 'Ristrutturazione Stadio')
      .eq('stagione', stagioneOrigine)
      .limit(1);
    if (gia?.length) return;
    const { error } = await supabase.from('investimenti').insert({
      squadra, nome: 'Ristrutturazione Stadio', categoria: 'grande',
      costo: 0, stagione: stagioneOrigine, attivo: true,
      data_acquisto: `${currentStart - 1}-08-01`,
      dati: { admin_override_bonus_attivo: true, effetto_dalla_stagione: stagione },
    });
    if (error) throw error;
  } else {
    const { error } = await supabase.from('investimenti').delete()
      .eq('squadra', squadra).eq('nome', 'Ristrutturazione Stadio').eq('stagione', stagioneOrigine);
    if (error) throw error;
  }
}

// Applica le entrate stadio a TUTTE le squadre (trigger manuale admin)
export async function applicaEntrateStadioTutte(stagione = getStagioneQuota()) {
  const oggi = getOggiLocale();
  const { start: meseStart, end: meseEnd, meseISO } = getMeseCorrenteRange();
  const stadioDesc = `Entrate stadio ${meseISO}`;

  const { data: squadre, error: sqErr } = await supabase.from('squadre').select('name, bilancio');
  if (sqErr) throw sqErr;
  if (!squadre?.length) return [];

  const currentStart = _stagioneStartFromLabel(stagione);
  const { data: invAll, error: invErr } = await supabase.from('investimenti')
    .select('id, squadra, stagione, dati, valore_accumulato').eq('nome', 'Ristrutturazione Stadio').eq('attivo', true);
  if (invErr) throw invErr;
  const potenziateInv = new Map((invAll || [])
    .filter(i => _stagioneStartFromLabel(i.stagione) < currentStart)
    .map(i => [i.squadra, i]));

  const results = [];
  for (const sq of squadre) {
    try {
      // Considera già pagata qualsiasi entrata stadio presente nel mese, anche se in vecchie versioni
      // la descrizione non coincideva esattamente con `Entrate stadio YYYY-MM`.
      const { data: gia, error: giaErr } = await supabase.from('movimenti')
        .select('id, descrizione, data')
        .eq('squadra', sq.name)
        .gte('data', meseStart)
        .lt('data', meseEnd);
      if (giaErr) throw giaErr;
      if ((gia || []).some(m => isEntrateStadioDescrizione(m.descrizione))) {
        results.push({ squadra: sq.name, skip: true });
        continue;
      }

      const invStadio = potenziateInv.get(sq.name);
      const entrata = invStadio ? 5.5 : 4;
      const nuovoBilancio = parseFloat((Number(sq.bilancio || 0) + entrata).toFixed(2));
      const { error: movErr } = await supabase.from('movimenti').insert({ squadra: sq.name, descrizione: stadioDesc, entrata, data: oggi });
      if (movErr) throw movErr;
      const { error: updErr } = await supabase.from('squadre').update({ bilancio: nuovoBilancio }).eq('name', sq.name);
      if (updErr) throw updErr;
      // Il bonus di Ristrutturazione Stadio è la differenza sull'entrata base (1,5M/mese):
      // va accreditata anche a valore_accumulato dell'investimento, altrimenti il
      // "guadagno totale dagli investimenti" non riflette mai questo bonus passivo.
      if (invStadio) {
        const bonus = parseFloat((entrata - 4).toFixed(2));
        const dati = invStadio.dati || {};
        const tracker = Array.isArray(dati.tracker) ? dati.tracker : [];
        tracker.push({ tipo: 'entrata_stadio', nota: `Entrate stadio ${meseISO}: +${bonus}M rispetto alla base`, data: new Date().toISOString() });
        await supabase.from('investimenti').update({
          dati: { ...dati, tracker },
          valore_accumulato: parseFloat((Number(invStadio.valore_accumulato || 0) + bonus).toFixed(2)),
        }).eq('id', invStadio.id);
      }
      results.push({ squadra: sq.name, entrata, ok: true });
    } catch(e) {
      results.push({ squadra: sq.name, ok: false, error: e.message });
    }
  }
  if (results.some(r => r.ok)) {
    await sendTelegramNotification('stadio_applicato', { mese: meseISO });
  }
  return results;
}

// Rimuove le entrate stadio del mese corrente da TUTTE le squadre: storna
// l'importo esatto accreditato ed elimina i movimenti collegati (stesso
// approccio di annullaTassaATutti/annullaIscrizioneATutti).
export async function annullaEntrateStadioATutti() {
  const { start: meseStart, end: meseEnd } = getMeseCorrenteRange();
  const { data: movimenti, error } = await supabase
    .from('movimenti')
    .select('id, squadra, entrata, descrizione')
    .gte('data', meseStart).lt('data', meseEnd);
  if (error) throw error;
  const daRimuovere = (movimenti || []).filter(m => isEntrateStadioDescrizione(m.descrizione));
  if (!daRimuovere.length) return [];

  const results = [];
  for (const m of daRimuovere) {
    const { data: sq } = await supabase.from('squadre').select('bilancio').eq('name', m.squadra).single();
    const nuovoBilancio = parseFloat((Number(sq?.bilancio || 0) - Number(m.entrata || 0)).toFixed(2));
    await supabase.from('squadre').update({ bilancio: nuovoBilancio }).eq('name', m.squadra);
    await supabase.from('movimenti').delete().eq('id', m.id);
    results.push({ squadra: m.squadra, storno: Number(m.entrata || 0) });
  }
  return results;
}

// Applica la tassa settimanale a TUTTE le squadre (trigger manuale admin)
export async function applicaTassaATutti() {
  const modalitaTassazione = await getModalitaTassazione();
  const domenica = getDomenicaCorrente();
  const { week, year } = getWeekNumber(new Date());
  const settimanaLabel = `${week}/${year}`;
  const { data: squadre } = await supabase.from('squadre').select('name, bilancio');
  if (!squadre?.length) return [];
  const results = [];

  // Calcola inizio e fine settimana ISO per deduplicazione robusta
  const _lunediATT = new Date(domenica);
  const _dATT = _lunediATT.getDay();
  _lunediATT.setDate(_lunediATT.getDate() - (_dATT === 0 ? 6 : _dATT - 1));
  const _domATT = new Date(_lunediATT); _domATT.setDate(_lunediATT.getDate() + 6);
  const _lunediATTStr = _lunediATT.toISOString().slice(0, 10);
  const _domATTStr = _domATT.toISOString().slice(0, 10);

  for (const sq of squadre) {
    const { data: gia } = await supabase.from('tasse_settimanali').select('id')
      .eq('squadra', sq.name)
      .gte('data_controllo', _lunediATTStr)
      .lte('data_controllo', _domATTStr)
      .limit(1);
    if (gia?.length) { results.push({ squadra: sq.name, skip: true }); continue; }
    const r = await applicaTassaSettimana(sq.name, sq.bilancio, domenica, settimanaLabel, modalitaTassazione);
    results.push({ squadra: sq.name, ...r });
  }
  if (results.some(r => r.ok)) {
    await sendTelegramNotification('tassa_applicata', { domenica });
  }
  return results;
}

// Annulla la tassa settimanale corrente per TUTTE le squadre.
// Rimborsa il bilancio, elimina i record in tasse_settimanali e cancella i movimenti collegati.
export async function annullaTassaATutti(dataRiferimento = null) {
  const dataRef = dataRiferimento || getDomenicaCorrente();
  const ref = new Date(dataRef);
  const { week, year } = getWeekNumber(ref);
  const settimanaLabel = `${week}/${year}`;

  const lunedi = new Date(ref);
  const d = lunedi.getDay();
  lunedi.setDate(lunedi.getDate() - (d === 0 ? 6 : d - 1));
  const domenica = new Date(lunedi);
  domenica.setDate(lunedi.getDate() + 6);
  const lunediStr = lunedi.toISOString().slice(0, 10);
  const domenicaStr = domenica.toISOString().slice(0, 10);

  const { data: tasse, error } = await supabase
    .from('tasse_settimanali')
    .select('id, squadra, importo_tassa, data_controllo')
    .gte('data_controllo', lunediStr)
    .lte('data_controllo', domenicaStr);
  if (error) throw error;
  if (!tasse?.length) return [];

  const bySquadra = new Map();
  for (const t of tasse) {
    bySquadra.set(t.squadra, parseFloat(((bySquadra.get(t.squadra) || 0) + Number(t.importo_tassa || 0)).toFixed(2)));
  }

  const results = [];
  for (const [squadra, rimborso] of bySquadra.entries()) {
    const { data: sq } = await supabase.from('squadre').select('bilancio').eq('name', squadra).single();
    const nuovoBilancio = parseFloat((Number(sq?.bilancio || 0) + rimborso).toFixed(2));
    await supabase.from('squadre').update({ bilancio: nuovoBilancio }).eq('name', squadra);
    results.push({ squadra, rimborso, ok: true });
  }

  await supabase
    .from('tasse_settimanali')
    .delete()
    .gte('data_controllo', lunediStr)
    .lte('data_controllo', domenicaStr);

  await supabase
    .from('movimenti')
    .delete()
    .ilike('descrizione', 'Tassa settimanale%')
    .ilike('descrizione', `%settimana ${settimanaLabel}%`);

  return results;
}


// Ripulisce le anomalie della tassa settimanale: conserva una sola tassa per ogni squadra attiva
// nella data corretta (default: domenica corrente) e rimuove duplicati, date sbagliate e squadre non attive.
// Per ogni record rimosso rimborsa il bilancio della squadra attiva e cancella il movimento collegato.
export async function ripulisciAnomalieTasse(dataCorretta = null) {
  const keepDate = dataCorretta || getDomenicaCorrente();
  const ref = new Date(keepDate);

  const lunedi = new Date(ref);
  const d = lunedi.getDay();
  lunedi.setDate(lunedi.getDate() - (d === 0 ? 6 : d - 1));
  const domenica = new Date(lunedi);
  domenica.setDate(lunedi.getDate() + 6);
  const lunediStr = lunedi.toISOString().slice(0, 10);
  const domenicaStr = domenica.toISOString().slice(0, 10);

  const [{ data: squadre }, { data: tasse, error }] = await Promise.all([
    supabase.from('squadre').select('name, bilancio'),
    supabase.from('tasse_settimanali')
      .select('id, squadra, importo_tassa, data_controllo')
      .gte('data_controllo', lunediStr)
      .lte('data_controllo', domenicaStr)
      .order('data_controllo', { ascending: false })
      .order('id', { ascending: true }),
  ]);
  if (error) throw error;

  const squadreList = squadre || [];
  const squadreAttive = new Set(squadreList.map(s => s.name));
  const bilanci = new Map(squadreList.map(s => [s.name, Number(s.bilancio || 0)]));
  const records = tasse || [];

  const bySquadra = new Map();
  for (const t of records) {
    if (!bySquadra.has(t.squadra)) bySquadra.set(t.squadra, []);
    bySquadra.get(t.squadra).push(t);
  }

  const idsDaTenere = new Set();
  const rimossi = [];

  for (const [squadra, list] of bySquadra.entries()) {
    if (!squadreAttive.has(squadra)) {
      rimossi.push(...list.map(t => ({ ...t, motivo: 'squadra_non_attiva' })));
      continue;
    }

    // Preferisce un record esattamente nella domenica corretta; se ce ne sono più di uno,
    // ne tiene uno solo. Se non esiste un record nella data corretta, non inventa nulla:
    // tiene il più recente per non cancellare tutto accidentalmente.
    const corretti = list.filter(t => t.data_controllo === keepDate);
    const keep = corretti[0] || list[0];
    idsDaTenere.add(keep.id);

    for (const t of list) {
      if (t.id !== keep.id) {
        rimossi.push({ ...t, motivo: t.data_controllo === keepDate ? 'duplicato_stessa_data' : 'data_sbagliata' });
      }
    }
  }

  if (!rimossi.length) return { ok: true, rimossi: [], tenuti: idsDaTenere.size };

  const rimborsoBySquadra = new Map();
  for (const t of rimossi) {
    if (squadreAttive.has(t.squadra)) {
      rimborsoBySquadra.set(t.squadra, parseFloat(((rimborsoBySquadra.get(t.squadra) || 0) + Number(t.importo_tassa || 0)).toFixed(2)));
    }
  }

  for (const [squadra, rimborso] of rimborsoBySquadra.entries()) {
    const nuovoBilancio = parseFloat((Number(bilanci.get(squadra) || 0) + rimborso).toFixed(2));
    await supabase.from('squadre').update({ bilancio: nuovoBilancio }).eq('name', squadra);
  }

  const idsDaRimuovere = rimossi.map(t => t.id);
  await supabase.from('tasse_settimanali').delete().in('id', idsDaRimuovere);

  // Cancella esclusivamente il movimento collegato a ciascun record rimosso.
  // La settimana viene calcolata dalla data del singolo record, non dalla data da conservare:
  // in questo modo vengono rimossi correttamente anche record anomali appartenenti a settimane diverse.
  for (const t of rimossi) {
    const dataMovimento = new Date(t.data_controllo);
    const { week: recordWeek, year: recordYear } = getWeekNumber(dataMovimento);
    const recordSettimanaLabel = `${recordWeek}/${recordYear}`;

    await supabase.from('movimenti')
      .delete()
      .eq('squadra', t.squadra)
      .eq('data', t.data_controllo)
      .ilike('descrizione', `Tassa settimanale%settimana ${recordSettimanaLabel}%`);
  }

  return {
    ok: true,
    tenuti: idsDaTenere.size,
    rimossi: rimossi.map(t => ({ squadra: t.squadra, data: t.data_controllo, importo: Number(t.importo_tassa || 0), motivo: t.motivo })),
    rimborsi: Array.from(rimborsoBySquadra.entries()).map(([squadra, importo]) => ({ squadra, importo })),
    dataCorretta: keepDate,
  };
}


// Pulizia straordinaria: rimuove tutte le tasse precedenti alla data indicata.
// Serve per ripulire vecchi record storici errati (es. 06/06, 07/06) e lasciare visibili
// solo le tasse confermate correttamente dalla Control Room dalla data indicata in poi.
// ATTENZIONE: rimborsa ai bilanci delle squadre attive gli importi rimossi.
export async function ripulisciStoricoTassePrimaDi(dataLimite = null) {
  const keepFrom = dataLimite || getDomenicaCorrente();

  const [{ data: squadre }, { data: tasse, error }] = await Promise.all([
    supabase.from('squadre').select('name, bilancio'),
    supabase.from('tasse_settimanali')
      .select('id, squadra, importo_tassa, data_controllo')
      .lt('data_controllo', keepFrom)
      .order('data_controllo', { ascending: false }),
  ]);
  if (error) throw error;
  if (!tasse?.length) return { ok: true, rimossi: [], rimborsi: [], dataLimite: keepFrom };

  const squadreList = squadre || [];
  const squadreAttive = new Set(squadreList.map(s => s.name));
  const bilanci = new Map(squadreList.map(s => [s.name, Number(s.bilancio || 0)]));

  const rimborsoBySquadra = new Map();
  for (const t of tasse) {
    if (squadreAttive.has(t.squadra)) {
      rimborsoBySquadra.set(
        t.squadra,
        parseFloat(((rimborsoBySquadra.get(t.squadra) || 0) + Number(t.importo_tassa || 0)).toFixed(2))
      );
    }
  }

  for (const [squadra, rimborso] of rimborsoBySquadra.entries()) {
    const nuovoBilancio = parseFloat((Number(bilanci.get(squadra) || 0) + rimborso).toFixed(2));
    await supabase.from('squadre').update({ bilancio: nuovoBilancio }).eq('name', squadra);
  }

  const idsDaRimuovere = tasse.map(t => t.id);
  await supabase.from('tasse_settimanali').delete().in('id', idsDaRimuovere);

  // Cancella i movimenti tassa precedenti alla data tenuta. Usiamo data < keepFrom perché
  // i vecchi movimenti errati sono stati creati nei giorni errati; i movimenti della tassa
  // corretta del keepFrom e dei pagamenti futuri restano intatti.
  await supabase
    .from('movimenti')
    .delete()
    .lt('data', keepFrom)
    .ilike('descrizione', 'Tassa settimanale%');

  return {
    ok: true,
    dataLimite: keepFrom,
    rimossi: tasse.map(t => ({ squadra: t.squadra, data: t.data_controllo, importo: Number(t.importo_tassa || 0) })),
    rimborsi: Array.from(rimborsoBySquadra.entries()).map(([squadra, importo]) => ({ squadra, importo })),
  };
}

// Applica stipendi mensili a TUTTE le squadre (trigger manuale admin)
export async function applicaStipendioATutti() {
  const oggi = getOggiLocale();
  const { start: meseStart, end: meseEnd, meseISO } = getMeseCorrenteRange();
  const stipDesc = `Pagamento stipendi ${meseISO}`;
  const { data: squadre, error: sqErr } = await supabase.from('squadre').select('name, bilancio');
  if (sqErr) throw sqErr;
  if (!squadre?.length) return [];
  const results = [];
  for (const sq of squadre) {
    try {
      // Se gli stipendi sono già stati pagati manualmente nel mese con una vecchia descrizione
      // tipo "Pagamento stipendi luglio 2026", la Control Room deve considerarli completati.
      const { data: gia, error: giaErr } = await supabase.from('movimenti')
        .select('id, descrizione, data')
        .eq('squadra', sq.name)
        .gte('data', meseStart)
        .lt('data', meseEnd);
      if (giaErr) throw giaErr;
      if ((gia || []).some(m => isPagamentoStipendiDescrizione(m.descrizione))) {
        results.push({ squadra: sq.name, skip: true });
        continue;
      }

      const { data: rosa, error: rosaErr } = await supabase.from('rosa').select('quot, anni_contratto, anni')
        .eq('squadra', sq.name).eq('in_vivaio', false);
      if (rosaErr) throw rosaErr;
      // Sempre ricalcolato dalla formula vera (mai dal campo "stip" salvato, che può
      // essere disallineato) — stesso identico calcolo usato dal pulsante "Paga
      // Stipendi" nella pagina della squadra e dal salary cap enforcement.
      const stipRosa = (rosa || []).reduce((s, p) => s + _calcolaStipCorretto(p.quot, p.anni_contratto, p.anni), 0);
      const { data: all } = await supabase.from('allenatori_carte').select('stipendio_sc')
        .eq('squadra', sq.name).maybeSingle();
      const totalStip = parseFloat((stipRosa + Number(all?.stipendio_sc || 0)).toFixed(2));
      const rata = parseFloat((totalStip / 12).toFixed(2));
      const nuovoBilancio = parseFloat((Number(sq.bilancio || 0) - rata).toFixed(2));
      const { error: movErr } = await supabase.from('movimenti').insert({ squadra: sq.name, descrizione: stipDesc, uscita: rata, data: oggi });
      if (movErr) throw movErr;
      const { error: updErr } = await supabase.from('squadre').update({ bilancio: nuovoBilancio, salary_used: totalStip }).eq('name', sq.name);
      if (updErr) throw updErr;
      results.push({ squadra: sq.name, rata, ok: true });
    } catch(e) {
      results.push({ squadra: sq.name, ok: false, error: e.message });
    }
  }
  if (results.some(r => r.ok)) {
    await sendTelegramNotification('stipendi_applicati', { mese: meseISO });
  }
  return results;
}

// Rimuove il pagamento stipendi del mese corrente da TUTTE le squadre: rimborsa
// l'importo esatto addebitato ed elimina i movimenti collegati (stesso approccio
// di annullaTassaATutti/annullaIscrizioneATutti). Non tocca salary_used, che
// riflette semplicemente il monte-ingaggi corrente della rosa, non un contatore
// di quanto pagato finora.
export async function annullaStipendiATutti() {
  const { start: meseStart, end: meseEnd } = getMeseCorrenteRange();
  const { data: movimenti, error } = await supabase
    .from('movimenti')
    .select('id, squadra, uscita, descrizione')
    .gte('data', meseStart).lt('data', meseEnd);
  if (error) throw error;
  const daRimuovere = (movimenti || []).filter(m => isPagamentoStipendiDescrizione(m.descrizione));
  if (!daRimuovere.length) return [];

  const results = [];
  for (const m of daRimuovere) {
    const { data: sq } = await supabase.from('squadre').select('bilancio').eq('name', m.squadra).single();
    const nuovoBilancio = parseFloat((Number(sq?.bilancio || 0) + Number(m.uscita || 0)).toFixed(2));
    await supabase.from('squadre').update({ bilancio: nuovoBilancio }).eq('name', m.squadra);
    await supabase.from('movimenti').delete().eq('id', m.id);
    results.push({ squadra: m.squadra, rimborso: Number(m.uscita || 0) });
  }
  return results;
}

// Recap "chi ha registrato il guadagno giornata e chi no" per il Control
// Room: la giornata corrente non è un dato salvato da nessuna parte, quindi
// la si deduce dalla giornata risultante dal movimento PIÙ RECENTE (per data,
// non per numero più alto — un numero più alto potrebbe venire da una
// stagione passata) che QUALCUNO ha già registrato nei movimenti — chi
// risulta indietro rispetto a quella va sollecitato/penalizzato. Limitato
// alla stagione corrente per non pescare giornate di stagioni precedenti.
export async function getStatoGuadagniGiornata() {
  const startYear = stagioneStartYear(new Date());
  const stagioneInizio = `${startYear}-06-01`;
  const { data: squadre } = await supabase.from('squadre').select('name');
  const { data: movs } = await supabase.from('movimenti')
    .select('squadra, descrizione, data, created_at, entrata, uscita')
    .ilike('descrizione', 'Guadagno giornata%')
    .gte('data', stagioneInizio)
    .order('data', { ascending: false })
    .order('created_at', { ascending: false });

  const bySquadra = {};
  for (const m of (movs || [])) {
    if (bySquadra[m.squadra]) continue; // già trovato il movimento più recente di questa squadra
    const match = (m.descrizione || '').match(/Guadagno giornata\s+(\d+)/i);
    if (!match) continue;
    bySquadra[m.squadra] = {
      giornata: Number(match[1]),
      data: m.data,
      guadagnoNetto: Number(m.entrata || 0) - Number(m.uscita || 0),
    };
  }

  const maxGiornataLega = Math.max(0, ...Object.values(bySquadra).map(x => x.giornata));
  const risultato = (squadre || []).map(sq => {
    const info = bySquadra[sq.name];
    return {
      squadra: sq.name,
      ultimaGiornata: info?.giornata ?? null,
      data: info?.data ?? null,
      guadagnoNetto: info?.guadagnoNetto ?? null,
      inRitardo: maxGiornataLega > 0 && (info?.giornata ?? 0) < maxGiornataLega,
    };
  }).sort((a, b) => (b.ultimaGiornata || 0) - (a.ultimaGiornata || 0));

  return { squadre: risultato, maxGiornataLega };
}

// Stato finanziario riepilogativo per il Control Room
export async function getControlRoomStatus() {
  const oggi = new Date().toISOString().slice(0, 10);
  const { start: meseStart, end: meseEnd, meseISO } = getMeseCorrenteRange();
  const domenica = getDomenicaCorrente();

  const ref = new Date(domenica);
  const lunedi = new Date(ref);
  const d = lunedi.getDay();
  lunedi.setDate(lunedi.getDate() - (d === 0 ? 6 : d - 1));
  const fineDomenica = new Date(lunedi);
  fineDomenica.setDate(lunedi.getDate() + 6);
  const lunediStr = lunedi.toISOString().slice(0, 10);
  const domenicaStr = fineDomenica.toISOString().slice(0, 10);

  const [{ data: squadre }, { data: tasse }, { data: movMese }] = await Promise.all([
    supabase.from('squadre').select('*'),
    supabase.from('tasse_settimanali').select('squadra, data_controllo').gte('data_controllo', lunediStr).lte('data_controllo', domenicaStr),
    supabase.from('movimenti').select('squadra, descrizione, data').gte('data', meseStart).lt('data', meseEnd),
  ]);

  const squadreList = squadre || [];
  const squadreAttive = new Set(squadreList.map(s => s.name));

  // Dettaglio tasse della settimana corrente: serve a vedere subito duplicati,
  // squadre mancanti e record rimasti da squadre non più presenti.
  const tasseCountBySquadra = {};
  const tasseDateBySquadra = {};
  for (const t of (tasse || [])) {
    tasseCountBySquadra[t.squadra] = (tasseCountBySquadra[t.squadra] || 0) + 1;
    if (!tasseDateBySquadra[t.squadra]) tasseDateBySquadra[t.squadra] = [];
    tasseDateBySquadra[t.squadra].push(t.data_controllo);
  }

  // Squadre esenti dalla tassa questa settimana (bilancio basso/negativo:
  // calcolaTassa arrotonda l'importo a 0 e applicaTassaSettimana la salta —
  // quindi per loro NON esiste nessun record in tasse_settimanali di
  // proposito, e vanno mostrate come "OK" invece che "Da fare/mancante".
  const squadreEsentiTassa = new Set(
    squadreList.filter(sq => calcolaTassa(Number(sq.bilancio || 0)).importo <= 0).map(sq => sq.name)
  );

  const tassePagate = new Set(Object.keys(tasseCountBySquadra).filter(squadra => squadreAttive.has(squadra) && tasseCountBySquadra[squadra] >= 1));
  for (const squadra of squadreEsentiTassa) tassePagate.add(squadra);
  const tasseDuplicate = Object.entries(tasseCountBySquadra)
    .filter(([squadra, count]) => squadreAttive.has(squadra) && count > 1)
    .map(([squadra, count]) => ({ squadra, count, date: tasseDateBySquadra[squadra] || [] }));
  const tasseMancanti = squadreList
    .filter(sq => !tasseCountBySquadra[sq.name] && !squadreEsentiTassa.has(sq.name))
    .map(sq => sq.name);
  const tasseExtra = Object.entries(tasseCountBySquadra)
    .filter(([squadra]) => !squadreAttive.has(squadra))
    .map(([squadra, count]) => ({ squadra, count, date: tasseDateBySquadra[squadra] || [] }));
  const tasseTotRecord = (tasse || []).length;
  const tasseDettagli = { countBySquadra: tasseCountBySquadra, dateBySquadra: tasseDateBySquadra, duplicate: tasseDuplicate, mancanti: tasseMancanti, extra: tasseExtra, totaleRecord: tasseTotRecord };
  const canApplicareTassa = tasseMancanti.length > 0;

  const stipendiMovimenti = (movMese || []).filter(m => isPagamentoStipendiDescrizione(m.descrizione));
  const stadioMovimenti = (movMese || []).filter(m => isEntrateStadioDescrizione(m.descrizione));
  const stipendiPagati = new Set(stipendiMovimenti.map(m => m.squadra));
  const stadioPagato = new Set(stadioMovimenti.map(m => m.squadra));

  // Costo vivaio annuale (4M, art. 3.6.3): pagato se registrato per la stagione corrente,
  // oppure con il vecchio flag booleano (dati storici precedenti all'introduzione della stagione).
  const stagioneVivaio = getStagioneQuota(new Date());
  const vivaioPagato = new Set(
    squadreList
      .filter(sq => sq.vivaio_stagione_pagata === stagioneVivaio || (sq.vivaio_pagato && !sq.vivaio_stagione_pagata))
      .map(sq => sq.name)
  );

  return {
    squadre: squadreList,
    tassePagate,
    tasseDettagli,
    canApplicareTassa,
    stipendiPagati,
    stadioPagato,
    vivaioPagato,
    stagioneVivaio,
    stipendiDettagli: {
      movimenti: stipendiMovimenti,
      countBySquadra: stipendiMovimenti.reduce((acc, m) => {
        acc[m.squadra] = (acc[m.squadra] || 0) + 1;
        return acc;
      }, {}),
    },
    stadioDettagli: {
      movimenti: stadioMovimenti,
      countBySquadra: stadioMovimenti.reduce((acc, m) => {
        acc[m.squadra] = (acc[m.squadra] || 0) + 1;
        return acc;
      }, {}),
    },
    domenica,
    meseISO,
  };
}

// ─── AUDIT LOG ────────────────────────────────────────────────────────────────

export async function logAzione({ utente, squadraUtente = null, azione, entita, entitaId = null, squadra = null, descrizione, dataPrima = null, dataDopo = null, rollbackPossibile = false }) {
  try {
    await supabase.from('audit_log').insert({
      utente, squadra_utente: squadraUtente, azione, entita,
      entita_id: entitaId ? String(entitaId) : null,
      squadra, descrizione,
      dati_prima: dataPrima, dati_dopo: dataDopo,
      rollback_possibile: rollbackPossibile,
    });
  } catch(e) {
    // Il log non deve mai bloccare l'operazione principale
    console.warn('audit_log error:', e.message);
  }
}

export async function getAuditLog({ limit = 100, squadra = null, azione = null } = {}, { throwOnError = false } = {}) {
  let q = supabase.from('audit_log').select('*').order('timestamp', { ascending: false }).limit(limit);
  if (squadra) q = q.eq('squadra', squadra);
  if (azione)  q = q.eq('azione', azione);
  const { data, error } = await q;
  if (error && throwOnError) throw error;
  if (error) return [];
  return data;
}

export async function effettuaRollback(logId, utente) {
  const { data: entry, error } = await supabase.from('audit_log').select('*').eq('id', logId).single();
  if (error || !entry) throw new Error('Log non trovato');
  if (!entry.rollback_possibile) throw new Error('Rollback non disponibile per questa operazione');
  if (entry.rollback_effettuato) throw new Error('Rollback già effettuato');
  if (!entry.dati_prima) throw new Error('Nessun snapshot disponibile per il rollback');

  const dataPrima = entry.dati_prima;
  
  // Esegui il rollback in base al tipo di azione
  switch(entry.azione) {
    case 'bilancio_modifica':
    case 'tassa_settimanale':
    case 'stipendi_pagati':
    case 'multa_applicata':
    case 'premio_applicato':
    case 'iscrizione_campionato':
    case 'euro_extra_investiti':
    case 'svincolo':
    case 'investimento_acquisto': {
      // Ripristina il bilancio
      if (dataPrima.bilancio !== undefined && entry.squadra) {
        await supabase.from('squadre').update({ bilancio: dataPrima.bilancio }).eq('name', entry.squadra);
        // Cancella il movimento associato se presente
        if (dataPrima.movimento_id) {
          await supabase.from('movimenti').delete().eq('id', dataPrima.movimento_id);
        }
      }
      break;
    }
    case 'rosa_modifica': {
      // Ripristina dati giocatore
      if (dataPrima.giocatore && dataPrima.giocatore.id) {
        await supabase.from('rosa').update(dataPrima.giocatore).eq('id', dataPrima.giocatore.id);
      }
      break;
    }
    case 'rosa_aggiungi': {
      // Rimuovi il giocatore aggiunto
      if (dataPrima.giocatore_id) {
        await supabase.from('rosa').delete().eq('id', dataPrima.giocatore_id);
      }
      break;
    }
    case 'rosa_rimuovi': {
      // Reinserisci il giocatore rimosso
      if (dataPrima.giocatore) {
        const { id, ...rest } = dataPrima.giocatore;
        await supabase.from('rosa').insert({ id, ...rest });
      }
      break;
    }
    case 'classifica_modifica': {
      if (dataPrima.riga && dataPrima.riga.squadra) {
        await supabase.from('classifica').update(dataPrima.riga).eq('squadra', dataPrima.riga.squadra);
      }
      break;
    }
    case 'trasferimento': {
      // Rollback trasferimento: troppo complesso, richiede conferma manuale
      throw new Error('Il rollback di un trasferimento richiede intervento manuale degli admin. Contatta il team.');
    }
    default:
      throw new Error(`Rollback automatico non disponibile per azione: ${entry.azione}`);
  }

  // Segna il rollback come effettuato
  await supabase.from('audit_log').update({
    rollback_effettuato: true,
    rollback_at: new Date().toISOString(),
    rollback_da: utente,
  }).eq('id', logId);

  // Log del rollback stesso
  await logAzione({
    utente,
    azione: 'admin_generico',
    entita: 'audit_log',
    entitaId: logId,
    squadra: entry.squadra,
    descrizione: `🔄 Rollback di: "${entry.descrizione}"`,
    rollbackPossibile: false,
  });

  return true;
}


// ─── DECISIONE VIVAIO 3 GIORNI (art. 3.4.1) ─────────────────────────────────
const VIVAIO_DECISIONE_GIORNI = 3;

function getMotiviDecisioneVivaio(player = {}) {
  const motivi = [];
  // Usa il valore piu' alto tra contatore vivaio e statistiche reali. Con ??,
  // un vecchio vivaio_presenze=0 avrebbe nascosto partite=1/2 appena importate.
  const presenze = Math.max(
    Number(player.vivaio_presenze || 0),
    Number(player.presenze_voto || 0),
    Number(player.partite || 0)
  );
  // Confronta la quotazione REALE di mercato (aggiornata ad ogni import anche
  // per il vivaio — vedi _importDatabaseCore), non player.quot: quella resta
  // sempre congelata al valore d'ingresso per i giocatori in vivaio, quindi
  // confrontarla con se stessa non avrebbe mai rilevato una crescita.
  const quotAttuale = Number(player.quot_reale ?? player.quot ?? 0);
  const quotIniziale = Number(player.quot_iniziale_vivaio ?? player.quot ?? 0);
  const aumento = quotAttuale - quotIniziale;
  if (presenze >= 2) motivi.push(`${presenze} presenze a voto`);
  if (quotIniziale > 0 && aumento >= 2) motivi.push(`quotazione +${parseFloat(aumento.toFixed(2))}`);
  return motivi;
}

function addDays(date, days) {
  const d = new Date(date);
  d.setDate(d.getDate() + days);
  return d;
}

async function richiediDecisioneVivaio(player, now = new Date(), { forzaNuovaFinestra = false } = {}) {
  const motivi = getMotiviDecisioneVivaio(player);
  if (!motivi.length) return { richiesta: false };

  // Una NUOVA violazione deve sempre concedere 72 ore piene al presidente.
  // In passato eventuali timestamp rimasti valorizzati da una precedente
  // violazione potevano essere riutilizzati: se gia' scaduti, il giocatore
  // veniva svincolato immediatamente al successivo aggiornamento.
  const daEsistente = player.vivaio_decisione_da ? new Date(player.vivaio_decisione_da) : null;
  const scadenzaEsistente = player.vivaio_decisione_scadenza ? new Date(player.vivaio_decisione_scadenza) : null;
  const finestraEsistenteValida = Boolean(
    daEsistente && scadenzaEsistente &&
    Number.isFinite(daEsistente.getTime()) && Number.isFinite(scadenzaEsistente.getTime()) &&
    scadenzaEsistente.getTime() > daEsistente.getTime()
  );

  const nuovaFinestra = forzaNuovaFinestra || !player.vivaio_decisione_richiesta || !finestraEsistenteValida;
  const update = {
    vivaio_decisione_richiesta: true,
    vivaio_motivo_decisione: motivi.join(' e '),
  };
  if (nuovaFinestra) {
    update.vivaio_decisione_da = now.toISOString();
    update.vivaio_decisione_scadenza = addDays(now, VIVAIO_DECISIONE_GIORNI).toISOString();
  }

  const { error } = await supabase.from('rosa').update(update).eq('id', player.id);
  if (error) throw error;
  return { richiesta: true, motivi, nuovaFinestra };
}

async function azzeraDecisioneVivaio(playerId) {
  const { error } = await supabase.from('rosa').update({
    vivaio_decisione_richiesta: false,
    vivaio_decisione_da: null,
    vivaio_decisione_scadenza: null,
    vivaio_motivo_decisione: null,
  }).eq('id', playerId);
  if (error) throw error;
}

async function svincolaVivaioAutomatico(player, motivo = 'Scadenza scelta vivaio superata') {
  const squadra = player.squadra;
  // Come un normale svincolo: il giocatore deve tornare disponibile tra gli
  // svincolati, non sparire del tutto dal database.
  await upsertSvincolatoSafe({
    nome: player.nome,
    ruolo: player.ruolo,
    anni: player.anni || 0,
    quot: player.quot || 0,
    stip: player.stip || 0,
    clausola: parseFloat(((player.quot || 0) * 1.75).toFixed(2)),
    fuori_lista: player.fuori_lista || false,
    squadra_serie_a: player.squadra_serie_a || null,
    partite: player.partite || 0,
    media_voto: player.media_voto || 0,
    media_fantavoto: player.media_fantavoto || 0,
    gol: player.gol || 0,
    assist: player.assist || 0,
    ammonizioni: player.ammonizioni || 0,
    espulsioni: player.espulsioni || 0,
    autogol: player.autogol || 0,
    rigori_parati: player.rigori_parati || 0,
    rigori_segnati: player.rigori_segnati || 0,
    rigori_sbagliati: player.rigori_sbagliati || 0,
    gol_subiti: player.gol_subiti || 0,
  }, stagioneDaData(new Date()));
  await supabase.from('rosa').delete().eq('id', player.id);
  await logAuditVivaio(
    squadra,
    'rosa_rimuovi',
    `Vivaio: svincolato automaticamente ${player.nome} (costo 0) — ${motivo}`,
    { giocatore: player, automatico: true }
  );
}

export async function processaDecisioniVivaio(squadra = null, { consentiSvincoloAutomatico = false } = {}) {
  let query = supabase.from('rosa').select('*').eq('in_vivaio', true);
  if (squadra) query = query.eq('squadra', squadra);
  const { data, error } = await query;
  if (error) throw error;

  const now = new Date();
  const results = { richieste: [], scadute: [], svincolati: [], ripulite: [], errori: [] };

  for (const player of data || []) {
    try {
      // IMPORTANTISSIMO: prima si ricalcola la condizione ATTUALE, poi si
      // guarda l'eventuale scadenza. Una vecchia scadenza non deve mai poter
      // svincolare un giocatore se la condizione era rientrata nel frattempo.
      const motivi = getMotiviDecisioneVivaio(player);

      if (!motivi.length) {
        if (player.vivaio_decisione_richiesta || player.vivaio_decisione_da || player.vivaio_decisione_scadenza || player.vivaio_motivo_decisione) {
          await azzeraDecisioneVivaio(player.id);
          results.ripulite.push(player.nome);
        }
        continue;
      }

      const da = player.vivaio_decisione_da ? new Date(player.vivaio_decisione_da) : null;
      const scadenza = player.vivaio_decisione_scadenza ? new Date(player.vivaio_decisione_scadenza) : null;
      const finestraValida = Boolean(
        player.vivaio_decisione_richiesta && da && scadenza &&
        Number.isFinite(da.getTime()) && Number.isFinite(scadenza.getTime()) &&
        scadenza.getTime() > da.getTime()
      );

      if (!finestraValida) {
        // Mancano timestamp coerenti: e' una nuova finestra, mai uno svincolo.
        await richiediDecisioneVivaio(player, now, { forzaNuovaFinestra: true });
        results.richieste.push(player.nome);
        continue;
      }

      const motivo = motivi.join(' e ');
      if (motivo !== player.vivaio_motivo_decisione) {
        await supabase.from('rosa').update({ vivaio_motivo_decisione: motivo }).eq('id', player.id);
      }

      if (scadenza <= now) {
        // Le normali letture della rosa/vivaio NON devono avere side-effect
        // distruttivi. Lo svincolo scaduto e' consentito solo al processo
        // amministrativo esplicito che passa consentiSvincoloAutomatico=true.
        if (consentiSvincoloAutomatico) {
          await svincolaVivaioAutomatico(player, 'mancata decisione entro 3 giorni');
          results.svincolati.push(player.nome);
        } else {
          results.scadute.push(player.nome);
        }
      }
    } catch (e) {
      results.errori.push(`${player?.nome || 'Giocatore'}: ${e.message}`);
    }
  }
  return results;
}

// ─── VIVAIO (art. 3.6) ────────────────────────────────────────────────────────

export async function getVivaio(squadra) {
  try { await runRosaMaintenance(); } catch {}
  const { data, error } = await supabase.from('rosa')
    .select('*').eq('squadra', squadra).eq('in_vivaio', true).order('quot', { ascending: false });
  if (error) return [];
  return data;
}

// Acquista giocatore per il vivaio (da svincolati)
// Validazioni: under-23, quot <= 3, 0 presenze a voto
export async function acquistaVivaio({ squadra, giocatore, bilancioAttuale }) {
  // Validazioni regolamento
  if (giocatore.anni > 23) throw new Error(`${giocatore.nome} ha ${giocatore.anni} anni — il vivaio ammette giocatori fino a 23 anni compresi`);
  if (giocatore.quot > 3) throw new Error(`${giocatore.nome} ha quotazione ${giocatore.quot} — il vivaio ammette solo Q ≤ 3`);
  const presenze = Number(giocatore.presenze_voto ?? giocatore.partite ?? giocatore.vivaio_presenze ?? 0);
  if (presenze > 0) throw new Error(`${giocatore.nome} ha già ${presenze} presenze a voto — per entrare nel vivaio deve averne 0`);

  const now = new Date();
  if (!isVivaioAcquistiAperti(now)) throw new Error('Gli acquisti per il vivaio sono consentiti solo dal 01/09 al 31/05.');
  const oggi = now.toISOString().slice(0, 10);

  // Conta vivaio attuale: art. 3.4 consente massimo 2 giocatori nel vivaio.
  await assertVivaioDopoAggiunta(squadra, giocatore);

  // Costo: normale asta svincolati (gestita esternamente).
  // Inserimento + rimozione dagli svincolati con rollback applicativo: il
  // giocatore non deve mai risultare contemporaneamente in vivaio e libero.
  const { data: inserted, error } = await supabase.from('rosa').insert({
    squadra,
    nome: giocatore.nome,
    ruolo: giocatore.ruolo,
    anni: giocatore.anni,
    quot: giocatore.quot,
    stip: 0, // Non gravano sul SC (art. 3.6.2)
    in_vivaio: true,
    vivaio_presenze: 0,
    quot_iniziale_vivaio: giocatore.quot,
    data_entrata_vivaio: oggi,
    data_acquisto: oggi,
    vivaio_decisione_richiesta: false,
    vivaio_decisione_da: null,
    vivaio_decisione_scadenza: null,
    vivaio_motivo_decisione: null,
  }).select().single();
  if (error) throw error;

  let deleteQuery = supabase.from('svincolati').delete();
  if (giocatore.id !== undefined && giocatore.id !== null) {
    deleteQuery = deleteQuery.eq('id', giocatore.id);
  } else {
    deleteQuery = deleteQuery.eq('stagione', getStagioneQuota(now)).ilike('nome', giocatore.nome.trim());
  }
  const { error: svinErr } = await deleteQuery;
  if (svinErr) {
    // Evita lo stato incoerente "in vivaio + ancora svincolato".
    await supabase.from('rosa').delete().eq('id', inserted.id);
    throw new Error(`Acquisto vivaio annullato: impossibile rimuovere ${giocatore.nome} dagli svincolati (${svinErr.message})`);
  }

  await logAuditVivaio(squadra, 'rosa_aggiungi', `Vivaio: acquistato ${giocatore.nome} (Q${giocatore.quot}, ${giocatore.anni}aa)`, { giocatore_id: inserted.id });
  return inserted;
}

async function logAuditVivaio(squadra, azione, descrizione, dataPrima) {
  try {
    await supabase.from('audit_log').insert({
      utente: 'admin/presidente', squadra_utente: squadra, azione, entita: 'rosa',
      squadra, descrizione, dati_prima: dataPrima, rollback_possibile: false,
    });
  } catch {}
}

// Promuovi giocatore dal vivaio alla rosa normale
export async function promuoviDaVivaio(playerId, squadra) {
  const oggi = new Date().toISOString().slice(0, 10);
  // Controlla slot rosa (max 30 senza vivaio)
  const { count: rosaCount } = await supabase.from('rosa').select('id', { count: 'exact', head: true })
    .eq('squadra', squadra).eq('in_vivaio', false);
  if ((rosaCount || 0) >= 30) throw new Error('Rosa piena (30 giocatori) — libera uno slot prima di promuovere');

  const { data: player } = await supabase.from('rosa').select('*').eq('id', playerId).single();
  if (!player) throw new Error('Giocatore non trovato');

  const { data: rosaAttuale } = await supabase.from('rosa').select('id,anni,stip,squadra_serie_a')
    .eq('squadra', squadra).eq('in_vivaio', false);
  const futuraRosa = [...(rosaAttuale || []), player];
  const futuroTotale = futuraRosa.length;
  const u21 = futuraRosa.filter(p => Number(p.anni || 0) > 0 && Number(p.anni) <= 21).length;
  const u21Richiesti = await _getU21RichiestiConDeroga(squadra, futuroTotale, new Date());
  if (u21 < u21Richiesti) throw new Error(`Promozione non consentita: con ${futuroTotale} giocatori servono almeno ${u21Richiesti} Under-21 (attuali ${u21}).`);

  if (player.squadra_serie_a) {
    const stessaSerieA = futuraRosa.filter(p => p.squadra_serie_a === player.squadra_serie_a).length;
    if (stessaSerieA > 5) throw new Error(`Promozione non consentita: supereresti il limite di 5 giocatori del ${player.squadra_serie_a}.`);
  }

  // Calcola stipendio normale (Q/5) e verifica salary cap base/attivo.
  // Quotazione di rientro in rosa: resta quella con cui era entrato in vivaio
  // (quot_iniziale_vivaio), A MENO CHE nel frattempo la quotazione reale non
  // l'abbia superata — in quel caso sale alla quot_reale attuale (mai il contrario:
  // non scende mai sotto il valore di ingresso).
  const quotPromozione = Math.max(
    Number(player.quot_iniziale_vivaio ?? player.quot ?? 0),
    Number(player.quot_reale ?? player.quot ?? 0)
  );
  const stipNormale = parseFloat((quotPromozione / 5).toFixed(2));
  const scGiocatori = (rosaAttuale || []).reduce((sum, p) => sum + Number(p.stip || 0), 0) + stipNormale;
  const { data: sqCap } = await supabase.from('squadre').select('sc_bonus_obiettivi').eq('name', squadra).single();
  const cap = 75 + await _getSalaryCapInvestimenti(squadra, getStagioneQuota(new Date())) + Number(sqCap?.sc_bonus_obiettivi || 0);
  if (scGiocatori > cap) throw new Error(`Promozione non consentita: salary cap ${scGiocatori.toFixed(2)}M su ${cap.toFixed(2)}M.`);

  await supabase.from('rosa').update({
    in_vivaio: false,
    vivaio_promosso: true,
    quot: quotPromozione,
    stip: stipNormale,
    stip_originale: stipNormale,
    anni_contratto: 1,
    data_acquisto: oggi,
    vivaio_decisione_richiesta: false,
    vivaio_decisione_da: null,
    vivaio_decisione_scadenza: null,
    vivaio_motivo_decisione: null,
  }).eq('id', playerId);

  await logAuditVivaio(squadra, 'rosa_modifica', `Vivaio → Rosa: promosso ${player.nome} (Q${quotPromozione}, stipendio ora ${stipNormale}M)`, { giocatore: player });
}

// Svincola giocatore dal vivaio (costo 0, art. 3.6.1)
export async function svincolaVivaio(playerId, squadra) {
  const { data: player } = await supabase.from('rosa').select('*').eq('id', playerId).single();
  if (!player) throw new Error('Giocatore non trovato');
  // Come un normale svincolo: torna disponibile tra gli svincolati, non sparisce.
  await upsertSvincolatoSafe({
    nome: player.nome,
    ruolo: player.ruolo,
    anni: player.anni || 0,
    quot: player.quot || 0,
    stip: player.stip || 0,
    clausola: parseFloat(((player.quot || 0) * 1.75).toFixed(2)),
    fuori_lista: player.fuori_lista || false,
    squadra_serie_a: player.squadra_serie_a || null,
    partite: player.partite || 0,
    media_voto: player.media_voto || 0,
    media_fantavoto: player.media_fantavoto || 0,
    gol: player.gol || 0,
    assist: player.assist || 0,
    ammonizioni: player.ammonizioni || 0,
    espulsioni: player.espulsioni || 0,
    autogol: player.autogol || 0,
    rigori_parati: player.rigori_parati || 0,
    rigori_segnati: player.rigori_segnati || 0,
    rigori_sbagliati: player.rigori_sbagliati || 0,
    gol_subiti: player.gol_subiti || 0,
  }, stagioneDaData(new Date()));
  await supabase.from('rosa').delete().eq('id', playerId);
  await logAuditVivaio(squadra, 'rosa_rimuovi', `Vivaio: svincolato ${player.nome} (costo 0)`, { giocatore: player });
  try { await aggiornaFantaSquadraListone(player.nome, null); }
  catch (e) { console.warn('Sync listone dopo svincolo vivaio fallita:', e.message); }
}

// Aggiorna presenze vivaio (chiamato dall'admin dopo ogni giornata)
export async function aggiornaPresenzeVivaio(playerId, nuovePresenze) {
  const { error } = await supabase.from('rosa').update({ vivaio_presenze: nuovePresenze }).eq('id', playerId);
  if (error) throw error;
  const { data: player } = await supabase.from('rosa').select('*').eq('id', playerId).single();
  if (player?.in_vivaio) await processaDecisioniVivaio(player.squadra);
}

// Paga costo vivaio 4M annuali (art. 3.6.3)
export async function pagaCostoVivaio(squadra, bilancioAttuale) {
  const COSTO = 4;
  const oggi = new Date().toISOString().slice(0, 10);
  if (bilancioAttuale < COSTO) throw new Error(`Bilancio insufficiente: servono ${COSTO}M`);
  const nuovoBilancio = parseFloat((bilancioAttuale - COSTO).toFixed(2));
  await supabase.from('squadre').update({ bilancio: nuovoBilancio, vivaio_pagato: true, vivaio_stagione_pagata: getStagioneQuota(new Date()), vivaio_pagato_il: oggi }).eq('name', squadra);
  await supabase.from('movimenti').insert({ squadra, descrizione: 'Costo mantenimento vivaio (annuale)', uscita: COSTO, data: oggi });
  return nuovoBilancio;
}

// Applica il pagamento del costo vivaio (4M) a tutte le squadre che non l'hanno ancora
// pagato per la stagione corrente. Salta le squadre già in regola (art. 3.6.3).
export async function applicaCostoVivaioATutti(opts = {}) {
  const stagione = opts.stagione || getStagioneQuota(new Date());
  const { data: squadre, error } = await supabase.from('squadre').select('name, bilancio, vivaio_pagato, vivaio_stagione_pagata');
  if (error) throw error;
  if (!squadre?.length) return [];
  const results = [];
  for (const sq of squadre) {
    const giaPagato = sq.vivaio_stagione_pagata === stagione || (sq.vivaio_pagato && !sq.vivaio_stagione_pagata);
    if (giaPagato) { results.push({ squadra: sq.name, skip: true }); continue; }
    try {
      await pagaCostoVivaio(sq.name, sq.bilancio || 0);
      results.push({ squadra: sq.name, ok: true });
    } catch(e) {
      results.push({ squadra: sq.name, ok: false, error: e.message });
    }
  }
  return results;
}

// Giocatori svincolati idonei per il vivaio (under-23, Q <= 3)
// NB: il requisito "0 presenze a voto" va verificato manualmente sulla piattaforma fantacalcio
// poiché il dato delle presenze non è disponibile nella lista svincolati statica
export function filtraVivaioCandidati(freeAgents) {
  return freeAgents.filter(p => p.anni > 0 && p.anni <= 23 && p.quot <= 3);
}
// ─── SVINCOLATI DB (art. 3.6, sostituisce FREE_AGENTS statico) ───────────────

export async function getSvincolatiDB(stagione = getStagioneQuota(), { throwOnError = false } = {}) {
  const { data, error } = await supabase
    .from('svincolati')
    .select('*')
    .eq('stagione', stagione)
    .order('quot', { ascending: false });
  if (error && throwOnError) throw error;
  if (error) return [];
  return data;
}

// Scrive un giocatore in "svincolati" SENZA fare affidamento su un vincolo di
// unicità (nome,stagione) lato database — su Supabase quel vincolo può mancare,
// nel qual caso .upsert({onConflict:...}) non evita affatto i doppioni e ogni
// import ripetuto crea una nuova riga con ID diverso per lo stesso giocatore.
// Cerchiamo quindi prima la riga esistente per nome (case-insensitive) e
// stagione: se c'è, la aggiorniamo per id; altrimenti inseriamo una riga nuova.
async function upsertSvincolatoSafe(payload, stagione) {
  const nome = (payload.nome || '').toString().trim();
  const { data: existing, error: findErr } = await supabase
    .from('svincolati')
    .select('id')
    .eq('stagione', stagione)
    .ilike('nome', nome)
    .limit(1);
  if (findErr) throw findErr;
  const row = { ...payload, nome, stagione, updated_at: new Date().toISOString() };
  if (existing && existing[0]) {
    const { error } = await supabase.from('svincolati').update(row).eq('id', existing[0].id);
    if (error) throw error;
    return { id: existing[0].id, created: false };
  }
  const { data: inserted, error } = await supabase.from('svincolati').insert(row).select('id').single();
  if (error) throw error;
  return { id: inserted.id, created: true };
}

export async function upsertSvincolato(player, stagione = getStagioneQuota()) {
  await upsertSvincolatoSafe(player, stagione);
}

export async function updateSvincolatoStats(id, stats) {
  const { error } = await supabase.from('svincolati')
    .update({ ...stats, updated_at: new Date().toISOString() })
    .eq('id', id);
  if (error) throw error;
}

export async function deleteSvincolato(id) {
  const { error } = await supabase.from('svincolati').delete().eq('id', id);
  if (error) throw error;
}

// Import da array Excel/XLSX — upsert massivo
export async function importSvincolatiDaArray(rows, stagione = getStagioneQuota()) {
  const mapped = rows.map(r => ({
    nome: (r.nome || r.Nome || '').toString().trim(),
    ruolo: r.ruolo || r.Ruolo || '',
    anni: Number(r.anni || r.Anni || 0),
    quot: Number(r.quot || r.Quotazione || r.Q || 0),
    stip: Number(r.stip || r.Stipendio || 0) || parseFloat(((Number(r.quot || r.Q || 0)) / 5).toFixed(2)),
    clausola: Number(r.clausola || r.Clausola || 0) || parseFloat(((Number(r.quot || r.Q || 0)) * 1.75).toFixed(2)),
    fuori_lista: Boolean(r.fuori_lista || r['Fuori Lista'] || false),
    squadra_serie_a: r.squadra_serie_a || r['Squadra SA'] || r.Squadra || null,
    partite: Number(r.partite || r.Partite || r.Pv || 0),
    media_voto: Number(r.media_voto || r['Media Voto'] || r.Mv || 0),
    media_fantavoto: Number(r.media_fantavoto || r['Media Fantavoto'] || r.Mfv || 0),
    gol: Number(r.gol || r.Gol || r.G || 0),
    assist: Number(r.assist || r.Assist || r.A || 0),
    ammonizioni: Number(r.ammonizioni || r.Amm || 0),
    espulsioni: Number(r.espulsioni || r.Esp || 0),
    autogol: Number(r.autogol || r.Aut || 0),
    rigori_parati: Number(r.rigori_parati || r.Rp || 0),
    rigori_segnati: Number(r.rigori_segnati || r.Rs || 0),
    rigori_sbagliati: Number(r.rigori_sbagliati || r.Rsb || 0),
    gol_subiti: Number(r.gol_subiti || r.Gs || 0),
  })).filter(r => r.nome && r.ruolo);

  // Un giocatore alla volta tramite upsertSvincolatoSafe (select by nome+stagione,
  // poi update per id o insert): evita i doppioni con ID diverso che il semplice
  // .upsert({onConflict:'nome,stagione'}) non preveniva quando quel vincolo di
  // unicità non esiste davvero sul database.
  const BATCH = 20;
  for (let i = 0; i < mapped.length; i += BATCH) {
    await Promise.all(mapped.slice(i, i + BATCH).map(r => upsertSvincolatoSafe(r, stagione)));
  }
  return mapped.length;
}

// Filtra candidati vivaio dal DB (under-23, Q<=3, partite=0)
// Ora funziona correttamente perché gli svincolati hanno le stats reali
export function filtraVivaioCandidatiDB(svincolati) {
  return svincolati.filter(p =>
    p.anni > 0 && p.anni <= 23 &&
    p.quot <= 3 &&
    (p.partite === 0 || p.partite === null || p.partite === undefined)
  );
}

// ─── AGGIORNAMENTO STIPENDI 01/01 (art. 4.5) ─────────────────────────────────

// Il confronto usa la quotazione reale aggiornata e quella in vigore in rosa.
// Le parità sul confine dei cinque posti restano da risolvere dal presidente.
function _selezionaTop5ConPareggi(candidatiOrdinati, postiTotali = 5) {
  if (!candidatiOrdinati.length || postiTotali === 0) return { garantiti: [], inSospeso: [], postiLiberi: 0 };
  if (candidatiOrdinati.length <= postiTotali) return { garantiti: candidatiOrdinati, inSospeso: [], postiLiberi: 0 };
  const sogliaDelta = Math.abs(candidatiOrdinati[postiTotali - 1].delta);
  const garantiti = candidatiOrdinati.filter(p => Math.abs(p.delta) > sogliaDelta);
  const alPareggio = candidatiOrdinati.filter(p => Math.abs(p.delta) === sogliaDelta);
  const postiLiberi = postiTotali - garantiti.length;
  if (alPareggio.length <= postiLiberi) return { garantiti: [...garantiti, ...alPareggio], inSospeso: [], postiLiberi: 0 };
  return { garantiti, inSospeso: alPareggio, postiLiberi };
}

export async function calcolaTop5Aggiornamenti(squadra, stagione = getStagioneQuota(), { throwOnError = false } = {}) {
  const { data: rosa, error: erroreRosa } = await supabase
    .from('rosa')
    .select('id, nome, anni, ruolo, quot, quot_reale, stip, anni_contratto, clausola, rinnovo_ribasso, da_cedere')
    .eq('squadra', squadra)
    .eq('in_vivaio', false);
  if (erroreRosa && throwOnError) throw erroreRosa;

  if (!rosa?.length) return calcolaGraduatorieStipendi([]);

  // Chi ha già una decisione registrata questa stagione non va riproposto.
  const { data: decisi, error: erroreDecisioni } = await supabase.from('decisioni_top5')
    .select('giocatore_id, tipo').eq('squadra', squadra).eq('stagione', stagione);
  if (erroreDecisioni && throwOnError) throw erroreDecisioni;
  return calcolaGraduatorieStipendi(rosa, decisi || []);
}

export function calcolaGraduatorieStipendi(rosa, decisioni = []) {
  const idDecisi = { rialzo: new Set(), ribasso: new Set() };
  for (const d of decisioni) idDecisi[d.tipo]?.add(String(d.giocatore_id));

  const conDelta = rosa
    .filter(p => p.quot_reale != null && Number(p.quot_reale) !== Number(p.quot))
    .map(p => ({
      ...p,
      delta: parseFloat((Number(p.quot_reale) - Number(p.quot)).toFixed(2)),
      stipNuovo: _calcolaStipCorretto(p.quot_reale, p.anni_contratto, p.anni),
    }));

  const isU21 = p => Number(p.anni || 0) > 0 && Number(p.anni || 0) <= 21;

  // L'età limita la scelta del ribasso, non la graduatoria per quotazione.
  const candidatiRialzo = conDelta
    .filter(p => p.delta > 0 && !idDecisi.rialzo.has(String(p.id)))
    .sort((a, b) => b.delta - a.delta);
  const candidatiRibasso = conDelta
    .filter(p => p.delta < 0 && !idDecisi.ribasso.has(String(p.id)))
    .sort((a, b) => a.delta - b.delta)
    .map(p => ({ ...p, ribassoConsentito: !isU21(p), obbligoCessione: p.anni >= 22 && p.anni <= 30 }));

  const { garantiti: rialzi, inSospeso: rialziInSospeso, postiLiberi: postiRialziLiberi } = _selezionaTop5ConPareggi(candidatiRialzo, Math.max(0, 5 - idDecisi.rialzo.size));
  const { garantiti: ribassi, inSospeso: ribassiInSospeso, postiLiberi: postiRibassiLiberi } = _selezionaTop5ConPareggi(candidatiRibasso, Math.max(0, 5 - idDecisi.ribasso.size));

  return { rialzi, ribassi, rialziInSospeso, ribassiInSospeso, postiRialziLiberi, postiRibassiLiberi };
}

// Applica il rialzo obbligatorio 01/01: quotazione, stipendio e clausola
// salgono al valore reale di mercato (quot_reale).
export async function applicaTop5Rialzo(playerId, squadra, stagione = getStagioneQuota()) {
  const oggi = new Date().toISOString().slice(0, 10);
  const p = await verificaSceltaTop5(playerId, squadra, stagione, 'rialzo');
  const nuovaQuot = Number(p.quot_reale);
  // Lo stipendio segue la nuova quotazione ma mantiene il moltiplicatore
  // dell'anno di contratto attuale (art. 4.8), non solo la base Q/5.
  const nuovoStip = _calcolaStipCorretto(nuovaQuot, p.anni_contratto, p.anni);
  const nuovaClausola = await _calcolaClausolaPerSquadra(squadra, nuovaQuot);

  const { data: aggiornato, error: erroreRosa } = await supabase.from('rosa').update({
    quot: nuovaQuot,
    quot_precedente: p.quot,
    stip: nuovoStip,
    stip_originale: nuovoStip,
    clausola: nuovaClausola,
  }).eq('id', playerId).eq('squadra', squadra).eq('quot', p.quot).eq('quot_reale', nuovaQuot)
    .select('id').maybeSingle();
  if (erroreRosa) throw erroreRosa;
  if (!aggiornato) throw new Error('La rosa o la quotazione sono cambiate. Aggiorna la lista e riprova.');

  const { error: erroreStorico } = await supabase.from('aggiornamenti_stipendi').upsert({
    squadra, giocatore_id: playerId, nome: p.nome,
    quot_prima: p.quot, quot_dopo: nuovaQuot,
    delta: parseFloat((nuovaQuot - Number(p.quot)).toFixed(2)),
    tipo: 'rialzo', rinnovo_effettuato: true,
    nuovo_stip: nuovoStip, data_aggiornamento: oggi, stagione,
  }, { onConflict: 'stagione,giocatore_id' });
  if (erroreStorico) throw erroreStorico;

  const { error: erroreDecisione } = await supabase.from('decisioni_top5').upsert({
    squadra, giocatore_id: playerId, stagione, tipo: 'rialzo', esito: 'applicato', data: oggi,
  }, { onConflict: 'giocatore_id,stagione,tipo' });

  if (erroreDecisione) throw erroreDecisione;
  return { nuovaQuot, nuovoStip, nuovaClausola };
}

export const TERMINE_CESSIONE_RIBASSO = "entro il calcio d’inizio della prima partita della stagione successiva";

// Applica (o rifiuta) il ribasso opzionale 01/01 (entro 05/01 alle 20:00).
// Se il presidente riduce: quotazione, stipendio e clausola scendono al valore
// reale di mercato (esattamente come il rialzo), e per 22-30 anni scatta
// l'obbligo di cessione (da_cedere). Se NON riduce: nulla cambia (quotazione
// resta quella vecchia) — si registra solo la decisione per non riproporla.
// Gli Under 21 possono apparire in graduatoria ma non possono essere ridotti.
export async function applicaTop5Ribasso(playerId, squadra, ridurre, stagione = getStagioneQuota()) {
  const p = await verificaSceltaTop5(playerId, squadra, stagione, 'ribasso', ridurre);

  const oggi = new Date().toISOString().slice(0, 10);

  if (!ridurre) {
    const { error } = await supabase.from('decisioni_top5').upsert({
      squadra, giocatore_id: playerId, stagione, tipo: 'ribasso', esito: 'rifiutato', data: oggi,
    }, { onConflict: 'giocatore_id,stagione,tipo' });
    if (error) throw error;
    return { ridotto: false };
  }

  const nuovaQuot = Number(p.quot_reale);
  // Lo stipendio segue la nuova quotazione ma mantiene il moltiplicatore
  // dell'anno di contratto attuale (art. 4.8), non solo la base Q/5.
  const nuovoStip = _calcolaStipCorretto(nuovaQuot, p.anni_contratto, p.anni);
  const nuovaClausola = await _calcolaClausolaPerSquadra(squadra, nuovaQuot);
  const deveCedere = p.obbligoCessione;

  const { data: aggiornato, error: erroreRosa } = await supabase.from('rosa').update({
    quot: nuovaQuot,
    quot_precedente: p.quot,
    stip: nuovoStip,
    clausola: nuovaClausola,
    rinnovo_ribasso: true,
    da_cedere: deveCedere,
    data_rinnovo_ribasso: oggi,
  }).eq('id', playerId).eq('squadra', squadra).eq('quot', p.quot).eq('quot_reale', nuovaQuot)
    .select('id').maybeSingle();
  if (erroreRosa) throw erroreRosa;
  if (!aggiornato) throw new Error('La rosa o la quotazione sono cambiate. Aggiorna la lista e riprova.');

  const { error: erroreStorico } = await supabase.from('aggiornamenti_stipendi').upsert({
    squadra, giocatore_id: playerId, nome: p.nome,
    quot_prima: p.quot, quot_dopo: nuovaQuot,
    delta: parseFloat((nuovaQuot - Number(p.quot)).toFixed(2)),
    tipo: 'ribasso', rinnovo_effettuato: true,
    nuovo_stip: nuovoStip, data_aggiornamento: oggi, stagione,
    note: deveCedere ? `Da cedere o svincolare ${TERMINE_CESSIONE_RIBASSO}` : '31 anni o più, nessun obbligo',
  }, { onConflict: 'stagione,giocatore_id' });
  if (erroreStorico) throw erroreStorico;

  const { error: erroreDecisione } = await supabase.from('decisioni_top5').upsert({
    squadra, giocatore_id: playerId, stagione, tipo: 'ribasso', esito: 'applicato', data: oggi,
  }, { onConflict: 'giocatore_id,stagione,tipo' });

  if (erroreDecisione) throw erroreDecisione;
  return { ridotto: true, nuovaQuot, nuovoStip, deveCedere };
}

function dateAggiornamentoStipendi(stagione) {
  const anno = _stagioneStartFromLabel(stagione) + 1;
  return {
    apertura: new Date(`${anno}-01-01T08:00:00+01:00`),
    fineRibassi: new Date(`${anno}-01-05T20:00:00+01:00`),
    dicembre: `${anno - 1}-12`,
    gennaio: `${anno}-01`,
  };
}

export function isFinestraRibasso(data = new Date(), stagione = getStagioneQuota(data)) {
  const { apertura, fineRibassi } = dateAggiornamentoStipendi(stagione);
  return data >= apertura && data < fineRibassi;
}

export async function getStatoAggiornamentoStipendi(squadra, stagione = getStagioneQuota(), data = new Date()) {
  const { apertura, dicembre, gennaio } = dateAggiornamentoStipendi(stagione);
  const raggiuntaApertura = data >= apertura;
  if (!raggiuntaApertura) return { raggiuntaApertura, aperto: false };

  const movimenti = await getMovimenti(squadra, { dataMin: `${dicembre}-01` });
  const stipendi = (movimenti || []).some(m =>
    isPagamentoStipendiDescrizione(m.descrizione) && (
      m.data?.startsWith(dicembre) ||
      (m.data?.startsWith(gennaio) &&
        (m.descrizione?.includes(dicembre) || /dicembre/i.test(m.descrizione || '')))
    )
  );
  const stadio = (movimenti || []).some(m => m.data?.startsWith(gennaio) && isEntrateStadioDescrizione(m.descrizione));
  return { raggiuntaApertura, stipendi, stadio, aperto: stipendi && stadio };
}

async function verificaSceltaTop5(playerId, squadra, stagione, tipo, applica = true) {
  if (tipo === 'ribasso' && !isFinestraRibasso(new Date(), stagione)) {
    throw new Error('I ribassi si scelgono dal 1° gennaio alle 08:00 al 5 gennaio alle 20:00, ora italiana.');
  }
  const stato = await getStatoAggiornamentoStipendi(squadra, stagione);
  if (!stato.aperto) throw new Error('Attendiamo le 08:00 del 1° gennaio, il pagamento degli stipendi di dicembre e l’accredito dei ricavi dello stadio.');

  const dati = await calcolaTop5Aggiornamenti(squadra, stagione, { throwOnError: true });
  const opzioni = tipo === 'rialzo' ? [...dati.rialzi, ...dati.rialziInSospeso] :
    [...dati.ribassi, ...(applica ? dati.ribassiInSospeso : [])];
  const giocatore = opzioni.find(p => String(p.id) === String(playerId));
  if (!giocatore) throw new Error('Il giocatore non rientra più nelle scelte disponibili. Aggiorna la lista.');
  if (tipo === 'ribasso' && !giocatore.ribassoConsentito) {
    throw new Error('Il ribasso non è consentito per gli Under 21.');
  }
  return giocatore;
}

// Carica storico aggiornamenti per una squadra
export async function getAggiornamenti(squadra, stagione = getStagioneQuota()) {
  const { data } = await supabase.from('aggiornamenti_stipendi')
    .select('*').eq('squadra', squadra).eq('stagione', stagione)
    .order('data_aggiornamento', { ascending: false });
  return data || [];
}

// ─── AGGIORNAMENTO QUOTAZIONI DA EXCEL (art. 4.6/4.7) ────────────────────────
// Aggiorna quot e stip di tutti i giocatori di tutte le rose da un file Excel
// Formato atteso: Nome, Quotazione (o Q), Ruolo (opzionale)
// Restituisce un array di differenze per mostrare l'anteprima

export async function calcolaAnteprimaAggiornamentoQuote(rows) {
  // Fetch tutte le rose
  const { data: tuttiGiocatori } = await supabase.from('rosa').select('id, nome, quot, stip, anni, squadra, ruolo').eq('in_vivaio', false);
  if (!tuttiGiocatori) return [];

  // Mappa nome → nuova quotazione dall'Excel
  const nuoveQuote = {};
  for (const r of rows) {
    const nome = (r.Nome || r.nome || r.NOME || '').trim();
    const quot = parseFloat(r.Quotazione || r.Q || r.quot || r.QUOTAZIONE || 0);
    if (nome && quot > 0) nuoveQuote[nome] = quot;
  }

  // Calcola differenze
  const diff = [];
  for (const p of tuttiGiocatori) {
    const nuovaQuot = nuoveQuote[p.nome];
    if (nuovaQuot === undefined) continue; // non presente nell'Excel
    const vecchiaQuot = Number(p.quot);
    const delta = parseFloat((nuovaQuot - vecchiaQuot).toFixed(2));
    const nuovoStip = parseFloat((nuovaQuot / 5).toFixed(2));
    diff.push({
      id: p.id,
      nome: p.nome,
      squadra: p.squadra,
      ruolo: p.ruolo,
      anni: p.anni,
      quotPrima: vecchiaQuot,
      quotDopo: nuovaQuot,
      delta,
      stipPrima: Number(p.stip),
      stipDopo: nuovoStip,
    });
  }
  return diff.sort((a, b) => Math.abs(b.delta) - Math.abs(a.delta));
}

export async function applicaAggiornamentoQuote(diff, tipo = '01/06') {
  // Aggiorna ogni giocatore in batch
  const oggi = new Date().toISOString().slice(0, 10);
  // Una sola query per tutte le squadre con Clausola Segreta, non una per
  // ogni giocatore del ciclo sotto (vedi getSquadreConClausolaSegreta).
  const squadreConClausolaSegreta = await getSquadreConClausolaSegreta();
  let aggiornati = 0;
  for (const p of diff) {
    const isU21 = p.anni > 0 && p.anni <= 21;
    // Per art. 4.8.1: U21 non hanno mai aumenti contrattuali percentuali
    // Ma la quotazione si aggiorna ugualmente (è la quotazione di mercato)
    await supabase.from('rosa').update({
      quot: p.quotDopo,
      stip: p.stipDopo,
      stip_originale: p.stipDopo,
      clausola: _calcolaClausolaConSet(p.squadra, p.quotDopo, squadreConClausolaSegreta),
      quot_precedente: p.quotPrima, // salva per art. 4.5 (top-5 incrementi/decrementi)
    }).eq('id', p.id);
    aggiornati++;
  }
  // Aggiorna anche la tabella svincolati con le nuove quotazioni
  const svincolatiAggiornati = diff.filter(p => p.squadra === null);
  // (gli svincolati vengono aggiornati separatamente via import nella SvincolatiPage)
  return aggiornati;
}

// ─── FINESTRA CHIAMATE SVINCOLATI (art. 6.3) ─────────────────────────────────

export function getFinestraChiamate() {
  const ora = new Date();
  const giorno = ora.getDay(); // 0=dom, 1=lun, 2=mar, 3=mer, 4=gio, 5=ven, 6=sab
  const oreMin = ora.getHours() * 60 + ora.getMinutes();

  // Infrasettimanale: nessuna asta (gestito manualmente, qui solo info)
  const finestraInteresse =
    (giorno === 2 && oreMin >= 9 * 60) ||   // martedì dalle 9:00
    (giorno === 3 && oreMin < 20 * 60);      // mercoledì prima delle 20:00

  const finestraAltriInteressi =
    (giorno === 3 && oreMin >= 20 * 60) ||   // mercoledì dalle 20:00
    (giorno === 4 && oreMin < 20 * 60);      // giovedì prima delle 20:00

  const giornoAste = giorno === 5; // venerdì

  return {
    aperta: finestraInteresse,
    finestraInteresse,
    finestraAltriInteressi,
    giornoAste,
    messaggio: finestraInteresse
      ? "✅ Finestra aperta — puoi manifestare interesse (fino a mer 20:00)"
      : finestraAltriInteressi
        ? "⏳ Finestra interesse altri presidenti (fino a gio 20:00)"
        : giornoAste
          ? "🏷️ Giorno aste"
          : `Finestra chiusa — riapre martedì alle 9:00`,
    giornoCorrente: ["dom","lun","mar","mer","gio","ven","sab"][giorno],
  };
}

// ─── ASTE SVINCOLATI / VIVAIO (art. 6.3) ─────────────────────────────────────

export async function getAsteSvincolati(filtroStato = null, { throwOnError = false } = {}) {
  let q = supabase.from('aste_svincolati').select('*').order('created_at', { ascending: false });
  if (filtroStato) q = q.eq('stato', filtroStato);
  const { data, error } = await q;
  if (error && throwOnError) throw error;
  return data || [];
}

export async function insertAstaSvincolati(asta) {
  const { data, error } = await supabase.from('aste_svincolati').insert(asta).select().single();
  if (error) throw error;
  return data;
}

export async function updateAstaSvincolati(id, fields) {
  const { error } = await supabase.from('aste_svincolati').update(fields).eq('id', id);
  if (error) throw error;
}

export async function getOfferteAsta(astaId) {
  const { data } = await supabase.from('offerte_asta').select('*')
    .eq('asta_id', astaId).order('importo', { ascending: false });
  return data || [];
}

export async function upsertOffertaAsta(astaId, squadra, importo, perVivaio = false) {
  const { data: asta } = await supabase.from('aste_svincolati')
    .select('stato, quot, scadenza, masterclass_squadra_attiva, masterclass_scadenza_attiva').eq('id', astaId).single();
  if (!asta) throw new Error('Asta non trovata');
  if (asta.stato !== 'raccolta_offerte') throw new Error('Asta chiusa');

  // DS Masterclass: durante la finestra extra di 10 minuti di una squadra,
  // l'asta è congelata per tutte le altre (nessuna può inviare/modificare
  // offerte), ma la squadra attiva può farlo anche oltre la scadenza normale.
  const ora = new Date();
  const finestraMasterclassMia = asta.masterclass_squadra_attiva === squadra
    && asta.masterclass_scadenza_attiva && ora <= new Date(asta.masterclass_scadenza_attiva);
  if (!finestraMasterclassMia) {
    if (asta.masterclass_squadra_attiva) throw new Error('Asta congelata: in corso un utilizzo del DS Masterclass da parte di un altro presidente.');
    if (ora > new Date(asta.scadenza)) throw new Error('Scadenza offerte superata');
  }
  const minOfferta = parseFloat((Number(asta.quot) * 0.75).toFixed(2));
  const offerta = parseFloat(Number(importo || 0).toFixed(2));
  // Tolleranza per errori di arrotondamento in virgola mobile (come già fatto
  // per il controllo del bilancio subito sotto): senza margine, un presidente
  // che digita ESATTAMENTE il minimo poteva vedersi rifiutare l'offerta per
  // colpa di un residuo tipo 6.749999999999999 invece di 6.75.
  if (offerta < minOfferta - 0.0001) throw new Error(`Offerta minima: ${minOfferta}M (¾ quotazione)`);

  // Art. 6.4: non è mai possibile offrire più della liquidità disponibile.
  const { data: sq } = await supabase.from('squadre').select('bilancio').eq('name', squadra).single();
  const bilancio = Number(sq?.bilancio || 0);
  if (offerta > bilancio + 0.0001) {
    throw new Error(`Offerta non valida: ${squadra} ha ${bilancio.toFixed(2)}M disponibili, quindi non può offrire ${offerta.toFixed(2)}M.`);
  }

  const { data, error } = await supabase.from('offerte_asta')
    .upsert({ asta_id: astaId, squadra, importo: offerta, per_vivaio: perVivaio, assente: false },
             { onConflict: 'asta_id,squadra' })
    .select().single();
  if (error) throw error;
  return data;
}

// ─── DS MASTERCLASS ───────────────────────────────────────────────────────────
// Attivazione silenziosa: nessuno (né gli altri presidenti né gli admin) deve
// sapere che è stata usata finché non scade il termine per le offerte — a quel
// punto checkScadenzeAste (vedi _avanzaMasterclass) la elabora automaticamente:
// congela l'asta, rivela in privato al presidente l'offerta più alta del
// momento, gli concede 10 minuti extra, e avvisa il canale pubblico.
// Se più presidenti la attivano sulla stessa asta, vengono elaborati uno alla
// volta nell'ordine in cui si erano dichiarati interessati al giocatore (non
// nell'ordine in cui hanno cliccato il pulsante).
export async function attivaMasterclass(astaId, squadra) {
  const { data: asta } = await supabase.from('aste_svincolati').select('*').eq('id', astaId).single();
  if (!asta) throw new Error('Asta non trovata');
  if (asta.stato !== 'raccolta_offerte') throw new Error('Asta non in fase di raccolta offerte.');
  const ora = new Date();
  if (ora > new Date(asta.scadenza)) throw new Error('Il termine per mandare le offerte è già scaduto.');
  // Utilizzabile SOLO da chi ha chiamato per primo questo giocatore (asta.aperta_da),
  // non da un semplice interessato successivo.
  if (asta.aperta_da !== squadra) throw new Error('Puoi usare il DS Masterclass solo sui giocatori che hai chiamato tu.');

  const { data: chiamate } = await supabase.from('chiamate')
    .select('squadra, created_at').eq('giocatore', asta.giocatore).order('created_at', { ascending: true });
  const ordineInteresse = (chiamate || []).map(c => c.squadra);
  if (ordineInteresse.length <= 1) throw new Error('Nessun utilizzo possibile: sei l\'unico interessato a questo giocatore.');
  const ordine = ordineInteresse.indexOf(squadra);
  if (ordine < 0) throw new Error('Non risulti tra gli interessati a questo giocatore.');

  const { data: gia } = await supabase.from('masterclass_richieste')
    .select('id').eq('asta_id', astaId).eq('squadra', squadra).maybeSingle();
  if (gia) throw new Error('Hai già utilizzato il DS Masterclass per questa asta.');

  // Filtrato per stagione corrente, come fa già getInvestimenti (usato in UI
  // per mostrare "X/2 rimasti"): senza questo filtro, una squadra che ha
  // comprato DS Masterclass anche in una stagione passata rischiava di far
  // leggere qui la riga sbagliata (es. una vecchia già esaurita), risultando
  // in "esauriti" anche con utilizzi realmente ancora disponibili.
  const { data: investimentiDS } = await supabase.from('investimenti')
    .select('*').eq('squadra', squadra).eq('nome', 'DS Masterclass').eq('stagione', getStagioneQuota(ora));
  const inv = investimentiDS?.[0];
  if (!inv) throw new Error('Non hai il DS Masterclass attivo.');
  const usati = Number(inv.dati?.utilizzi_masterclass || 0);
  if (usati >= 2) throw new Error('Utilizzi DS Masterclass esauriti (2/2).');

  // Prima la richiesta vera e propria, POI il contatore: se l'insert
  // fallisse (rete, retry, errore transitorio) col contatore incrementato
  // per primo, l'utilizzo restava "consumato" senza che nessuna richiesta
  // fosse mai stata registrata — orfano, invisibile, non recuperabile dal
  // presidente (visto in produzione: contatore a 2/2 con zero richieste
  // reali per nessuna asta).
  const { error } = await supabase.from('masterclass_richieste').insert({
    asta_id: astaId, squadra, investimento_id: inv.id, ordine_interesse: ordine,
  });
  if (error) throw error;

  await supabase.from('investimenti').update({
    dati: { ...(inv.dati || {}), utilizzi_masterclass: usati + 1 },
  }).eq('id', inv.id);
  return { ok: true, utilizziRimasti: 2 - (usati + 1) };
}

// Stato della mia eventuale richiesta per questa asta (per la UI: bottone
// "attiva" vs "richiesta inviata, in coda" vs "finestra extra attiva").
export async function getMasterclassRichiesta(astaId, squadra) {
  const { data } = await supabase.from('masterclass_richieste')
    .select('*').eq('asta_id', astaId).eq('squadra', squadra).maybeSingle();
  return data || null;
}

// Elaborazione automatica, chiamata da checkScadenzeAste per ogni asta scaduta
// PRIMA di rivelarla: gestisce l'avanzamento della coda dei Masterclass
// attivati su quell'asta. Ritorna true quando non c'è più nulla da aspettare
// (nessuna richiesta in coda) e si può quindi procedere con rivelaECompletaAsta.
async function _avanzaMasterclass(asta) {
  const ora = new Date();

  // Una finestra extra è già in corso: se non è ancora scaduta, aspetta.
  if (asta.masterclass_squadra_attiva) {
    if (ora < new Date(asta.masterclass_scadenza_attiva)) return false;
    // Scaduta: chiudila prima di valutare la prossima richiesta in coda.
    await supabase.from('aste_svincolati').update({
      masterclass_squadra_attiva: null, masterclass_scadenza_attiva: null,
    }).eq('id', asta.id);
  }

  const { data: prossime } = await supabase.from('masterclass_richieste')
    .select('*').eq('asta_id', asta.id).is('avviato_at', null)
    .order('ordine_interesse', { ascending: true }).limit(1);
  const prossima = prossime?.[0];
  if (!prossima) return true; // nessun Masterclass in coda: pronta per il reveal finale

  // Offerta più alta al momento (avversarie reali, non le auto-bid che
  // vengono generate solo in fase di reveal finale).
  const { data: offerte } = await supabase.from('offerte_asta')
    .select('squadra, importo, assente').eq('asta_id', asta.id);
  const avversarie = (offerte || []).filter(o => o.squadra !== prossima.squadra && !o.assente);
  const maxOfferta = avversarie.length ? Math.max(...avversarie.map(o => Number(o.importo))) : 0;

  const scadenzaExtra = new Date(ora.getTime() + 10 * 60000);
  await supabase.from('aste_svincolati').update({
    masterclass_squadra_attiva: prossima.squadra,
    masterclass_scadenza_attiva: scadenzaExtra.toISOString(),
  }).eq('id', asta.id);
  await supabase.from('masterclass_richieste').update({
    avviato_at: ora.toISOString(), offerta_rivelata: maxOfferta,
  }).eq('id', prossima.id);

  await sendTelegramNotification('ds_masterclass_usato', { giocatore: asta.giocatore, squadra: prossima.squadra });
  await sendTelegramNotification('ds_masterclass_offerte', {
    giocatore: asta.giocatore,
    offertaRivelata: maxOfferta > 0 ? maxOfferta.toFixed(2) : null,
    scadenza: scadenzaExtra.toLocaleTimeString('it-IT', { hour: '2-digit', minute: '2-digit' }),
  }, prossima.squadra);

  return false; // finestra appena avviata: non ancora pronta per il reveal finale
}

// ── calcolaScadenzaAsta (alias per calcolaScadenzaOfferte) ────────────────────
export function calcolaScadenzaAsta(dataPrimaChiamata = new Date()) {
  const scInt = calcolaScadenzaInteresse(dataPrimaChiamata);
  return calcolaScadenzaOfferte(scInt);
}

// Durata di un'asta nella griglia del venerdì: 30 minuti normalmente, ridotta
// a 15 se il giocatore ha un solo interessato (nessuna vera gara tra offerte,
// il prezzo resta comunque fissato a ¾Q — vedi rivelaECompletaAsta), per non
// far attendere inutilmente chi è più indietro in coda.
function _durataAstaMinuti(nInteressati) {
  return nInteressati <= 1 ? 15 : 30;
}

// ── Calcola l'offset in minuti dallo slot base del venerdì per una nuova asta ──
// Le aste del venerdì corrono in sequenza, una dopo l'altra, a partire dallo
// slot base (vedi calcolaScadenzaOfferteAttesa): la prima è sempre allo slot
// base, e ognuna delle successive inizia esattamente dove finisce quella
// prima di lei nella coda e dura 15 o 30 minuti (vedi _durataAstaMinuti) IN
// BASE AI PROPRI interessati — non a quelli di chi la precede. Esempio con 3
// aste, la prima con più interessati, la seconda con un solo interessato:
//   Asta1 → slot base (es. 11:00)               [la sua durata non conta:
//                                                 nulla la precede]
//   Asta2 → base + durata(Asta2) = +15 min       (Asta2 ha 1 solo interessato)
//   Asta3 → base + durata(Asta2) + durata(Asta3) (dipende SOLO da Asta3 stessa)
// Quindi l'offset di un'asta = somma delle durate di TUTTE le aste in coda
// prima di lei, ESCLUSA la primissima della giornata (che parte sempre allo
// slot base, qualunque sia la sua durata) ma INCLUSA lei stessa.
// L'ordine è determinato dall'ORDINE DI CHIAMATA (scadenza_interesse della
// chiamata principale), non dall'ordine in cui le aste vengono create: contare
// semplicemente le aste già create per quel venerdì è fragile, perché se
// un admin crea le aste manualmente in un ordine diverso da quello delle
// chiamate (o se automatico e manuale si mescolano), l'ordine non rispecchia
// più chi ha chiamato per primo. Qui invece si ordinano tutte le chiamate
// principali di quello stesso venerdì per data di chiamata: deterministico e
// indipendente da quando/come viene creata l'asta.
export async function calcolaSlotVenerdì(venerdìUTC, primaria) {
  // Tutte le chiamate la cui scadenza_interesse cade nel giorno (giovedì) che
  // porta a QUESTO venerdì di aste: stessa finestra di 24h usata per calcolare
  // "ven" in creaAstaDaChiamate (scadenzaInteresse + 1 giorno).
  const giornoChiamate = new Date(venerdìUTC);
  giornoChiamate.setUTCDate(giornoChiamate.getUTCDate() - 1);
  giornoChiamate.setUTCHours(0, 0, 0, 0);
  const fineGiornoChiamate = new Date(giornoChiamate);
  fineGiornoChiamate.setUTCHours(23, 59, 59, 999);

  const { data: chiamateStessoVenerdi } = await supabase
    .from('chiamate')
    .select('id, giocatore, scadenza_interesse, created_at')
    .eq('tipo', 'prima')
    .gte('scadenza_interesse', giornoChiamate.toISOString())
    .lte('scadenza_interesse', fineGiornoChiamate.toISOString());

  // Ordine di coda per l'intera giornata (comprende anche primaria, che
  // rientra nella stessa finestra di 24h). scadenza_interesse è quasi sempre
  // IDENTICA per tutte le chiamate della settimana (è fissa al giovedì 20:00
  // per tutti, art. 6.4): usarla da sola come chiave d'ordinamento metterebbe
  // tutte le chiamate pari-merito allo stesso posto. created_at (l'istante
  // reale della chiamata) rompe il pareggio e dà a ognuna il proprio posto
  // progressivo. IMPORTANTE: confrontare come numeri (getTime()), mai come
  // stringhe — il formato timestamp restituito da Postgres
  // ("2026-08-20 20:00:00+02") e quello normalizzato da .toISOString()
  // ("2026-08-20T18:00:00.000Z") rappresentano lo stesso istante ma sono
  // stringhe diverse: un confronto testuale tra i due format non riflette
  // l'ordine cronologico reale, anche quando gli istanti sono identici o
  // addirittura per la stessa identica riga.
  const tutte = [...(chiamateStessoVenerdi || [])];
  if (!tutte.some(c => String(c.id) === String(primaria.id))) tutte.push(primaria);
  tutte.sort((a, b) => {
    const aScad = new Date(a.scadenza_interesse).getTime(), bScad = new Date(b.scadenza_interesse).getTime();
    if (aScad !== bScad) return aScad - bScad;
    const aCreated = new Date(a.created_at).getTime(), bCreated = new Date(b.created_at).getTime();
    if (aCreated !== bCreated) return aCreated - bCreated;
    return String(a.id) < String(b.id) ? -1 : 1;
  });
  const idx = tutte.findIndex(c => String(c.id) === String(primaria.id));
  if (idx <= 0) return 0; // prima della coda: sempre allo slot base

  // Tutte le aste dalla SECONDA (idx 1) fino al target incluso (idx compreso):
  // la primissima della coda non contribuisce mai, la sua durata non conta.
  const daContare = tutte.slice(1, idx + 1);

  // Numero di interessati per ciascun giocatore coinvolto: determina se la SUA
  // asta occupa 15 o 30 minuti nella griglia. Una sola query in batch invece
  // di una per giocatore.
  const giocatoriDaContare = [...new Set(daContare.map(c => c.giocatore))];
  const { data: interessi } = await supabase
    .from('chiamate')
    .select('giocatore')
    .in('giocatore', giocatoriDaContare)
    .in('stato', ['aperta', 'in_asta']);
  const conteggio = {};
  for (const r of interessi || []) conteggio[r.giocatore] = (conteggio[r.giocatore] || 0) + 1;

  return daContare.reduce((somma, c) => somma + _durataAstaMinuti(conteggio[c.giocatore] || 1), 0);
}

// ── Crea asta da chiamate esistenti ──────────────────────────────────────────
// Calcola quando scadrebbe/scade la raccolta offerte per una chiamata
// principale, con la stessa identica logica usata da creaAstaDaChiamate
// (freeze notturno + distacco minimo 30' in modalità libera, slot del
// venerdì in modalità normale). Pura lettura, nessuna scrittura: usata sia
// per creare davvero l'asta sia per mostrarne un'anteprima mentre l'interesse
// è ancora aperto (l'asta non esiste ancora).
export async function calcolaScadenzaOfferteAttesa(primaria) {
  const scadenzaInteresse = new Date(primaria.scadenza_interesse);
  const modalita = primaria.modalita || 'normale';

  if (modalita === 'libero') {
    // Modalità libera: 12h "attive" dalla scadenza interesse (il freeze
    // notturno 00:00-08:00 non conta, come per le aste a discesa), con
    // distanziamento minimo di 30' rispetto a TUTTE le chiamate precedenti
    // (già trasformate in asta oppure ancora in attesa) — vedi
    // _calcolaScadenzaOfferteLiberoConCoda per il perché non basta guardare
    // solo le aste già esistenti.
    return await _calcolaScadenzaOfferteLiberoConCoda(primaria);
  }
  // Sempre: venerdì = giovedì + 1 giorno, slot base 11:00 Italia + 15/30min per
  // ogni chiamata precedente (durata ridotta per chi ha un solo interessato —
  // vedi _durataAstaMinuti/calcolaSlotVenerdì)
  const ven = new Date(scadenzaInteresse);
  ven.setUTCDate(scadenzaInteresse.getUTCDate() + 1);
  ven.setUTCHours(_oraItaliaInUTC(ven, 11), 0, 0, 0);
  const offsetMinuti = await calcolaSlotVenerdì(ven, primaria);
  ven.setUTCMinutes(offsetMinuti);
  return ven;
}

// ── Notifiche admin (Telegram privato) ──────────────────────────────────────
// Per errori di sistema (asta bloccata dal circuit breaker, cron fallito):
// non un singolo team fisso "admin", ma tutti gli utenti con ruolo admin/
// founder in questo momento — ognuno riceve la notifica sul proprio chat
// Telegram privato registrato (stessa tabella telegram_registrations usata
// per le notifiche squadra-specifiche di sempre).
async function _getSquadreAdmin() {
  const { data } = await supabase.from('profiles').select('squadra, ruolo').in('ruolo', ['admin', 'founder']);
  return [...new Set((data || []).map(r => r.squadra).filter(Boolean))];
}
async function _notificaAdmin(type, payload) {
  const squadreAdmin = await _getSquadreAdmin();
  await Promise.all(squadreAdmin.map(squadra => sendTelegramNotification(type, payload, squadra)));
}

// ── Circuit breaker per aste che falliscono ripetutamente ──────────────────
// Un'asta che fallisce sempre allo stesso passo (bug applicativo, dato
// sporco, ecc.) veniva ritentata AD OGNI GIRO sia dal polling client che dal
// cron server — decine di tentativi falliti ogni ora, indefinitamente, finché
// qualcuno non se ne accorgeva e sistemava a mano. Oltre a essere inutile,
// query fallite ripetute per ore hanno contribuito concretamente a esaurire
// il budget di I/O del database durante un incidente reale (11/09/2026).
// Da MAX_TENTATIVI_ASTA fallimenti in poi, l'asta viene ignorata dai cicli
// automatici (non ritentata) finché un admin non la sblocca a mano
// (resettando tentativi_falliti=0, es. dopo aver corretto il bug che la
// bloccava) — una sola notifica quando si raggiunge la soglia, non una ad ogni giro.
const MAX_TENTATIVI_ASTA = 3;
async function _registraFallimentoAsta(astaId, giocatore, erroreMsg, tentativiPrima, notificaFn) {
  const nuovoTentativi = (tentativiPrima || 0) + 1;
  await supabase.from('aste_svincolati').update({
    tentativi_falliti: nuovoTentativi, ultimo_errore: String(erroreMsg || '').slice(0, 500),
  }).eq('id', astaId);
  if (nuovoTentativi === MAX_TENTATIVI_ASTA && notificaFn) {
    await notificaFn(giocatore, erroreMsg);
  }
}

export async function creaAstaDaChiamate(nomeGiocatore) {  // Evita la doppia creazione se checkScadenzeAste parte quasi in contemporanea
  // da due tab/presidenti diversi (race condition): senza questo controllo
  // entrambe le chiamate potevano superare il check "chiamate aperte" prima
  // che una delle due avesse già inserito l'asta, creandone due per lo stesso
  // giocatore. Il messaggio esatto "già esistente" è quello che
  // checkScadenzeAste si aspetta per ignorare l'errore in silenzio.
  const { data: astaEsistente } = await supabase.from('aste_svincolati')
    .select('id').eq('giocatore', nomeGiocatore).eq('stato', 'raccolta_offerte').maybeSingle();
  if (astaEsistente) throw new Error('Asta già esistente per questo giocatore.');

  const { data: chiamate } = await supabase.from('chiamate')
    .select('*').eq('giocatore', nomeGiocatore).eq('stato', 'aperta')
    .order('created_at', { ascending: true });
  if (!chiamate?.length) throw new Error('Nessuna chiamata trovata');

  const primaria = chiamate.find(c => c.tipo === 'prima');
  if (!primaria) throw new Error('Chiamata principale non trovata');

  const scadenzaInteresse = new Date(primaria.scadenza_interesse);
  const modalita = primaria.modalita || 'normale';
  const scadenzaOfferte = await calcolaScadenzaOfferteAttesa(primaria);

  const payload = {
    giocatore: nomeGiocatore,
    ruolo: primaria.ruolo,
    anni: primaria.anni || 0,
    quot: primaria.quot,
    squadra_serie_a: primaria.squadra_serie_a || '',
    per_vivaio: primaria.per_vivaio || false,
    aperta_da: primaria.squadra,
    modalita,
    scadenza_interesse: scadenzaInteresse.toISOString(),
    scadenza: scadenzaOfferte.toISOString(),
    stato: 'raccolta_offerte',
    n_interessati: chiamate.length,
  };
  let { data: asta, error } = await supabase.from('aste_svincolati').insert(payload).select().single();
  if (error && isMissingColumnError(error)) {
    const { modalita: _drop, ...fallbackPayload } = payload;
    ({ data: asta, error } = await supabase.from('aste_svincolati').insert(fallbackPayload).select().single());
  }
  // Backstop a livello DB (indice unico parziale, vedi migrazione SQL): se
  // nonostante il controllo sopra due richieste sono passate quasi in
  // contemporanea, il DB rifiuta il secondo insert — normalizziamo l'errore
  // allo stesso messaggio così checkScadenzeAste lo ignora in silenzio.
  if (error?.code === '23505') throw new Error('Asta già esistente per questo giocatore.');
  if (error) throw error;

  await supabase.from('chiamate')
    .update({ stato: 'in_asta', asta_id: asta.id })
    .eq('giocatore', nomeGiocatore).eq('stato', 'aperta');

  // Notifica privata a OGNI interessato (non sul canale pubblico): è iniziata
  // la fase per mandare le offerte a busta chiusa. Copre sia Telegram sia il
  // centro notifiche in-app (stessa chiamata, vedi sendTelegramNotification).
  const oreResidue = Math.max(1, Math.round((scadenzaOfferte.getTime() - Date.now()) / 3600000));
  await Promise.all((chiamate || []).map(c => sendTelegramNotification('asta_svincolati', {
    giocatore: nomeGiocatore, quotazione: primaria.quot, squadra: primaria.squadra, ore: oreResidue,
  }, c.squadra)));

  return asta;
}

// ── Rivela offerte + trasferimento automatico (unico interess. → Q/2) ─────────
async function verificaRiacquistoConsentito(squadra, giocatore) {
  const storico = await getStagioneSvincoli(squadra);
  const history = Array.isArray(storico?.svincolati_history) ? storico.svincolati_history : [];
  const record = [...history].reverse().find(h => String(h.nome || '').toLowerCase() === String(giocatore || '').toLowerCase());
  if (!record?.riacquistabile_dal) return true;
  const oggi = new Date().toISOString().slice(0, 10);
  if (oggi < record.riacquistabile_dal) {
    throw new Error(`${giocatore} non può essere riacquistato da ${squadra} prima del ${record.riacquistabile_dal} (60 giorni dallo svincolo).`);
  }
  return true;
}

export async function rivelaECompletaAsta(astaId) {
  const { data: asta } = await supabase.from('aste_svincolati')
    .select('*').eq('id', astaId).single();
  if (!asta) throw new Error('Asta non trovata');
  if (asta.per_vivaio && !isVivaioAcquistiAperti()) throw new Error('Le assegnazioni al vivaio sono consentite solo dal 01/09 al 31/05.');

  // Guardia DS Masterclass: non si può rivelare/assegnare (nemmeno a mano da
  // admin) finché c'è una finestra extra ancora attiva o richieste in coda
  // non ancora avviate — altrimenti si scavalcherebbe la sequenza e si
  // spenderebbe prima del previsto rispetto all'ordine di interesse.
  if (asta.masterclass_squadra_attiva && new Date() < new Date(asta.masterclass_scadenza_attiva)) {
    throw new Error('Impossibile rivelare ora: un presidente sta usando il DS Masterclass, attendi la sua finestra extra.');
  }
  const { data: masterclassInCoda } = await supabase.from('masterclass_richieste')
    .select('id').eq('asta_id', astaId).is('avviato_at', null).limit(1);
  if (masterclassInCoda?.length) {
    throw new Error('Impossibile rivelare ora: ci sono utilizzi del DS Masterclass ancora in coda per questa asta.');
  }

  // Lock atomico: nelle notti con tante aste in scadenza, più tab/presidenti
  // aperti contemporaneamente facevano scattare checkScadenzeAste quasi nello
  // stesso istante, ed entrambe le esecuzioni superavano i controlli sopra
  // prima che una delle due avesse già segnato l'asta come assegnata —
  // risultato: il giocatore veniva inserito due volte in rosa (e il bilancio
  // scalato due volte). Questo update riesce per una sola esecuzione: le
  // altre lo trovano già "preso in carico" e si fermano subito.
  const { data: lockRows, error: lockErr } = await supabase.from('aste_svincolati')
    .update({ elaborazione_lock: new Date().toISOString() })
    .eq('id', astaId).eq('stato', 'raccolta_offerte').is('elaborazione_lock', null)
    .select('id');
  // Se la colonna non esiste ancora (migrazione non applicata) o l'update
  // fallisce per un altro motivo, non blocchiamo: si procede senza lock,
  // come si faceva prima (nessuna regressione), solo senza la protezione
  // extra dalla doppia esecuzione.
  const lockDisponibile = !lockErr;
  if (lockDisponibile && !lockRows?.length) {
    throw new Error('Asta già in elaborazione da un altro processo (o già completata).');
  }

  try {

  // Ordine interesse dal timestamp chiamate
  const { data: chiamate } = await supabase.from('chiamate')
    .select('squadra, created_at').eq('giocatore', asta.giocatore)
    .order('created_at', { ascending: true });
  const ordineInteresse = (chiamate || []).map(c => c.squadra);

  let vincitore, prezzoFinale, tutteOfferte = [];

  if (ordineInteresse.length <= 1) {
    // Unico interessato: nessuna vera competizione, quindi niente raccolta
    // offerte — il prezzo resta fissato a ¾Q come sempre. L'asta viene
    // comunque creata e messa in coda come tutte le altre (rispetta l'ordine
    // di chiamata e il distanziamento minimo tra le scadenze): a differenziarla
    // dalle altre è solo che qui il prezzo non dipende da nessuna offerta.
    vincitore = ordineInteresse[0] || asta.aperta_da;
    if (!vincitore) throw new Error('Nessun interessato trovato per questa asta.');
    prezzoFinale = parseFloat((Number(asta.quot || 0) * 0.75).toFixed(2));
  } else {
    // Offerte presenti
    const { data: offerteEsistenti } = await supabase.from('offerte_asta')
      .select('*').eq('asta_id', astaId);
    const squadreConOfferta = new Set((offerteEsistenti || []).map(o => o.squadra));

    // Offerta automatica per assenti: di norma pari alla quotazione;
    // resta però valido il limite massimo della liquidità disponibile (art. 6.4).
    const minOffertaAsta = parseFloat((Number(asta.quot || 0) * 0.75).toFixed(2));
    for (const sq of ordineInteresse) {
      if (!squadreConOfferta.has(sq)) {
        const { data: squadraOfferente } = await supabase.from('squadre')
          .select('bilancio').eq('name', sq).single();
        const bilancioDisp = Number(squadraOfferente?.bilancio || 0);
        const offertaAutomatica = parseFloat(Math.min(Number(asta.quot || 0), bilancioDisp).toFixed(2));

        // Se non ha liquidità nemmeno per la base d'asta, resta registrato come assente
        // ma non può essere considerato valido per l'aggiudicazione.
        if (offertaAutomatica >= minOffertaAsta) {
          await supabase.from('offerte_asta').upsert({
            asta_id: astaId, squadra: sq,
            importo: offertaAutomatica,
            per_vivaio: asta.per_vivaio, assente: true,
          }, { onConflict: 'asta_id,squadra' });
        }
      }
    }

    // Tutte le offerte ordinate. Ricontrolliamo la liquidità al momento della rivelazione:
    // un'offerta rimasta superiore al bilancio disponibile non può vincere.
    const { data: offerteRaw } = await supabase.from('offerte_asta')
      .select('*').eq('asta_id', astaId).order('importo', { ascending: false });
    for (const off of (offerteRaw || [])) {
      const { data: sq } = await supabase.from('squadre').select('bilancio').eq('name', off.squadra).single();
      if (Number(off.importo || 0) <= Number(sq?.bilancio || 0) + 0.0001) tutteOfferte.push(off);
    }
    if (!tutteOfferte.length) {
      // Più interessati, ma nessuno ha liquidità sufficiente nemmeno per la
      // base d'asta (¾Q): come per l'unico interessato, il giocatore va
      // comunque assegnato invece di far fallire l'asta — al primo che si
      // era interessato, al prezzo base, bilancio libero di andare negativo.
      vincitore = ordineInteresse[0];
      if (!vincitore) throw new Error('Nessun interessato trovato per questa asta.');
      prezzoFinale = parseFloat((Number(asta.quot || 0) * 0.75).toFixed(2));
    } else {
      // Vincitore: max importo; parità → prima chiamata
      const maxImporto = Number(tutteOfferte?.[0]?.importo || 0);
      const pareggi = (tutteOfferte || []).filter(o => Number(o.importo) === maxImporto);
      vincitore = pareggi.length === 1
        ? pareggi[0].squadra
        : ordineInteresse.find(sq => pareggi.some(p => p.squadra === sq)) || pareggi[0]?.squadra;
      prezzoFinale = maxImporto;
      if (!vincitore) throw new Error('Nessun offerente');
    }
  }

  await verificaRiacquistoConsentito(vincitore, asta.giocatore);

  // Trasferimento
  const oggi = new Date().toISOString().slice(0, 10);
  const stip  = parseFloat((Number(asta.quot) / 5).toFixed(2));
  const claus = await _calcolaClausolaPerSquadra(vincitore, Number(asta.quot), new Date());

  if (asta.per_vivaio) {
    await assertVivaioDopoAggiunta(vincitore, { nome: asta.giocatore, anni: asta.anni, quot: asta.quot, presenze_voto: asta.presenze_voto || 0 });
  } else {
    await assertRosaDopoAggiunta(vincitore, { nome: asta.giocatore, ruolo: asta.ruolo, anni: asta.anni, quot: asta.quot, squadra_serie_a: asta.squadra_serie_a, in_vivaio: false });
  }

  // Finalizzazione atomica lato database: inserimento in rosa/vivaio, rimozione
  // dagli svincolati, addebito, movimento, eliminazione chiamate e chiusura asta
  // avvengono nella STESSA transazione. Se una singola operazione fallisce,
  // PostgreSQL annulla tutto: niente doppioni o aste "mezze completate" dopo retry.
  const { data: finalizzazione, error: finalizzaErr } = await supabase.rpc('finalizza_asta_svincolati_atomic', {
    p_asta_id: astaId,
    p_vincitore: vincitore,
    p_prezzo: prezzoFinale,
    p_stip: stip,
    p_clausola: claus,
    p_oggi: oggi,
    p_ultima_sessione: stagioneDaData(new Date()),
  });
  if (finalizzaErr) throw new Error(`Finalizzazione asta fallita per ${asta.giocatore}: ${finalizzaErr.message}`);

  // Il Listone e la lista desideri sono effetti secondari: partono solo DOPO
  // che la transazione DB principale è stata completata con successo.
  try { await aggiornaFantaSquadraListone(asta.giocatore, vincitore); }
  catch (e) { console.warn('Sync listone dopo asta svincolati fallita:', e.message); }

  await notificaListaDesideri(asta.giocatore, vincitore, `è stato acquistato da ${vincitore} agli svincolati`);

  // Notifica Telegram: centralizzata qui così parte SEMPRE, sia che il reveal
  // avvenga in automatico (checkScadenzeAste, ogni 3 minuti) sia che lo
  // scateni un admin a mano — prima solo il secondo caso notificava.
  // Canale pubblico: risultato completo con l'elenco di tutte le offerte
  // ricevute. Privato: solo l'esito secco (vinta/persa) a chi era coinvolto.
  const altreOfferte = (tutteOfferte || []).filter(o => o.squadra !== vincitore);
  const elencoAltri = altreOfferte.length
    ? altreOfferte.map(o => `${o.squadra}: ${Number(o.importo).toFixed(2)}M${o.assente ? ' (auto)' : ''}`).join('\n')
    : null;
  await sendTelegramNotification('asta_svincolati_conclusa', {
    giocatore: asta.giocatore, vincitore, prezzo: prezzoFinale.toFixed(2), elencoAltri,
  });
  await sendTelegramNotification('asta_vinta', { giocatore: asta.giocatore, importo: prezzoFinale.toFixed(2) }, vincitore);
  for (const perdente of ordineInteresse.filter(sq => sq !== vincitore)) {
    await sendTelegramNotification('asta_persa', { giocatore: asta.giocatore, vincitore, importo: prezzoFinale.toFixed(2) }, perdente);
  }

  return { vincitore, prezzoFinale, offerte: tutteOfferte };
  } catch (e) {
    // Se qualcosa fallisce dopo aver preso il lock (es. "nessuna offerta
    // valida", riacquisto non consentito, ecc.) rilascialo: altrimenti
    // l'asta resterebbe bloccata per sempre e nessun ciclo successivo
    // potrebbe più riprovare.
    if (lockDisponibile) {
      await supabase.from('aste_svincolati').update({ elaborazione_lock: null })
        .eq('id', astaId).eq('stato', 'raccolta_offerte');
    }
    throw e;
  }
}

// (La vecchia completaUnicoInteressato — assegnazione istantanea per unico
// interessato, che saltava del tutto la coda e la scadenza a 12h/venerdì —
// è stata rimossa: ora anche l'unico interessato passa da un'asta vera,
// creata e messa in coda come tutte le altre, per rispettare sempre l'ordine
// di chiamata. Il prezzo resta comunque fissato a ¾Q, vedi rivelaECompletaAsta.)

// ── Check automatico: processa chiamate e aste scadute ───────────────────────
export async function checkScadenzeAste() {
  const ora = new Date();
  const oraISO = ora.toISOString();
  const risultati = [];

  // Sblocco lock orfani (vedi stesso meccanismo nel cron server-side,
  // cron_check_aste.ts): se una scheda con questa pagina aperta viene chiusa
  // o ricaricata a metà rivelazione, elaborazione_lock resta impostato per
  // sempre e nessuno può più rivelare quell'asta finché qualcuno non se ne
  // accorge e lo sblocca a mano. Un lock più vecchio di 60s è quasi certamente
  // orfano (una rivelazione reale non dovrebbe mai impiegarci così tanto).
  const lockScadutoPrima = new Date(ora.getTime() - 60000).toISOString();
  await supabase.from('aste_svincolati')
    .update({ elaborazione_lock: null })
    .eq('stato', 'raccolta_offerte').lt('elaborazione_lock', lockScadutoPrima);

  // 1. Chiamate con scadenza_interesse scaduta → crea SEMPRE l'asta, anche con
  // un solo interessato (il prezzo resta comunque fissato a ¾Q, vedi
  // rivelaECompletaAsta). Prima un unico interessato veniva assegnato
  // all'istante, saltando la coda: questo rompeva l'ordine di chiamata e il
  // distanziamento minimo tra le scadenze per tutti quelli dopo di lui.
  // Ordine di elaborazione = ordine di scadenza (quindi di chiamata): niente
  // di arbitrario, la prima chiamata in ordine di tempo viene sempre gestita
  // prima delle successive.
  const { data: chiamateScadute } = await supabase.from('chiamate')
    .select('giocatore, quot, per_vivaio, scadenza_interesse, squadra, tipo')
    .eq('stato', 'aperta').eq('tipo', 'prima').lte('scadenza_interesse', oraISO)
    .order('scadenza_interesse', { ascending: true });

  for (const c of chiamateScadute || []) {
    try {
      const asta = await creaAstaDaChiamate(c.giocatore);
      risultati.push({ tipo: 'asta_creata', giocatore: c.giocatore, astaId: asta.id });
    } catch(e) {
      if (!e.message.includes('già esistente')) {
        risultati.push({ tipo: 'errore', giocatore: c.giocatore, error: e.message });
      }
    }
  }

  // 1.5. Aste ancora in raccolta offerte ma che scadono entro 1 ora → avvisa
  // (una sola volta, vedi flag promemoria_1h_inviato) chi non ha ancora
  // mandato un'offerta: prima si notificava solo all'apertura, ma per aste
  // lunghe (giorni) i presidenti se ne dimenticano.
  const traUnOra = new Date(ora.getTime() + 60 * 60000).toISOString();
  const { data: asteInScadenza } = await supabase.from('aste_svincolati')
    .select('id, giocatore, quot, scadenza, promemoria_1h_inviato')
    .eq('stato', 'raccolta_offerte').gt('scadenza', oraISO).lte('scadenza', traUnOra);

  for (const a of asteInScadenza || []) {
    if (a.promemoria_1h_inviato) continue;
    try {
      const [{ data: chiamate }, { data: offerte }] = await Promise.all([
        supabase.from('chiamate').select('squadra').eq('asta_id', a.id),
        supabase.from('offerte_asta').select('squadra').eq('asta_id', a.id),
      ]);
      const giaOfferto = new Set((offerte || []).map(o => o.squadra));
      const daAvvisare = [...new Set((chiamate || []).map(c => c.squadra))].filter(s => !giaOfferto.has(s));
      await Promise.all(daAvvisare.map(squadra => sendTelegramNotification('asta_svincolati_promemoria', {
        giocatore: a.giocatore, quotazione: a.quot,
      }, squadra)));
      const { error: updErr } = await supabase.from('aste_svincolati')
        .update({ promemoria_1h_inviato: true }).eq('id', a.id);
      if (updErr && !isMissingColumnError(updErr)) throw updErr;
      risultati.push({ tipo: 'promemoria_inviato', giocatore: a.giocatore, squadre: daAvvisare });
    } catch(e) {
      if (!isMissingColumnError(e)) risultati.push({ tipo: 'errore', giocatore: a.giocatore, error: e.message });
    }
  }

  // 2. Aste con scadenza offerte scaduta → rivela e completa
  // Stesso principio: elaborate in ordine di scadenza (= ordine di chiamata
  // originale), non nell'ordine arbitrario in cui il database le restituisce.
  // Importante per il bilancio: se una squadra vince più aste scadute insieme,
  // ora "spende" prima su quella chiamata per prima, in modo prevedibile.
  // Esclude le aste già bloccate dal circuit breaker (vedi
  // _registraFallimentoAsta) — non vengono ritentate automaticamente oltre
  // MAX_TENTATIVI_ASTA fallimenti consecutivi.
  const { data: asteScadute } = await supabase.from('aste_svincolati')
    .select('*').eq('stato', 'raccolta_offerte').lte('scadenza', oraISO)
    .or(`tentativi_falliti.is.null,tentativi_falliti.lt.${MAX_TENTATIVI_ASTA}`)
    .order('scadenza', { ascending: true });

  for (const a of asteScadute || []) {
    try {
      // Se qualcuno ha attivato il DS Masterclass su questa asta, l'asta resta
      // "raccolta_offerte" oltre la scadenza finché la coda di attivazioni non
      // si esaurisce (vedi _avanzaMasterclass): finché non è pronta, questo
      // ciclo la rivede a ogni giro senza rivelarla.
      const pronta = await _avanzaMasterclass(a);
      if (!pronta) { risultati.push({ tipo: 'masterclass_in_corso', giocatore: a.giocatore }); continue; }
      const r = await rivelaECompletaAsta(a.id);
      risultati.push({ tipo: 'asta_completata', giocatore: a.giocatore, ...r });
    } catch(e) {
      risultati.push({ tipo: 'errore', id: a.id, error: e.message });
      await _registraFallimentoAsta(a.id, a.giocatore, e.message, a.tentativi_falliti, async (giocatore, err) => {
        await _notificaAdmin('asta_bloccata_admin', { giocatore, errore: err });
      });
    }
  }

  return risultati;
}

// Alias backward-compat
export const checkAsteScadute = checkScadenzeAste;
export const rivelaAsta = rivelaECompletaAsta;
export const confermaTrasferimentoAsta = async () => true;

export function subscribeAsteSvincolati(callback) {
  if (REALTIME_SAFE_MODE) return disabledRealtimeChannel('astesvincolati');
  return supabase.channel('aste-svincolati-all')
    .on('postgres_changes', { event: '*', schema: 'public', table: 'aste_svincolati' }, callback)
    .on('postgres_changes', { event: '*', schema: 'public', table: 'offerte_asta' }, callback)
    .subscribe();
}

// ─── LISTONE (database 2 — tutti i giocatori) ────────────────────────────────

export async function getListone({ throwOnError = false } = {}) {
  // Colonne effettivamente usate dal Listone (evita di scaricare gol_subiti,
  // rigori_calciati, autogol, numero, updated_at per ~650 righe ad ogni caricamento).
  const { data, error } = await supabase
    .from('listone')
    .select('id, nome, ruolo, anni, squadra_serie_a, fanta_squadra, quot, salario, clausola, fuori_lista, partite_voto, media_voto, media_fantavoto, gol_fatti, assist, ammonizioni, espulsioni, rigori_parati, rigori_segnati, rigori_sbagliati')
    .order('quot', { ascending: false });
  if (error && throwOnError) throw error;
  if (error) return [];
  return data;
}

// quot_reale vive solo sulla tabella rosa (aggiornata per-squadra dopo trattative/interessi),
// non sul listone globale: per mostrarla nel comparatore giocatori (che pesca dal listone,
// quindi include anche gli svincolati che non hanno mai una quot_reale) serve una query separata,
// per nome, solo per i giocatori effettivamente rostrati.
export async function getQuotRealeByNomi(nomi) {
  if (!nomi?.length) return {};
  const { data, error } = await supabase.from('rosa').select('nome, quot_reale').in('nome', nomi);
  if (error) return {};
  const map = {};
  for (const r of data || []) map[r.nome] = r.quot_reale;
  return map;
}

export async function getListoneBySquadra(fantaSquadra) {
  const { data, error } = await supabase.from('listone').select('*').eq('fanta_squadra', fantaSquadra).order('ruolo');
  if (error) return [];
  return data;
}

// Storico delle variazioni di quotazione di un giocatore (tabella
// storico_quotazioni, popolata da importListoneDaExcel ad ogni import in cui
// la quotazione cambia). Usato dal mini-grafico "trend quotazione".
export async function getStoricoQuotazioni(nome) {
  if (!nome) return [];
  const { data, error } = await supabase
    .from('storico_quotazioni')
    .select('quot, registrato_il')
    .ilike('nome', nome.trim())
    .order('registrato_il', { ascending: true });
  if (error) return [];
  return data || [];
}

// Righe del listone con una FantaSquadra assegnata che però non corrisponde a
// nessuna delle squadre canoniche (nomeSquadre): quasi sempre un cambio di
// grafia del nome tra l'Excel e l'app (vedi caso Castro/Finocchiona) che
// altrimenti passa inosservato finché qualcuno non nota lo stemma mancante o
// la rosa non aggiornata. squadreCanoniche va passato dal chiamante (App.jsx,
// dove vive già l'elenco squadre) per non duplicarlo qui.
export async function getConflittiListone(squadreCanoniche) {
  const { data, error } = await supabase
    .from('listone')
    .select('nome, fanta_squadra, squadra_serie_a, quot')
    .not('fanta_squadra', 'is', null);
  if (error) return [];
  const norm = s => (s || '').toString().toLowerCase().replace(/[^a-z0-9]/g, '');
  const canoniciNorm = new Set((squadreCanoniche || []).map(norm));
  return (data || []).filter(r => r.fanta_squadra && !canoniciNorm.has(norm(r.fanta_squadra)));
}

// Importa il listone da un array di righe Excel (usato nella pagina admin)
// Aggiorna SOLO statistiche per giocatori già in rosa; quot/stip/clausola vengono aggiornati solo nel listone
export async function importListoneDaExcel(rows) {
  const mapped = rows
    .filter(r => (r.Nome || r.nome || '').trim())
    .map(r => {
      const nome = (r.Nome || r.nome || '').trim();
      const quot = parseFloat(String(r['QUOT.'] || r.quot || r.Quotazione || 0).replace('€', '').replace(',', '.')) || 0;
      // .toFixed(2) su ENTRAMBI i rami: se "Salario"/"Clausola Rescissoria" arrivano
      // dal file Excel come numero (non stringa), SheetJS può portarsi dietro la
      // precisione doppia grezza della cella (es. 6.800000000000001 invece di 6.8)
      // — senza arrotondare qui quel valore veniva salvato e mostrato così com'è.
      const salario = parseFloat((parseFloat(String(r['Salario'] || r.salario || 0).replace('€', '').replace(',', '.')) || (quot / 5)).toFixed(2));
      const clausola = parseFloat((parseFloat(String(r['Clausola Rescissoria'] || r.clausola || 0).replace('€', '').replace(',', '.')) || (quot * 1.75)).toFixed(2));
      return {
        numero:           Number(r['#'] || r.numero || 0) || null,
        nome,
        fuori_lista:      Boolean(r['Fuori lista'] || r.fuori_lista || false),
        squadra_serie_a:  (r['Sq.'] || r.squadra_serie_a || '').trim() || null,
        anni:             Number(r.Under || r.anni || 0) || null,
        ruolo:            (r['R.MANTRA'] || r.ruolo || '').trim() || null,
        quot,
        salario,
        clausola,
        fanta_squadra:    (r.FantaSquadra || r.fanta_squadra || '').trim() || null,
        partite_voto:     Number(r['Partite a voto'] || r.partite_voto || 0) || 0,
        media_voto:       parseFloat(r['Media Voto'] || r.media_voto || 0) || 0,
        media_fantavoto:  parseFloat(r['Media Fantavoto'] || r.media_fantavoto || 0) || 0,
        gol_fatti:        Number(r['Gol fatti'] || r.gol_fatti || 0) || 0,
        gol_subiti:       Number(r['Gol subiti'] || r.gol_subiti || 0) || 0,
        rigori_parati:    Number(r['Rigori Parati'] || r.rigori_parati || 0) || 0,
        rigori_calciati:  Number(r['Rigori Calciati'] || r.rigori_calciati || 0) || 0,
        rigori_segnati:   Number(r['Rigori Segnati'] || r.rigori_segnati || 0) || 0,
        rigori_sbagliati: Number(r['Rigori Sbagliati'] || r.rigori_sbagliati || 0) || 0,
        assist:           Number(r.Assist || r.assist || 0) || 0,
        ammonizioni:      Number(r.Ammonizioni || r.ammonizioni || 0) || 0,
        espulsioni:       Number(r.Espulsioni || r.espulsioni || 0) || 0,
        autogol:          Number(r.Autogol || r.autogol || 0) || 0,
        updated_at:       new Date().toISOString(),
      };
    });

  // Rileva le variazioni di quotazione PRIMA di sovrascrivere il listone, per
  // poterle registrare in storico_quotazioni (alimenta il grafico "trend
  // quotazione" mostrato nei popup giocatore). Letture in batch da 200 nomi
  // con .in(), non una query per giocatore.
  const quotPrecedenti = {};
  for (let i = 0; i < mapped.length; i += 200) {
    const nomiBatch = mapped.slice(i, i + 200).map(r => r.nome);
    const { data } = await supabase.from('listone').select('nome, quot').in('nome', nomiBatch);
    for (const r of (data || [])) quotPrecedenti[r.nome] = r.quot;
  }
  const oggi = new Date().toISOString().slice(0, 10);
  const nuovoStorico = mapped
    .filter(r => r.quot > 0 && Number(quotPrecedenti[r.nome]) !== Number(r.quot))
    .map(r => ({ nome: r.nome, quot: r.quot, registrato_il: oggi }));

  // Upsert in batch da 100
  for (let i = 0; i < mapped.length; i += 100) {
    const batch = mapped.slice(i, i + 100);
    const { error } = await supabase.from('listone').upsert(batch, { onConflict: 'nome' });
    if (error) throw error;
  }

  // Scrive lo storico quotazioni (best-effort: se la tabella non esiste ancora
  // non deve bloccare l'import del listone).
  try {
    for (let i = 0; i < nuovoStorico.length; i += 200) {
      await supabase.from('storico_quotazioni').insert(nuovoStorico.slice(i, i + 200));
    }
  } catch (e) { console.warn('storico_quotazioni: scrittura fallita (tabella creata?):', e.message); }

  // Aggiorna solo le statistiche dei giocatori in rosa (NON quot/stip/clausola)
  const { data: rosa } = await supabase.from('rosa').select('id, nome').eq('in_vivaio', false);
  for (const p of rosa || []) {
    const riga = mapped.find(r => r.nome.toLowerCase() === p.nome.toLowerCase());
    if (!riga) continue;
    await supabase.from('rosa').update({
      partite:          riga.partite_voto,
      media_voto:       riga.media_voto,
      media_fantavoto:  riga.media_fantavoto,
      gol:              riga.gol_fatti,
      gol_subiti:       riga.gol_subiti,
      rigori_parati:    riga.rigori_parati,
      rigori_segnati:   riga.rigori_segnati,
      rigori_sbagliati: riga.rigori_sbagliati,
      assist:           riga.assist,
      ammonizioni:      riga.ammonizioni,
      espulsioni:       riga.espulsioni,
      autogol:          riga.autogol,
    }).eq('id', p.id);
  }

  // Controlla e aggiorna lo stipendio nei giocatori in rosa prendendo il valore dal listone
  // Solo quando un giocatore è stato trasferito (fanta_squadra aggiornata dall'app)
  // Questo è gestito da aggiornaStipendioDopoTrasferimento()

  // Controlla e paga i bonus clausola non ancora completati (best-effort: se
  // fallisce non deve bloccare l'import, che è la parte critica). Prima questa
  // chiamata esisteva solo in una pagina admin senza alcuna route collegata,
  // quindi in pratica i bonus non venivano mai controllati/pagati.
  try { await checkECompletaBonus(); } catch (e) { console.warn('checkECompletaBonus fallito dopo import listone:', e.message); }

  return mapped.length;
}

// Aggiorna fanta_squadra nel listone quando avviene un trasferimento
export async function aggiornaFantaSquadraListone(nomeGiocatore, nuovaFantaSquadra) {
  const { error } = await supabase.from('listone')
    .update({ fanta_squadra: nuovaFantaSquadra, updated_at: new Date().toISOString() })
    .ilike('nome', nomeGiocatore);
  if (error) console.warn('aggiornaFantaSquadraListone:', error.message);
}

// Ricalcola lo stipendio dalla formula vera (art. 4.8) dopo un trasferimento.
// Non legge più il campo "salario" della tabella listone (fonte separata, mai
// aggiornata con il moltiplicatore dell'anno di contratto): usa sempre quot e
// anni_contratto salvati in rosa, la stessa fonte di verità di tutte le altre
// funzioni che scrivono stip.
export async function aggiornaStipendioDopoTrasferimento(nomeGiocatore, squadraDestinazione) {
  const { data: player } = await supabase.from('rosa').select('id, quot, anni_contratto, anni')
    .eq('squadra', squadraDestinazione).ilike('nome', nomeGiocatore).single();
  if (!player) return null;
  const nuovoStip = _calcolaStipCorretto(player.quot, player.anni_contratto, player.anni);
  await supabase.from('rosa').update({ stip: nuovoStip }).eq('id', player.id);
  return nuovoStip;
}


// --- RIFORMA 2026: le condizioni vanno registrate una volta sola dopo import listone.
export async function verificaRiscattiCondizionati() {
  const { data, error } = await supabase.rpc('riforma_verifica_condizioni');
  if (error) throw new Error(`Controllo riscatti condizionati fallito: ${error.message}`);
  return data || [];
}

export async function getRivenditePattuite() {
  const { data, error } = await supabase.from('riforma_rivendite').select('*');
  if (error) throw error;
  return data || [];
}

// Simulazione iscrizione: tetti rigidi e ribilanciamento a somma esattamente 240M.
// Valori in centesimi, così non compaiono 239.99 o 240.01 da floating point.
export function calcolaPianoIscrizione(squadre, classifica, rosa) {
  if (squadre.length !== 8) throw new Error('Servono esattamente otto squadre');
  const rank = [...classifica].sort((x,y) => Number(y.pt||0)-Number(x.pt||0) || Number(y.pt_totali||0)-Number(x.pt_totali||0));
  const posizione = Object.fromEntries(rank.map((r,i) => [r.squadra,i+1]));
  if (Object.keys(posizione).length !== 8 || squadre.some(s=>!posizione[s.name]))
    throw new Error('Classifica finale incompleta: servono tutte le 8 squadre prima di congelare le quote');
  const valori = Object.fromEntries(squadre.map(s=>[s.name,0]));
  for (const p of rosa) {
    // Per i prestiti conta il proprietario del cartellino, non il ricevente temporaneo.
    const owner = p.in_prestito && p.squadra_originale ? p.squadra_originale : p.squadra;
    if (owner in valori) valori[owner] += Number(p.quot_reale ?? p.quot ?? 0);
  }
  const media = Object.values(valori).reduce((a,b)=>a+b,0)/8;
  if (media<=0) throw new Error('Valore medio rosa nullo: importa prima le quotazioni reali');
  const rows=squadre.map(s=>({squadra:s.name,posizione:posizione[s.name],valoreRosa:Math.round(valori[s.name]*100)/100,
    quotaRaw:30+45*(valori[s.name]/media-1)+1.5*(4.5-posizione[s.name])}));
  // Proiezione al simplesso limitato [15,45], mantenendo per quanto possibile i differenziali.
  // Calcolo deterministico in centesimi: partenza 30M tutti + 12000 centesimi redistribuiti.
  const target=24000, min=1500,max=4500;
  let low=-10000, high=10000;
  for(let j=0;j<90;j++) {
    const mid=(low+high)/2;
    const sum=rows.reduce((sum,r)=>sum+Math.max(min,Math.min(max,Math.round(r.quotaRaw*100+mid))),0);
    if(sum<target)low=mid; else high=mid;
  }
  const quotas=rows.map(r=>Math.max(min,Math.min(max,Math.round(r.quotaRaw*100+high))));
  let delta=target-quotas.reduce((a,b)=>a+b,0);
  let tries=0;
  while(delta!==0 && tries++<1000) {
    for(let i=0;i<quotas.length && delta!==0;i++) {
      if(delta>0 && quotas[i]<max) {quotas[i]++;delta--;}
      else if(delta<0 && quotas[i]>min) {quotas[i]--;delta++;}
    }
  }
  if(delta) throw new Error('Impossibile riequilibrare le quote a 240M');
  return rows.map((r,i)=>({...r,quota:quotas[i]/100}));
}

export async function getAnteprimaPianoIscrizione() {
  const [{data:squadre,error:e1},{data:classifica,error:e2},{data:rosa,error:e3}]=await Promise.all([
    supabase.from('squadre').select('name'),
    supabase.from('classifica').select('squadra,pt,pt_totali'),
    supabase.from('rosa').select('squadra,squadra_originale,in_prestito,quot_reale,quot'),
  ]);
  if(e1||e2||e3) throw e1||e2||e3;
  return calcolaPianoIscrizione(squadre||[],classifica||[],rosa||[]);
}
export async function salvaPianoIscrizione(stagione, quote) {
  const {data,error}=await supabase.rpc('riforma_salva_piano',{p_stagione:stagione,p_quote:quote});
  if(error) throw error;
  return data;
}
export async function applicaPianoIscrizione(stagione) {
  const {data,error}=await supabase.rpc('riforma_applica_piano',{p_stagione:stagione});
  if(error) throw error;
  return data;
}
export async function getPianiIscrizione() {
  const {data,error}=await supabase.from('riforma_piani_iscrizione').select('*').order('stagione',{ascending:false});
  if(error) throw error;
  return data||[];
}

// ─── BONUS TRATTATIVA ────────────────────────────────────────────────────────

export async function getBonusTrattativa(trattativaId) {
  if (!trattativaId) return [];
  const { data, error } = await supabase
    .from('trattative_bonus')
    .select('*')
    .eq('trattativa_id', trattativaId);
  if (error) {
    console.warn('getBonusTrattativa error:', error.message);
    return [];
  }
  return (data || []).sort((a, b) =>
    String(a.created_at || a.id || '').localeCompare(String(b.created_at || b.id || ''))
  );
}

// Come getBonusTrattativa ma per più trattative in una volta sola (1 query invece
// di N): usata dalla pagina Mercato che altrimenti farebbe una query per ogni
// trattativa visibile ad ogni refresh (anche in risposta a un realtime event
// scatenato da un'azione di un altro utente).
export async function getBonusTrattativeBatch(trattativaIds, { throwOnError = false } = {}) {
  const ids = (trattativaIds || []).filter(Boolean);
  if (!ids.length) return {};
  const { data, error } = await supabase
    .from('trattative_bonus')
    .select('*')
    .in('trattativa_id', ids);
  if (error) {
    if (throwOnError) throw error;
    console.warn('getBonusTrattativeBatch error:', error.message);
    return {};
  }
  const byId = {};
  for (const id of ids) byId[id] = [];
  for (const b of (data || [])) {
    (byId[b.trattativa_id] ||= []).push(b);
  }
  for (const id of ids) {
    byId[id].sort((a, b) => String(a.created_at || a.id || '').localeCompare(String(b.created_at || b.id || '')));
  }
  return byId;
}

export async function insertBonusTrattativa(bonus) {
  const { data, error } = await supabase.from('trattative_bonus').insert(bonus).select().single();
  if (error) throw error;
  return data;
}

export async function deleteBonusTrattativa(id) {
  const { error } = await supabase.from('trattative_bonus').delete().eq('id', id);
  if (error) throw error;
}

// Controlla tutti i bonus non completati e li confronta con i dati listone aggiornati.
// Da chiamare dopo ogni importListoneDaExcel.
// Per ogni bonus completato: trasferisce i mln, registra il movimento, segna come completato.
export async function checkECompletaBonus() {
  const oggi = new Date().toISOString().slice(0, 10);
  const risultati = [];

  // Prendi tutti i bonus non completati con la trattativa collegata
  const { data: bonusList } = await supabase
    .from('trattative_bonus')
    .select('*, trattative(id, giocatore, da_squadra, a_squadra, stato)')
    .eq('completato', false)
    // Esclude i bonus già chiusi (decaduti per svincolo/clausola, o liquidati al
    // 50% per rivendita/svincolo estero): hanno data_completamento valorizzata
    // pur restando completato=false, per non essere più rivalutati qui — solo
    // i bonus davvero ancora aperti hanno data_completamento null.
    .is('data_completamento', null);

  if (!bonusList?.length) return risultati;

  for (const bonus of bonusList) {
    const trattativa = bonus.trattative;
    // Considera solo trattative completate o accettate
    if (!trattativa || !['completata', 'accettata', 'clausola_eseguita'].includes(trattativa.stato)) continue;

    // Trova il giocatore nel listone
    const { data: rigaListone } = await supabase.from('listone')
      .select('*').ilike('nome', trattativa.giocatore).single();
    if (!rigaListone) continue;

    // Calcola il valore attuale della statistica
    const valoreAttuale = _getStatListone(rigaListone, bonus.tipo_bonus);
    if (valoreAttuale < bonus.soglia) continue; // non ancora raggiunto

    // Bonus completato — determina chi paga e chi riceve
    // Convenzione: da_squadra = acquirente, a_squadra = cedente.
    const squadraPaga = bonus.direzione === 'acquirente_paga' ? trattativa.da_squadra : trattativa.a_squadra;
    const squadraRiceve = bonus.direzione === 'acquirente_paga' ? trattativa.a_squadra : trattativa.da_squadra;
    const importo = Number(bonus.valore_mln);

    // Aggiorna bilanci
    const { data: sqs } = await supabase.from('squadre').select('name, bilancio').in('name', [squadraPaga, squadraRiceve]);
    const bilPaga   = sqs?.find(s => s.name === squadraPaga)?.bilancio   || 0;
    const bilRiceve = sqs?.find(s => s.name === squadraRiceve)?.bilancio || 0;
    await supabase.from('squadre').update({ bilancio: parseFloat((bilPaga   - importo).toFixed(2)) }).eq('name', squadraPaga);
    await supabase.from('squadre').update({ bilancio: parseFloat((bilRiceve + importo).toFixed(2)) }).eq('name', squadraRiceve);

    // Movimenti (influiscono sul FPF)
    const descBonus = _labelBonus(bonus.tipo_bonus);
    await supabase.from('movimenti').insert([
      { squadra: squadraPaga,   descrizione: `Bonus clausola: ${trattativa.giocatore} — ${descBonus} ≥${bonus.soglia} (pagamento)`,  uscita: importo,  data: oggi },
      { squadra: squadraRiceve, descrizione: `Bonus clausola: ${trattativa.giocatore} — ${descBonus} ≥${bonus.soglia} (incasso)`,    entrata: importo, data: oggi },
    ]);

    // Segna bonus come completato
    await supabase.from('trattative_bonus').update({
      completato: true,
      data_completamento: oggi,
    }).eq('id', bonus.id);

    // Segna come attivate (non le cancelliamo: restano visibili come storico
    // "Attivata" nella pagina Altro di entrambe le squadre coinvolte).
    await supabase.from('clausole').update({ completata: true, attivata: true }).eq('trattativa_bonus_id', bonus.id);

    risultati.push({ bonus: bonus.id, giocatore: trattativa.giocatore, tipo: bonus.tipo_bonus, importo, squadraPaga, squadraRiceve });
  }

  return risultati;
}

function _getStatListone(riga, tipoBounus) {
  switch (tipoBounus) {
    case 'partite_voto':  return Number(riga.partite_voto  || 0);
    case 'gol_fatti':     return Number(riga.gol_fatti     || 0);
    case 'assist':        return Number(riga.assist        || 0);
    case 'bonus_tot':     return Number(riga.gol_fatti || 0) + Number(riga.assist || 0);
    case 'ammonizioni':   return Number(riga.ammonizioni   || 0);
    case 'espulsioni':    return Number(riga.espulsioni    || 0);
    case 'gol_subiti':    return Number(riga.gol_subiti    || 0);
    case 'malus_tot':     return Number(riga.ammonizioni || 0) + Number(riga.espulsioni || 0) + Number(riga.gol_subiti || 0);
    default: return 0;
  }
}

function _labelBonus(tipo) {
  const map = {
    partite_voto: 'Partite a voto',
    gol_fatti: 'Gol fatti',
    assist: 'Assist',
    bonus_tot: 'Bonus (Gol+Assist)',
    ammonizioni: 'Ammonizioni',
    espulsioni: 'Espulsioni',
    gol_subiti: 'Gol subiti',
    malus_tot: 'Malus (Amm+Esp+GS)',
  };
  return map[tipo] || tipo;
}

export function getLabelBonus(tipo) { return _labelBonus(tipo); }

// ─── PENALITÀ AUTOMATICHE MERCATO (art. 5.3) ─────────────────────────────────

// Il server applica le penalità. Qui mostriamo lo stato e la prossima scadenza.
export function calcolaStatoTrattativaMercato(trattativa) {
  const now = Date.now();
  const base = Date.parse(trattativa.updated_at || trattativa.created_at);
  const primaOfferta = Date.parse(trattativa.created_at || trattativa.updated_at);
  const deadline = trattativa.deadline_risposta ? Date.parse(trattativa.deadline_risposta) : base + 86400000;
  const h = (now - deadline) / 3600000 + 24;
  const clausolaAttivabile = !trattativa.opzione_53_scade_at &&
    (Number(trattativa.n_rifiuti || 0) >= 2 || now - primaOfferta >= 48 * 3600000);
  const penaltaMln = trattativa.offerta_spontanea ? 0 : Number(trattativa.penalta_applicata || 0);
  let urgenza = 'ok';
  let messaggio = `Risposta entro ${_fmtH(24-h)}`;
  if (trattativa.offerta_spontanea && h >= 24) messaggio = 'In attesa di risposta';
  else if (h >= 96) { urgenza = 'scaduta'; messaggio = 'Termine di risposta trascorso'; }
  else if (h >= 24) {
    urgenza = h < 48 ? 'warn1' : h < 72 ? 'warn3' : 'warn5';
    messaggio = `Multa registrata: ${penaltaMln}M · prossima scadenza tra ${_fmtH((Math.floor(h / 24) + 1) * 24 - h)}`;
  }
  return { urgenza, penaltaMln, messaggio, clausolaAttivabile, orePassate: h };
}

function _fmtH(h) {
  const minuti = Math.max(0, Math.ceil(h * 60));
  const ore = Math.floor(minuti / 60);
  return ore ? `${ore}h ${minuti % 60}m` : `${minuti}m`;
}

// ─── AGGIORNAMENTO CONTRATTI 01/06 (art. 4.8) ────────────────────────────────
// Incrementa anni_contratto per tutti i giocatori in rosa e applica gli aumenti
// percentuali stipendio. Da chiamare il 01/06 (admin).
// Regole:
//   - U21: nessun aumento percentuale (art. 4.8.1)
//   - Anno 1→2: +10%
//   - Anno 2→3 (rinnovo biennale): +20%  — se non rinnovato: svincolo automatico
//   - Anno 3→4: +10%
//   - Anno 4+: bonus fedeltà -10% (una sola volta)
//   - Prestiti: non vengono aggiornati (anni_contratto non avanza sul prestito)
export async function aggiornaContrattiAnnuali() {
  const oggi = new Date();
  const oggiStr = oggi.toISOString().slice(0, 10);

  const { data: tutti } = await supabase
    .from('rosa')
    .select('*')
    .eq('in_vivaio', false);

  if (!tutti?.length) return { aggiornati: [], svincolati: [] };

  const aggiornati = [];
  const svincolati = [];

  for (const p of tutti) {
    const isU21 = Number(p.anni || 0) > 0 && Number(p.anni || 0) <= 21;
    const ac = Number(p.anni_contratto || 1);
    const stipAttuale = Number(p.stip || 0);

    // Prestiti: il contratto del cartellino continua, ma non cambiamo lo stipendio temporaneo del ricevente.
    if (p.in_prestito) {
      await supabase.from('rosa').update({ anni_contratto: ac + 1 }).eq('id', p.id);
      aggiornati.push({ nome: p.nome, squadra: p.squadra, acPrima: ac, acDopo: ac + 1, prestito: true, percAumento: 0 });
      continue;
    }

    // Fine secondo anno: se non confermato entro il 31/05, svincolo automatico il 01/06.
    if (ac === 2 && !p.rinnovo_confermato) {
      await supabase.from('rosa').delete().eq('id', p.id);
      await supabase.from('svincolati').upsert({
        nome: p.nome, ruolo: p.ruolo, anni: p.anni, quot: p.quot,
        stip: p.stip, clausola: _calcolaClausolaRegolamento(p.quot),
        fuori_lista: p.fuori_lista || false, squadra_serie_a: p.squadra_serie_a,
        stagione: stagioneDaData(oggi), updated_at: new Date().toISOString(),
      }, { onConflict: 'nome,stagione' });
      svincolati.push({ nome: p.nome, squadra: p.squadra, motivo: 'contratto_biennale_non_rinnovato' });
      continue;
    }

    // Gli anni di contratto avanzano sempre, anche per U21 (art. 4.8.1).
    // Gli U21 non subiscono aumenti/riduzioni percentuali finché restano U21.
    // Il nuovo stipendio si ricalcola sempre da zero con la formula vera
    // (quot/5 × moltiplicatore) invece di applicare la percentuale sul valore
    // già salvato: moltiplicare in sequenza (×1.1 poi ×1.2 poi ×0.9) comporrebbe
    // gli aumenti invece di applicarli sulla base, disallineando "stip" dalla
    // formula usata ovunque altrove (salary cap, pagamento stipendi mensile).
    const nuovoStip = _calcolaStipCorretto(p.quot, ac + 1, p.anni);
    const percAumento = stipAttuale > 0 ? Math.round((nuovoStip / stipAttuale - 1) * 1000) / 10 : 0;

    const update = {
      anni_contratto: ac + 1,
      stip: nuovoStip,
      stip_originale: nuovoStip,
      rinnovo_confermato: false,
    };
    if (ac === 3 && !isU21) update.bonus_fedelta_applicato = true;

    await supabase.from('rosa').update(update).eq('id', p.id);

    aggiornati.push({
      nome: p.nome, squadra: p.squadra,
      acPrima: ac, acDopo: ac + 1,
      stipPrima: stipAttuale, stipDopo: nuovoStip,
      percAumento, isU21,
    });
  }

  return { aggiornati, svincolati };
}

const meseRoma = new Intl.DateTimeFormat('it-IT', { timeZone: 'Europe/Rome', month: 'numeric' });

export function finestraRinnoviAperta(data = new Date()) {
  return meseRoma.format(data) === '5';
}

export function finestraSimulazioneStipendi(data = new Date()) {
  return meseRoma.format(data) === '12';
}

// La scelta resta un flag fino all'aggiornamento annuale dei contratti.
export async function confermRinnovoBiennale(playerId, squadra, vuoiRinnovare) {
  if (!finestraRinnoviAperta()) {
    throw new Error('Puoi confermare o annullare il rinnovo dal 1° al 31 maggio (ora italiana).');
  }
  const { data, error } = await supabase.from('rosa')
    .update({ rinnovo_confermato: vuoiRinnovare })
    .eq('id', playerId)
    .eq('squadra', squadra)
    .eq('anni_contratto', 2)
    .eq('in_vivaio', false)
    .or('in_prestito.is.null,in_prestito.eq.false')
    .select('id')
    .maybeSingle();
  if (error) throw error;
  if (!data) throw new Error('Il giocatore non risulta più idoneo al rinnovo in questa rosa. Ricarica la pagina.');
}

// ─── PREMI INDIVIDUALI (art. 12.4-12.5) ──────────────────────────────────────

export async function calcolaPremiIndividuali(stagione = getStagioneQuota()) {
  // Legge tutte le rose e calcola le classifiche individuali
  const { data: squadre } = await supabase.from('squadre').select('name');
  if (!squadre) return null;

  const stats = {};
  for (const sq of squadre) {
    const { data: rosa } = await supabase.from('rosa').select('gol, assist, autogol, ammonizioni, espulsioni, gol_subiti, media_voto, nome, ruolo').eq('squadra', sq.name);
    if (!rosa) continue;
    stats[sq.name] = {
      golSchierati:   rosa.reduce((s,p) => s + (p.gol||0), 0),
      golSubiti:      rosa.reduce((s,p) => s + (p.gol_subiti||0), 0),
      porteInviolate: rosa.filter(p => p.ruolo?.startsWith('Por') && (p.gol_subiti||0) === 0).length,
      ammonizioni:    rosa.reduce((s,p) => s + (p.ammonizioni||0), 0),
      espulsioni:     rosa.reduce((s,p) => s + (p.espulsioni||0), 0),
      migliorMarcatore: Math.max(...rosa.map(p => p.gol||0)),
      migliorAssist:    Math.max(...rosa.map(p => p.assist||0)),
    };
  }

  const entries = Object.entries(stats);
  const maxGol      = Math.max(...entries.map(([,s]) => s.golSchierati));
  const maxGolSub   = Math.max(...entries.map(([,s]) => s.golSubiti));
  const maxPInviol  = Math.max(...entries.map(([,s]) => s.porteInviolate));
  const maxAmm      = Math.max(...entries.map(([,s]) => s.ammonizioni));
  const maxEsp      = Math.max(...entries.map(([,s]) => s.espulsioni));
  const maxMarcator = Math.max(...entries.map(([,s]) => s.migliorMarcatore));
  const maxAssist   = Math.max(...entries.map(([,s]) => s.migliorAssist));

  const premi = [];
  for (const [squadra, s] of entries) {
    let importo = 0;
    const voci = [];
    if (s.golSchierati  === maxGol     ) { importo += 1; voci.push('+1M (primo gol schierati)'); }
    if (s.golSubiti     === maxGolSub  ) { importo += 2; voci.push('+2M (primo gol subiti)'); }
    if (s.porteInviolate=== maxPInviol ) { importo += 1; voci.push('+1M (più porte inviolate)'); }
    if (s.migliorMarcatore===maxMarcator){ importo += 1; voci.push('+1M (miglior marcatore)'); }
    if (s.migliorAssist === maxAssist  ) { importo += 1; voci.push('+1M (miglior assist man)'); }
    if (s.ammonizioni   === maxAmm     ) { importo -= 1; voci.push('-1M (più ammonizioni)'); }
    if (s.espulsioni    === maxEsp     ) { importo -= 1; voci.push('-1M (più espulsioni)'); }
    if (importo !== 0 || voci.length > 0) premi.push({ squadra, importo, voci });
  }
  return premi;
}

// ─── NOTIZIE ──────────────────────────────────────────────────────────────────

export async function getNotizie(stagione = getStagioneQuota(), limit = 50) {
  const { data, error } = await supabase.from('notizie').select('*, commenti_notizie(count)').eq('stagione', stagione).order('pinnata', { ascending: false }).order('created_at', { ascending: false }).limit(limit);
  if (!error && data) data.forEach(n => { n.commenti_count = n.commenti_notizie?.[0]?.count ?? 0; delete n.commenti_notizie; });
  if (error) throw error;
  return data || [];
}
function isMissingColumnError(error) {
  const msg = (error?.message || '').toLowerCase();
  return msg.includes('column') || msg.includes('schema cache') || msg.includes('could not find');
}

export async function insertNotizia({ autore, squadra, categoria, titolo, testo, immagini = [], immaginiThumb = [], stagione = getStagioneQuota() }) {
  const payload = { autore, squadra, categoria, titolo, testo, immagini, immagini_thumb: immaginiThumb, stagione };
  let { data, error } = await supabase.from('notizie').insert(payload).select().single();
  if (error && isMissingColumnError(error)) {
    // La colonna immagini_thumb non esiste ancora (migrazione non eseguita):
    // riprova salvando solo l'immagine full-size, niente si perde.
    const { immagini_thumb, ...fallbackPayload } = payload;
    ({ data, error } = await supabase.from('notizie').insert(fallbackPayload).select().single());
  }
  if (error) throw error;
  return data;
}
export async function updateNotizia(id, fields) {
  const payload = { ...fields, updated_at: new Date().toISOString() };
  let { data, error } = await supabase.from('notizie').update(payload).eq('id', id).select().single();
  if (error && isMissingColumnError(error) && 'immagini_thumb' in payload) {
    const { immagini_thumb, ...fallbackPayload } = payload;
    ({ data, error } = await supabase.from('notizie').update(fallbackPayload).eq('id', id).select().single());
  }
  if (error) throw error;
  return data;
}
export async function deleteNotizia(id) { const { error } = await supabase.from('notizie').delete().eq('id', id); if (error) throw error; }
export async function togglePinnata(id, pinnata) { const { error } = await supabase.from('notizie').update({ pinnata }).eq('id', id); if (error) throw error; }
export async function toggleReaction(id, emoji, username, currentReactions) {
  const reactions = { ...currentReactions };
  if (!reactions[emoji]) reactions[emoji] = [];
  const idx = reactions[emoji].indexOf(username);
  if (idx >= 0) reactions[emoji].splice(idx, 1); else reactions[emoji].push(username);
  const { error } = await supabase.from('notizie').update({ reactions }).eq('id', id);
  if (error) throw error;
  return reactions;
}
// Genera due versioni dell'immagine: una "thumb" leggera per il feed (dove viene
// mostrata comunque piccola dentro una griglia) e una "full" per il visualizzatore
// a schermo intero. Questo evita che ogni utente scarichi l'immagine da 1600px
// solo per vederla renderizzata a ~300px nella griglia del post — la causa
// principale dei picchi di cached egress quando viene pubblicata una notizia con foto.
export async function uploadNotiziaImmagine(file, path) {
  if (!file) throw new Error('Nessun file selezionato');
  const [optimizedFull, optimizedThumb] = await Promise.all([
    compressForUpload(file, 'news'),
    compressForUpload(file, 'news_thumb'),
  ]);
  const requested = ensureWebpPath(path || `notizie/${optimizedFull.name}`);
  const prefix = requested.split('/').slice(0, -1).join('/') || 'notizie';
  const finalPath = uniqueStoragePath(prefix, optimizedFull.name);
  const thumbPath = finalPath.replace(/\.webp$/, '_thumb.webp');

  const { error } = await supabase.storage.from('notizie-immagini').upload(finalPath, optimizedFull, {
    upsert: false,
    contentType: optimizedFull.type || WEBP_MIME,
    cacheControl: '31536000',
  });
  if (error) throw error;

  const { error: thumbError } = await supabase.storage.from('notizie-immagini').upload(thumbPath, optimizedThumb, {
    upsert: false,
    contentType: optimizedThumb.type || WEBP_MIME,
    cacheControl: '31536000',
  });
  if (thumbError) throw thumbError;

  const { data: { publicUrl: full } } = supabase.storage.from('notizie-immagini').getPublicUrl(finalPath);
  const { data: { publicUrl: thumb } } = supabase.storage.from('notizie-immagini').getPublicUrl(thumbPath);
  return { full, thumb };
}
export function subscribeNotizie(callback) { if (REALTIME_SAFE_MODE) return disabledRealtimeChannel('notizie'); return supabase.channel('notizie-feed').on('postgres_changes', { event: '*', schema: 'public', table: 'notizie' }, callback).subscribe(); }
export async function getCommenti(notiziaId) { const { data, error } = await supabase.from('commenti_notizie').select('*').eq('notizia_id', notiziaId).order('created_at', { ascending: true }); if (error) throw error; return data || []; }
export async function insertCommento({ notiziaId, autore, squadra, testo, parentCommentId = null }) { const { data, error } = await supabase.from('commenti_notizie').insert({ notizia_id: notiziaId, autore, squadra, testo, parent_comment_id: parentCommentId }).select().single(); if (error) throw error; return data; }
export async function updateCommento(id, testo) { const { data, error } = await supabase.from('commenti_notizie').update({ testo, updated_at: new Date().toISOString() }).eq('id', id).select().single(); if (error) throw error; return data; }
export async function deleteCommento(id) { const { error } = await supabase.from('commenti_notizie').delete().eq('id', id); if (error) throw error; }
export function subscribeCommenti(notiziaId, callback) { if (REALTIME_SAFE_MODE) return disabledRealtimeChannel('commenti'); return supabase.channel(`commenti-${notiziaId}`).on('postgres_changes', { event: '*', schema: 'public', table: 'commenti_notizie', filter: `notizia_id=eq.${notiziaId}` }, callback).subscribe(); }
// ─── ADMIN CONTROL ROOM — EXTRA BULK OPERATIONS ──────────────────────────────

// Mercato override (stored in impostazioni table)
export async function getMercatoOverride({ throwOnError = false } = {}) {
  const { data, error } = await supabase.from('impostazioni').select('valore').eq('chiave', 'mercato_override').limit(1);
  if (error && throwOnError) throw error;
  return data?.[0]?.valore ?? null; // null=auto, 'aperto', 'chiuso'
}

export async function setMercatoOverride(valore) {
  // valore: null (auto), 'aperto', 'chiuso'
  if (valore === null) {
    await supabase.from('impostazioni').delete().eq('chiave', 'mercato_override');
  } else {
    await supabase.from('impostazioni').upsert({ chiave: 'mercato_override', valore }, { onConflict: 'chiave' });
  }
}

// ─── MODALITÀ MERCATO SVINCOLATI ──────────────────────────────────────────────
// 'chiuso'  → nessuna chiamata/offerta possibile
// 'normale' → comportamento di sempre (chiamate mar-mer, aste il venerdì)
// 'libero'  → chiamabili in ogni momento; 48h per manifestare interesse, poi
//             12h a busta chiusa se c'è più di un interessato (altrimenti va
//             subito all'unico interessato, come nel normale)
// Default 'normale' se non è mai stata impostata (nessuna migrazione richiesta:
// la chiave semplicemente non esiste finché un admin non la cambia).
export async function getModalitaSvincolati({ throwOnError = false } = {}) {
  const { data, error } = await supabase.from('impostazioni').select('valore').eq('chiave', 'modalita_svincolati').limit(1);
  if (error && throwOnError) throw error;
  return data?.[0]?.valore || 'normale';
}

export async function setModalitaSvincolati(valore) {
  // valore: 'chiuso' | 'normale' | 'libero'
  await supabase.from('impostazioni').upsert({ chiave: 'modalita_svincolati', valore }, { onConflict: 'chiave' });
}

// Modalità libera (art. 6.3-bis): 48h fisse dalla chiamata per l'interesse,
// poi 12h fisse a busta chiusa — nessun ancoraggio al calendario settimanale.
// La scadenza viene calcolata e salvata sulla singola chiamata nel momento in
// cui viene effettuata: cambiare questa costante non è mai retroattivo,
// riguarda solo le chiamate fatte da qui in avanti.
export function calcolaScadenzaInteresseLibero(dataChiamata = new Date()) {
  return new Date(new Date(dataChiamata).getTime() + 48 * 60 * 60 * 1000);
}

// Stesso freeze notturno delle aste a discesa (00:00-08:00, ora locale): i
// minuti passati in quella finestra non contano ai fini della scadenza.
const _FREEZE_INIZIO_H = 0;
const _FREEZE_FINE_H = 8;
function _isInFreezeOra(ora) { return ora >= _FREEZE_INIZIO_H && ora < _FREEZE_FINE_H; }

// Calcola una scadenza a "minutiAttivi" minuti di distanza da fromTime,
// saltando interamente la finestra di freeze 00:00-08:00 (se l'intervallo la
// attraversa, quei minuti vengono "recuperati" dopo le 08:00).
function _scadenzaConFreeze(fromTime, minutiAttivi) {
  let rimasti = minutiAttivi;
  let t = new Date(fromTime);
  while (rimasti > 0) {
    const ora = t.getHours();
    if (_isInFreezeOra(ora)) {
      const next08 = new Date(t);
      next08.setHours(_FREEZE_FINE_H, 0, 0, 0);
      if (next08 <= t) next08.setDate(next08.getDate() + 1);
      t = next08;
    } else {
      const mezzanotte = new Date(t);
      mezzanotte.setDate(mezzanotte.getDate() + 1);
      mezzanotte.setHours(_FREEZE_INIZIO_H, 0, 0, 0);
      const minutiFinestra = (mezzanotte.getTime() - t.getTime()) / 60000;
      if (minutiFinestra >= rimasti) {
        t = new Date(t.getTime() + rimasti * 60000);
        rimasti = 0;
      } else {
        rimasti -= minutiFinestra;
        t = mezzanotte;
      }
    }
  }
  return t;
}

export function calcolaScadenzaOfferteLibero(scadenzaInteresse) {
  return _scadenzaConFreeze(scadenzaInteresse, 12 * 60);
}

// Intervallo minimo di 30 minuti tra le scadenze offerte di due aste in
// modalità libera. IMPORTANTE: non basta guardare le aste GIÀ create (tabella
// aste_svincolati) — se più chiamate sono ancora contemporaneamente in attesa
// che scada il loro interesse (nessuna asta esiste ancora per nessuna di
// loro), bisogna simulare l'intera coda delle chiamate con scadenza_interesse
// precedente o uguale a quella data, applicando lo stesso distanziamento che
// verrà realmente usato quando ciascuna, in ordine, diventerà un'asta vera.
// Per le chiamate già trasformate in un'asta reale si usa la sua scadenza
// effettiva (non viene ricalcolata), per le altre si simula.
async function _calcolaScadenzaOfferteLiberoConCoda(primariaTarget) {
  try {
    const { data: coda } = await supabase
      .from('chiamate')
      .select('giocatore, scadenza_interesse, asta_id')
      .eq('tipo', 'prima')
      .eq('modalita', 'libero')
      .lte('scadenza_interesse', primariaTarget.scadenza_interesse)
      .order('scadenza_interesse', { ascending: true });

    let lista = coda || [];
    if (!lista.some(c => c.giocatore === primariaTarget.giocatore)) {
      lista = [...lista, {
        giocatore: primariaTarget.giocatore,
        scadenza_interesse: primariaTarget.scadenza_interesse,
        asta_id: primariaTarget.asta_id || null,
      }].sort((a, b) => new Date(a.scadenza_interesse) - new Date(b.scadenza_interesse));
    }

    // Scadenze reali delle chiamate già convertite in asta, in un'unica query.
    const astaIds = [...new Set(lista.map(c => c.asta_id).filter(Boolean))];
    const scadenzeReali = {};
    if (astaIds.length) {
      const { data: asteReali } = await supabase.from('aste_svincolati').select('id, scadenza').in('id', astaIds);
      for (const a of (asteReali || [])) scadenzeReali[a.id] = new Date(a.scadenza);
    }

    let ultima = null;
    for (const c of lista) {
      let effettiva;
      if (c.asta_id && scadenzeReali[c.asta_id]) {
        effettiva = scadenzeReali[c.asta_id];
      } else {
        const naturale = calcolaScadenzaOfferteLibero(new Date(c.scadenza_interesse));
        // Anche lo spostamento per il distanziamento minimo deve rispettare il
        // freeze notturno: "+30 minuti" da un orario vicino a mezzanotte non
        // può ricadere dentro la finestra 00:00-08:00, va calcolato come 30
        // minuti ATTIVI (esattamente come le 12h iniziali), altrimenti si
        // ottengono scadenze tipo 00:18 o 00:48 dentro il freeze.
        const minimaSuccessiva = ultima ? _scadenzaConFreeze(ultima, 30) : null;
        effettiva = minimaSuccessiva && naturale < minimaSuccessiva ? minimaSuccessiva : naturale;
      }
      if (c.giocatore === primariaTarget.giocatore) return effettiva;
      ultima = effettiva;
    }
    return calcolaScadenzaOfferteLibero(new Date(primariaTarget.scadenza_interesse));
  } catch {
    // Best-effort: se qualche colonna non esiste ancora (migrazione non
    // applicata), non blocchiamo comunque la creazione/anteprima dell'asta.
    return calcolaScadenzaOfferteLibero(new Date(primariaTarget.scadenza_interesse));
  }
}

// Trasferimenti differiti
export async function getTrasferimentiDifferiti() {
  const { data } = await supabase.from('trattative').select('*').eq('stato', 'accettata_differita').order('updated_at', { ascending: false });
  return data || [];
}

// FPF: applica multe a tutte le squadre che hanno sforato
// Art. 7.3/7.3.1: il controllo avviene due volte per stagione sportiva.
// Correzione v11: la penalità viene considerata già applicata solo per lo stesso
// periodo FPF, non per tutta la stagione. Così il controllo 16/02→15/09 e quello
// 16/09→15/02 possono entrambi generare una multa nella stessa stagione.
export async function applicaMulteFPFTutte(stagione = getStagioneQuota()) {
  const sem = getSemestreCorrente();
  const fpfMap = await getFpfTutteSquadre();
  const oggi = new Date().toISOString().slice(0, 10);
  const results = [];
  const periodoKey = `${sem.inizioStr}_${sem.fineStr}`;
  const descrizionePenalita = `FPF ${stagione} — ${sem.label} (${sem.inizioStr} → ${sem.fineStr})`;

  for (const [squadra, netto] of Object.entries(fpfMap)) {
    const { multa, pt, euro } = calcolaFairSpending(netto);
    if (multa === 0) { results.push({ squadra, skip: true, motivo: 'in_regola', periodo: periodoKey }); continue; }

    // Check già applicata per questa squadra, stagione e specifico periodo FPF.
    // Non usiamo solo codice_tipo='fpf' + stagione perché il regolamento prevede due controlli annuali.
    const { data: penGia } = await supabase.from('penalita')
      .select('id')
      .eq('squadra', squadra)
      .eq('codice_tipo', 'fpf')
      .eq('stagione', stagione)
      .eq('applicata', true)
      .ilike('descrizione', `%${periodoKey}%`)
      .limit(1);
    if (penGia?.length) { results.push({ squadra, skip: true, motivo: 'gia_applicata_periodo', periodo: periodoKey }); continue; }

    const { data: sq } = await supabase.from('squadre').select('bilancio').eq('name', squadra).single();
    if (!sq) { results.push({ squadra, skip: true, motivo: 'squadra_not_found', periodo: periodoKey }); continue; }

    const nuovoBilancio = parseFloat((sq.bilancio - multa).toFixed(2));

    await supabase.from('squadre').update({ bilancio: nuovoBilancio }).eq('name', squadra);
    if (pt > 0) {
      const { data: cls } = await supabase.from('classifica').select('pt').eq('squadra', squadra).single();
      if (cls) await supabase.from('classifica').update({ pt: Math.max(0, Number(cls.pt || 0) - pt), updated_at: new Date().toISOString() }).eq('squadra', squadra);
    }
    await supabase.from('movimenti').insert({ squadra, descrizione: `Multa FPF ${stagione} ${periodoKey} (netto: ${netto.toFixed(1)}M)`, uscita: multa, data: oggi });
    // Insert penalita record: descrizione contiene periodoKey per evitare che il primo controllo annuale blocchi il secondo.
    await supabase.from('penalita').insert({ squadra, stagione, codice_tipo: 'fpf', descrizione: `${descrizionePenalita} [${periodoKey}]`, importo: multa, pt_penalita: pt, euro_penalita: euro, applicata: true, data: oggi });

    results.push({ squadra, ok: true, netto, multa, pt, euro, periodo: periodoKey });
  }
  return results;
}

// Premi: distribuisci premi campionato in base alla classifica attuale
export async function applicaPremiCampionato(stagione = getStagioneQuota()) {
  const oggi = new Date().toISOString().slice(0, 10);
  const { data: classifica } = await supabase.from('classifica').select('squadra, pt, pt_totali').order('pt', { ascending: false });
  if (!classifica?.length) throw new Error('Nessuna classifica trovata');

  const results = [];
  for (let i = 0; i < classifica.length; i++) {
    const squadra = classifica[i].squadra;
    const posizione = i + 1;
    const premio = calcolaPremiFinali(posizione);
    if (!premio) { results.push({ squadra, posizione, skip: true }); continue; }

    // Check già assegnato
    const { data: giaAssegnato } = await supabase.from('movimenti').select('id')
      .eq('squadra', squadra).ilike('descrizione', `Premio campionato ${stagione}%`).single();
    if (giaAssegnato) { results.push({ squadra, posizione, skip: true, motivo: 'gia_assegnato' }); continue; }

    const { data: sq } = await supabase.from('squadre').select('bilancio').eq('name', squadra).single();
    const nuovoBilancio = parseFloat(((sq?.bilancio || 0) + premio).toFixed(2));
    await supabase.from('squadre').update({ bilancio: nuovoBilancio }).eq('name', squadra);
    await supabase.from('movimenti').insert({ squadra, descrizione: `Premio campionato ${stagione} (${posizione}° posto)`, entrata: premio, data: oggi });
    results.push({ squadra, posizione, ok: true, premio });
  }
  return results;
}

// ─── TELEGRAM NOTIFICATIONS ──────────────────────────────────────────────────

/**
 * Send a Telegram notification via the Edge Function.
 * type:    notification type key (see Edge Function index.ts for full list)
 * payload: data object for the message template
 * squadra: (optional) target team for private DMs; omit for public-only
 *
 * Never throws — errors are silently swallowed so they don't break app flows.
 */
// Message types reference (built in Edge Function):
// ds_masterclass_offerte — private DM with all rival offers before auction reveal

// Avvisa (Telegram privato + notifica in-app) ogni presidente che ha questo
// giocatore nella propria lista_desideri, quando gli succede qualcosa
// (chiamata dagli svincolati, cambio squadra, messa in lista trasferimenti).
// `escludi` è la squadra (o le squadre) coinvolte nell'evento stesso, che non
// vanno avvisate di una cosa che hanno appena causato/concluso loro stesse.
export async function notificaListaDesideri(giocatore, escludi, messaggio) {
  try {
    const escludiSet = new Set([].concat(escludi).filter(Boolean));
    const { data: rows } = await supabase.from('lista_desideri').select('squadra').eq('giocatore', giocatore);
    const destinatari = [...new Set((rows || []).map(r => r.squadra))].filter(sq => sq && !escludiSet.has(sq));
    for (const squadra of destinatari) {
      await sendTelegramNotification('desiderio_evento', { giocatore, messaggio }, squadra);
    }
  } catch (e) {
    console.warn('Notifica lista desideri fallita:', giocatore, e.message);
  }
}

export async function sendTelegramNotification(type, payload = {}, squadra = null) {
  // Una notifica esterna non deve poter bloccare un'azione dell'app a tempo
  // indefinito. Promise.race limita l'attesa percepita; l'insert in-app resta
  // indipendente, così la campanella continua a funzionare anche se Telegram è giù.
  let timer;
  try {
    await Promise.race([
      supabase.functions.invoke('telegram-notify', {
        body: { type, payload, ...(squadra ? { squadra } : {}) },
      }),
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error('telegram-notify timeout (5s)')), 5000);
      }),
    ]);
  } catch (e) {
    console.warn('[Telegram] notification failed silently:', type, e);
  } finally {
    if (timer) clearTimeout(timer);
  }
  try {
    await _insertNotificaApp(type, payload, squadra);
  } catch (e) {
    console.warn('[NotificheApp] insert failed silently:', type, e);
  }
}

// ─── CENTRO NOTIFICHE IN-APP ──────────────────────────────────────────────────
// Specchio (in italiano semplice, senza HTML) dei messaggi Telegram, salvato
// nel DB per la campanella in header. squadra_destinataria = null → notifica
// pubblica, visibile a tutte le squadre (letta/non letta è comunque per-utente,
// vedi notifiche_lette). Un tipo non gestito qui non genera nessuna riga.
function _formatNotificaApp(type, p = {}) {
  const LINK = {
    notizia_pinnata: '/news', nuova_notizia: '/news', commento_ricevuto: '/news',
    risposta_commento: '/news', scadenza_imminente: '/news',
    mercato_aperto: '/mercato', mercato_chiuso: '/mercato', trattativa_ricevuta: '/mercato',
    trattativa_accettata: '/mercato', trattativa_rifiutata: '/mercato', trattativa_controfferta: '/mercato',
    chiamata_svincolati: '/mercato', asta_svincolati: '/mercato', asta_svincolati_promemoria: '/mercato', asta_svincolati_conclusa: '/mercato',
    asta_tra_presidenti: '/mercato', asta_assegnata: '/mercato', asta_vinta: '/mercato', asta_persa: '/mercato',
    ds_masterclass_offerte: '/mercato', ds_masterclass_usato: '/mercato', svincolo: '/mercato',
    scelta_allenatore: '/squadre', investimento_acquistato: '/squadre', euro_extra_investiti: '/squadre', movimento_privato: '/squadre',
    tassa_applicata: '/squadre', stipendi_applicati: '/squadre', stadio_applicato: '/squadre',
    desiderio_evento: '/mercato',
  };
  const link = LINK[type] || null;
  switch (type) {
    case 'chiamata_svincolati': return { titolo: 'Nuova chiamata', corpo: `${p.giocatore} · Q${p.quotazione} — ${p.squadra} ha manifestato interesse`, link };
    case 'asta_svincolati': return { titolo: 'Asta svincolati aperta', corpo: `${p.giocatore} · Q${p.quotazione} — chiamato da ${p.squadra}`, link };
    case 'asta_svincolati_promemoria': return { titolo: 'Ultima chiamata — manca 1 ora', corpo: `${p.giocatore} · Q${p.quotazione} — non hai ancora inviato un'offerta`, link };
    case 'asta_svincolati_conclusa': return { titolo: 'Asta conclusa', corpo: `${p.giocatore} vinta da ${p.vincitore} per ${p.prezzo}M`, link };
    case 'asta_tra_presidenti': return { titolo: 'Nuova asta tra presidenti', corpo: `${p.giocatore} · Q${p.quotazione} — indetta da ${p.proprietario}`, link };
    case 'asta_assegnata': return { titolo: 'Asta conclusa', corpo: p.vincitore ? `${p.giocatore} acquistato da ${p.vincitore} per ${p.importo}M` : `${p.giocatore} — asta chiusa senza vincitore`, link };
    case 'asta_vinta': return { titolo: 'Asta vinta!', corpo: `${p.giocatore} è tuo per ${p.importo}M`, link };
    case 'asta_persa': return { titolo: 'Asta persa', corpo: `${p.giocatore} — vincitore: ${p.vincitore} (${p.importo}M)`, link };
    case 'ds_masterclass_offerte': return { titolo: 'DS Masterclass attivato', corpo: `${p.giocatore} — offerta più alta: ${p.offertaRivelata ? p.offertaRivelata + 'M' : 'nessuna offerta'}`, link };
    case 'ds_masterclass_usato': return { titolo: 'DS Masterclass utilizzato', corpo: `${p.squadra} ha attivato un utilizzo per l'asta di ${p.giocatore}`, link };
    case 'svincolo': return { titolo: 'Giocatore svincolato', corpo: `${p.giocatore} · Q${p.quotazione} — lascia ${p.squadra}`, link };
    case 'scelta_allenatore': return { titolo: 'Nuova scelta allenatore', corpo: `${p.squadra} — ${p.nomeAllenatore}`, link };
    case 'investimento_acquistato': return { titolo: 'Nuovo investimento', corpo: `${p.squadra} — ${p.nome} (${p.costo}M)`, link };
    case 'euro_extra_investiti': return { titolo: 'Budget extra investito', corpo: `${p.squadra} — ${p.euro}€ → +${p.mln}M`, link };
    case 'trattativa_ricevuta': return { titolo: 'Nuova offerta ricevuta', corpo: `${p.giocatore} — ${p.importo}M da ${p.da_squadra}`, link };
    case 'trattativa_accettata': return { titolo: 'Trasferimento completato', corpo: `${p.giocatore} per ${p.importo}M — da ${p.a_squadra} a ${p.da_squadra}`, link };
    case 'trattativa_rifiutata': return { titolo: 'Offerta rifiutata', corpo: `${p.giocatore} (${p.importo}M) non accettata`, link };
    case 'trattativa_controfferta': return { titolo: 'Controfferta ricevuta', corpo: `${p.giocatore} — nuova richiesta ${p.importo}M`, link };
    case 'nuova_notizia': return { titolo: p.squadra || p.autore || 'Lega Admin', corpo: p.titolo, link };
    case 'notizia_pinnata': return { titolo: 'Notizia pinnata', corpo: p.titolo, link };
    case 'commento_ricevuto': return { titolo: 'Nuovo commento', corpo: `${p.autore_squadra || p.autore} ha commentato: ${p.titolo}`, link };
    case 'risposta_commento': return { titolo: 'Nuova risposta', corpo: `${p.autore_squadra || p.autore} ti ha risposto: ${p.titolo}`, link };
    case 'scadenza_imminente': return { titolo: `Scadenza tra ${p.giorni} giorn${Number(p.giorni) === 1 ? 'o' : 'i'}`, corpo: p.label, link };
    case 'mercato_aperto': return { titolo: 'Mercato aperto', corpo: `Sessione ${p.periodo}`, link };
    case 'mercato_chiuso': return { titolo: 'Mercato chiuso', corpo: 'La finestra di trasferimenti è terminata.', link };
    case 'tassa_applicata': return { titolo: 'Tasse settimanali applicate', corpo: `Settimana del ${p.domenica}`, link };
    case 'stipendi_applicati': return { titolo: 'Stipendi mensili addebitati', corpo: `Mese: ${p.mese}`, link };
    case 'stadio_applicato': return { titolo: 'Entrate stadio accreditate', corpo: `Mese: ${p.mese}`, link };
    case 'movimento_privato': return { titolo: 'Movimento', corpo: `${p.entrata ? '+' + p.entrata : '-' + p.uscita}M — ${p.descrizione}`, link };
    case 'desiderio_evento': return { titolo: '⭐ Un giocatore della tua lista desideri si muove', corpo: `${p.giocatore} — ${p.messaggio}`, link };
    default: return null;
  }
}

async function _insertNotificaApp(type, payload, squadra) {
  const f = _formatNotificaApp(type, payload);
  if (!f) return; // tipo non mappato: nessuna notifica in-app
  await supabase.from('notifiche_app').insert({
    tipo: type, titolo: f.titolo, corpo: f.corpo || null, link_pagina: f.link,
    squadra_destinataria: squadra || null,
  });
}

// Notifiche visibili a `squadra` (private sue + pubbliche di tutti), più recenti
// prima, escluse quelle che questa squadra ha eliminato dalla propria vista.
export async function getNotificheApp(squadra, limit = 30) {
  const { data: notifiche } = await supabase.from('notifiche_app')
    .select('*')
    .or(`squadra_destinataria.eq.${squadra},squadra_destinataria.is.null`)
    .order('created_at', { ascending: false })
    .limit(limit);
  if (!notifiche?.length) return [];
  const ids = notifiche.map(n => n.id);
  const { data: stati } = await supabase.from('notifiche_lette')
    .select('notifica_id, nascosta').eq('squadra', squadra).in('notifica_id', ids);
  const letteSet = new Set((stati || []).map(l => l.notifica_id));
  const nascosteSet = new Set((stati || []).filter(l => l.nascosta).map(l => l.notifica_id));
  return notifiche
    .filter(n => !nascosteSet.has(n.id))
    .map(n => ({ ...n, letta: letteSet.has(n.id) }));
}

export async function segnaNotificaLetta(notificaId, squadra) {
  await supabase.from('notifiche_lette').upsert(
    { squadra, notifica_id: notificaId }, { onConflict: 'squadra,notifica_id' }
  );
}

export async function segnaTutteNotificheLette(notificheIds, squadra) {
  if (!notificheIds?.length) return;
  await supabase.from('notifiche_lette').upsert(
    notificheIds.map(id => ({ squadra, notifica_id: id })), { onConflict: 'squadra,notifica_id' }
  );
}

// Elimina una notifica dalla propria visualizzazione (per-squadra): se è
// pubblica resta visibile alle altre squadre, solo chi la elimina non la
// vede più. Implicitamente la segna anche come letta.
export async function nascondiNotifica(notificaId, squadra) {
  await supabase.from('notifiche_lette').upsert(
    { squadra, notifica_id: notificaId, nascosta: true }, { onConflict: 'squadra,notifica_id' }
  );
}

export function subscribeNotificheApp(callback) {
  if (REALTIME_SAFE_MODE) return disabledRealtimeChannel('notificheapp');
  return supabase.channel('notifiche-app-changes')
    .on('postgres_changes', { event: 'INSERT', schema: 'public', table: 'notifiche_app' }, callback)
    .subscribe();
}

// ─── TELEGRAM REGISTRATIONS (Admin) ──────────────────────────────────────────

export async function getTelegramRegistrations() {
  const { data, error } = await supabase
    .from('telegram_registrations')
    .select('squadra, chat_id, username, registered_at')
    .order('registered_at', { ascending: false });
  if (error) throw error;
  return data || [];
}

export async function deleteTelegramRegistration(squadra) {
  const { error } = await supabase
    .from('telegram_registrations')
    .delete()
    .eq('squadra', squadra);
  if (error) throw error;
}

// ── Albo d'Oro ────────────────────────────────────────────────────────────────
export async function getStagioniPassate() {
  const { data, error } = await supabase.from('stagioni_passate').select('*').order('anno', { ascending: false });
  if (error) throw error;
  return data || [];
}
export async function upsertStagione(stagione) {
  const { error } = await supabase.from('stagioni_passate').upsert(stagione, { onConflict: 'anno' });
  if (error) throw error;
}
export async function deleteStagione(anno) {
  const { error } = await supabase.from('stagioni_passate').delete().eq('anno', anno);
  if (error) throw error;
}
export async function uploadMaglia(stagione, squadra, file) {
  if (!file) throw new Error('Nessun file selezionato');
  const optimized = await compressForUpload(file, 'maglia');
  const safeSquadra = safeFileBaseName(squadra);
  const path = uniqueStoragePath(`maglie/${stagione.replace(/\//g,'-')}/${safeSquadra}`, optimized.name);
  const { error } = await supabase.storage.from('team-images').upload(path, optimized, {
    upsert: false,
    contentType: optimized.type || WEBP_MIME,
    cacheControl: '31536000',
  });
  if (error) throw error;
  const { data } = supabase.storage.from('team-images').getPublicUrl(path);
  return data.publicUrl;
}

export async function getRegolamentoArticoli() {
  const { data, error } = await supabase.from('regolamento_articoli').select('*').order('ordine').order('id');
  if (error) throw error;
  return data || [];
}
export async function upsertRegolamentoArticolo(art) {
  const { error } = await supabase.from('regolamento_articoli').upsert(art, { onConflict: 'id' });
  if (error) throw error;
}
export async function insertRegolamentoArticolo(art) {
  const { error } = await supabase.from('regolamento_articoli').insert(art);
  if (error) throw error;
}
export async function deleteRegolamentoArticolo(id) {
  const { error } = await supabase.from('regolamento_articoli').delete().eq('id', id);
  if (error) throw error;
}

// ─── CHANGELOG (Archivio > Changelog) ─────────────────────────────────────────
export async function getChangelog() {
  const { data, error } = await supabase.from('changelog').select('*').order('data', { ascending: false }).order('id', { ascending: false });
  if (error) throw error;
  return data || [];
}
export async function upsertChangelogEntry(voce) {
  const { error } = await supabase.from('changelog').upsert(voce, { onConflict: 'id' });
  if (error) throw error;
}
export async function insertChangelogEntry(voce) {
  const { error } = await supabase.from('changelog').insert(voce);
  if (error) throw error;
}
export async function deleteChangelogEntry(id) {
  const { error } = await supabase.from('changelog').delete().eq('id', id);
  if (error) throw error;
}

export async function rimuoviAllenatore(squadra, nomeAllenatore, rimborso = 0) {
  await supabase.from('allenatori_carte').update({ squadra: null }).eq('nome', nomeAllenatore).eq('squadra', squadra);
  if (rimborso > 0) {
    const { data: sq } = await supabase.from('squadre').select('bilancio').eq('name', squadra).single();
    await supabase.from('squadre').update({ bilancio: parseFloat(((sq?.bilancio||0)+rimborso).toFixed(2)) }).eq('name', squadra);
    await supabase.from('movimenti').insert({ squadra, descrizione: `Rimozione carta allenatore: ${nomeAllenatore} (rimborso admin)`, entrata: rimborso, data: new Date().toISOString().slice(0,10) });
  }
  const { data: carta } = await supabase.from('allenatori_carte').select('id').eq('nome', nomeAllenatore).single();
  if (carta) {
    const { data: obIds } = await supabase.from('obiettivi_carte').select('id').eq('carta_id', carta.id);
    if (obIds?.length) await supabase.from('progresso_obiettivi').delete().in('obiettivo_id', obIds.map(o=>o.id)).eq('squadra', squadra);
  }
}

// ─── RIVALITÀ GLOBAL LOCK ─────────────────────────────────────────────────────

export async function getRivalitaLock() {
  const { data } = await supabase.from('impostazioni').select('valore').eq('chiave', 'rivalita_bloccata').limit(1);
  return data?.[0]?.valore === 'true';
}

export async function setRivalitaLock(bloccata) {
  if (bloccata) {
    await supabase.from('impostazioni').upsert({ chiave: 'rivalita_bloccata', valore: 'true' }, { onConflict: 'chiave' });
  } else {
    await supabase.from('impostazioni').upsert({ chiave: 'rivalita_bloccata', valore: 'false' }, { onConflict: 'chiave' });
  }
}

// ─── IMPORT DATABASE FANTA.XLSX ───────────────────────────────────────────────

// Nucleo comune a "Settimanale" e "01/08": stessa identica logica di
// riconoscimento (giocatore in rosa / tra gli svincolati / nuovo / uscito dal
// database), differiscono SOLO per se la quotazione (quindi stipendio e
// clausola) dei giocatori già in rosa viene aggiornata subito oppure no.
// L'unificazione evita che le due versioni si comportino diversamente per un
// dettaglio dimenticato in una sola delle due (come successo con la creazione
// dei nuovi svincolati, che esisteva solo in una delle due funzioni).
async function _importDatabaseCore(rows, stagione, { aggiornaQuotazioneRosa }) {
  // Aggiorna listone + stats rosa via funzione esistente (match case-insensitive per nome)
  await importListoneDaExcel(rows);

  // NON esclude i giocatori in vivaio: anche loro devono ricevere quot_reale e
  // le statistiche reali aggiornate ad ogni import (altrimenti il controllo di
  // idoneità del vivaio confronta dati congelati al momento dell'acquisto e
  // non si accorge mai se un giocatore cresce troppo o gioca titolare). Il
  // ramo aggiornaQuotazioneRosa più sotto resta comunque bloccato per loro:
  // quot/stipendio del vivaio non vanno mai toccati da qui.
  const { data: rosaAll } = await supabase.from('rosa').select('id, nome, squadra, anni, anni_contratto, stip, fuori_lista, in_vivaio, quot, quot_reale, quot_iniziale_vivaio, vivaio_presenze, partite, vivaio_decisione_richiesta, vivaio_decisione_da, vivaio_decisione_scadenza, vivaio_motivo_decisione');
  const { data: svinAll }  = await supabase.from('svincolati').select('id, nome, fuori_lista').eq('stagione', stagione);

  // Normalizza accenti e spazi multipli (non la punteggiatura, per non fondere
  // per errore giocatori realmente diversi come "Castro" e "Castro S."): serve
  // solo a tollerare piccole variazioni di formattazione tra Excel e database.
  const normPlayerName = s => (s || '').toString().trim().toLowerCase()
    .normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/\s+/g, ' ');

  const rosaMap  = {};
  for (const p of (rosaAll  || [])) rosaMap[normPlayerName(p.nome)]  = p;
  const svinMap  = {};
  for (const s of (svinAll  || [])) svinMap[normPlayerName(s.nome)]  = s;

  let rosaAggiornati = 0, svinAggiornati = 0, nuoviCreati = 0;
  const nonTrovati = [];
  const nuoviCreatiNomi = [];
  const BATCH = 50;

  // Se il file contiene più righe per lo stesso giocatore (capita con export
  // da fonti diverse da fantacalcio.it, specie durante il mercato con righe
  // vecchia/nuova squadra), scriverle tutte in parallelo (vedi Promise.all
  // sotto) è una race condition sulla stessa riga rosa/svincolato: quale
  // vince dipende dall'ordine di risposta del database, non dall'ordine nel
  // file — da qui ruolo/quotazione/stipendio a volte sbagliati al primo
  // import e "corretti" al secondo per puro caso. Deduplichiamo per nome
  // PRIMA di scrivere, tenendo l'ultima riga del file (convenzione più
  // comune per le correzioni), così ogni giocatore viene scritto una sola
  // volta e il risultato è deterministico.
  const validRowsRaw = rows.filter(r => (r['Nome'] || '').trim());
  const validRowsMap = new Map();
  for (const r of validRowsRaw) validRowsMap.set(normPlayerName(r['Nome']), r);
  const validRows = [...validRowsMap.values()];
  const nomiExcel = new Set(validRows.map(r => normPlayerName(r['Nome'])));

  // Una sola query per tutte le squadre con Clausola Segreta attiva, non una
  // per ogni giocatore aggiornato nel ciclo sotto (vedi getSquadreConClausolaSegreta).
  const squadreConClausolaSegreta = await getSquadreConClausolaSegreta();

  for (let i = 0; i < validRows.length; i += BATCH) {
    await Promise.all(validRows.slice(i, i + BATCH).map(async r => {
      const nome = (r['Nome'] || '').trim();
      const nomeLower = normPlayerName(nome);
      const quot = Number(r['QUOT.'] || 0);
      const squadra_serie_a = (r['Sq.'] || '').trim() || null;
      const anni = Number(r['Under'] || r['Età'] || 0) || null;
      const ruolo = (r['R.MANTRA'] || '').trim() || null;
      const fuoriListaRiga = Boolean((r['Fuori lista'] || '').toString().trim());
      const stip = parseFloat((quot / 5).toFixed(2));
      const clausola = parseFloat((quot * 1.75).toFixed(2));
      const statsRosa = {
        partite:          Number(r['Partite a voto'] || 0),
        media_voto:       parseFloat(r['Media Voto'] || 0) || 0,
        media_fantavoto:  parseFloat(r['Media Fantavoto'] || 0) || 0,
        gol:              Number(r['Gol fatti'] || 0),
        gol_subiti:       Number(r['Gol subiti'] || 0),
        rigori_parati:    Number(r['Rigori Parati'] || 0),
        rigori_segnati:   Number(r['Rigori Segnati'] || 0),
        rigori_sbagliati: Number(r['Rigori Sbagliati'] || 0),
        assist:           Number(r['Assist'] || 0),
        ammonizioni:      Number(r['Ammonizioni'] || 0),
        espulsioni:       Number(r['Espulsioni'] || 0),
        autogol:          Number(r['Autogol'] || 0),
      };
      const statsSvin = { ...statsRosa };

      if (rosaMap[nomeLower]) {
        const p = rosaMap[nomeLower];
        const updatePayload = {
          quot_reale: quot, squadra_serie_a, anni, ruolo,
          // Rispetta l'asterisco "Fuori lista" del file: se il file lo marca
          // fuori lista lo segna tale, altrimenti lo rimette in lista (utile
          // se era stato marcato in un import precedente e ora è rientrato).
          fuori_lista: fuoriListaRiga,
          ...statsRosa,
          // Per il vivaio "Partite a voto" e' il contatore reale che decide
          // la soglia delle 2 presenze. All'ingresso il requisito e' 0, quindi
          // il totale stagionale coincide con le presenze maturate in vivaio.
          ...(p.in_vivaio ? { vivaio_presenze: statsRosa.partite } : {}),
        };
        if (p.in_vivaio) {
          const prima = getMotiviDecisioneVivaio(p);
          const dopo = getMotiviDecisioneVivaio({
            ...p,
            quot_reale: quot,
            partite: statsRosa.partite,
            vivaio_presenze: statsRosa.partite,
          });

          if (!dopo.length) {
            // Se la soglia non e' piu' soddisfatta, qualsiasi vecchia finestra
            // viene annullata: non deve poter "riapparire" gia' scaduta in futuro.
            Object.assign(updatePayload, {
              vivaio_decisione_richiesta: false,
              vivaio_decisione_da: null,
              vivaio_decisione_scadenza: null,
              vivaio_motivo_decisione: null,
            });
          } else if (!prima.length || !p.vivaio_decisione_richiesta) {
            // Transizione reale sotto-soglia -> sopra-soglia: concede SEMPRE
            // 72 ore nuove, anche se nel record erano rimasti timestamp vecchi.
            const decisioneDa = new Date();
            Object.assign(updatePayload, {
              vivaio_decisione_richiesta: true,
              vivaio_decisione_da: decisioneDa.toISOString(),
              vivaio_decisione_scadenza: addDays(decisioneDa, VIVAIO_DECISIONE_GIORNI).toISOString(),
              vivaio_motivo_decisione: dopo.join(' e '),
            });
          } else {
            updatePayload.vivaio_motivo_decisione = dopo.join(' e ');
          }
        }
        if (aggiornaQuotazioneRosa && !p.in_vivaio) {
          // Lo stipendio segue la quotazione aggiornata MA mantiene il
          // moltiplicatore dell'anno di contratto attuale (art. 4.8) — non va
          // azzerato a Q/5 puro se il giocatore è già al 2°/3° anno.
          const stipRosa = _calcolaStipCorretto(quot, p.anni_contratto, anni);
          const clausolaRosa = _calcolaClausolaConSet(p.squadra, quot, squadreConClausolaSegreta);
          Object.assign(updatePayload, {
            quot, stip: stipRosa, stip_originale: stipRosa, clausola: clausolaRosa,
            quot_precedente: p.quot || quot,
          });
        }
        await supabase.from('rosa').update(updatePayload).eq('id', p.id);
        rosaAggiornati++;
      } else if (svinMap[nomeLower]) {
        await supabase.from('svincolati').update({
          quot, stip, clausola, ruolo, anni, squadra_serie_a: squadra_serie_a || null,
          fuori_lista: fuoriListaRiga,
          ...statsSvin,
        }).eq('id', svinMap[nomeLower].id);
        svinAggiornati++;
      } else if (quot > 0 && !(r['FantaSquadra'] || '').toString().trim()) {
        // Nuovo giocatore libero (nessuna FantaSquadra nel file): crea in svincolati.
        // upsertSvincolatoSafe cerca prima per nome+stagione ed evita così i
        // doppioni con ID diverso che si formavano quando il vincolo di
        // unicità (nome,stagione) non esisteva davvero sul database.
        try {
          await upsertSvincolatoSafe({
            nome, quot, stip, clausola, ruolo, anni,
            squadra_serie_a: squadra_serie_a || null,
            fuori_lista: fuoriListaRiga,
            ...statsSvin,
          }, stagione);
          nuoviCreati++;
          nuoviCreatiNomi.push({ nome, ruolo, quot });
        } catch (nuovoErr) {
          console.error('_importDatabaseCore: creazione svincolato fallita:', nome, nuovoErr);
          nonTrovati.push(`${nome} (errore creazione: ${nuovoErr.message || nuovoErr.code || 'sconosciuto'})`);
        }
      } else if (quot > 0) {
        // Il file indica una FantaSquadra per questo nome, ma non è stato trovato
        // né in rosa né tra gli svincolati: quasi certamente un cambio di grafia
        // del nome (es. "Castro" → "Castro S.") rispetto a quanto salvato in rosa.
        // NON va creato come svincolato: sarebbe un doppione fantasma per un
        // giocatore che in realtà è già assegnato a una squadra. Segnaliamo per
        // la verifica manuale del nome invece di inserirlo silenziosamente.
        nonTrovati.push(`${nome} (FantaSquadra "${(r['FantaSquadra'] || '').toString().trim()}" nel file ma nessun match in rosa/svincolati — verificare il nome, es. cambio grafia)`);
      } else {
        nonTrovati.push(nome);
      }
    }));
  }

  // Giocatori in rosa che NON compaiono più nel nuovo database: restano nella rosa
  // della squadra con la quotazione e i valori del vecchio database invariati, ma
  // vengono segnati automaticamente come "fuori lista" (art. 4.7).
  const usciti = (rosaAll || []).filter(p => !nomiExcel.has(normPlayerName(p.nome)) && !p.fuori_lista);
  for (let i = 0; i < usciti.length; i += BATCH) {
    await Promise.all(usciti.slice(i, i + BATCH).map(p =>
      supabase.from('rosa').update({ fuori_lista: true }).eq('id', p.id)
    ));
  }

  // Stessa cosa per gli svincolati: se un giocatore sparisce del tutto dal
  // nuovo database (es. trasferito all'estero), va segnato fuori lista anche
  // lì — prima questo controllo esisteva solo per la rosa, mai per gli
  // svincolati, quindi restavano "in lista" per sempre anche se il file non
  // li conteneva più.
  const svinUsciti = (svinAll || []).filter(s => !nomiExcel.has(normPlayerName(s.nome)) && !s.fuori_lista);
  for (let i = 0; i < svinUsciti.length; i += BATCH) {
    await Promise.all(svinUsciti.slice(i, i + BATCH).map(s =>
      supabase.from('svincolati').update({ fuori_lista: true }).eq('id', s.id)
    ));
  }

  // Nomi (non solo il conteggio) dei giocatori appena segnati fuori lista in
  // QUESTO import, per poterli mostrare subito in Control Room invece di
  // doverli scovare a mano tra tutti i fuori lista storici.
  const fuoriListaNomi = [
    ...usciti.map(p => ({ nome: p.nome, squadra: p.squadra })),
    ...svinUsciti.map(s => ({ nome: s.nome, squadra: null })),
  ];

  // L'import settimanale puo' far raggiungere a un vivaio la seconda presenza
  // o +2 di quotazione. Avvia subito la finestra di 3 giorni, senza aspettare
  // che un presidente apra successivamente la pagina Rosa/Vivaio.
  try { await processaDecisioniVivaio(); }
  catch (e) { console.warn('Controllo decisioni vivaio post-import fallito:', e.message); }

  return { rosaAggiornati, svinAggiornati, nuoviCreati, nuoviCreatiNomi, nonTrovati, fuoriListaSegnati: usciti.length + svinUsciti.length, fuoriListaNomi, totale: validRows.length };
}

// Update Settimanale: come l'update di fine stagione/inizio stagione in
// miniatura — stessi controlli (nuovi giocatori → svincolati, spariti →
// fuori lista, stats e squadra aggiornate per tutti) MA la quotazione (quindi
// stipendio e clausola) dei giocatori già in rosa NON cambia: viene solo
// registrata in quot_reale, "in ombra", pronta per essere applicata nelle
// finestre 01/06, 01/08 o 01/01.
export async function importDatabaseFanta(rows, stagione = getStagioneQuota()) {
  return _importDatabaseCore(rows, stagione, { aggiornaQuotazioneRosa: false });
}

// ─── AGGIORNAMENTI PERIODICI DATABASE ────────────────────────────────────────
// (l'aggiornamento 01/01 non ha più un tipo di import dedicato: vedi
// calcolaTop5Aggiornamenti/applicaTop5Rialzo/applicaTop5Ribasso più sopra,
// calcolate per squadra invece che su un unico top-5 di lega)

// Applica aggiornamento 01/06 o 01/08:
// Tutti i giocatori in rosa: quot = quot_reale, stip/clausola ricalcolati
export async function applica01GiugnoAgosto(stagione = getStagioneQuota()) {
  const { data } = await supabase
    .from('rosa')
    .select('id, nome, anni, anni_contratto, quot, quot_reale, stip, squadra')
    .eq('in_vivaio', false)
    .not('quot_reale', 'is', null);

  const oggi = new Date().toISOString().slice(0, 10);
  let aggiornati = 0;
  const BATCH = 50;
  const players = (data || []).filter(p => Number(p.quot_reale) > 0);
  // Una sola query per tutte le squadre con Clausola Segreta, non una per
  // ogni giocatore del ciclo sotto (vedi getSquadreConClausolaSegreta).
  const squadreConClausolaSegreta = await getSquadreConClausolaSegreta(stagione);

  for (let i = 0; i < players.length; i += BATCH) {
    await Promise.all(players.slice(i, i + BATCH).map(async p => {
      const nuovaQuot = Number(p.quot_reale);
      // Il nuovo stipendio segue la nuova quotazione MA mantiene il moltiplicatore
      // dell'anno di contratto attuale (art. 4.8) — un giocatore al 2°/3° anno
      // non deve tornare alla base solo perché la quotazione si aggiorna.
      const nuovoStip = _calcolaStipCorretto(nuovaQuot, p.anni_contratto, p.anni);
      const nuovaClausola = _calcolaClausolaConSet(p.squadra, nuovaQuot, squadreConClausolaSegreta);
      await supabase.from('rosa').update({
        quot: nuovaQuot,
        stip: nuovoStip,
        stip_originale: nuovoStip,
        clausola: nuovaClausola,
        quot_precedente: p.quot,
      }).eq('id', p.id);
      aggiornati++;
    }));
  }
  return { aggiornati, totale: players.length };
}

// Aggiornamento 01/08 — full import con creazione nuove voci per giocatori non
// presenti e, a differenza di Settimanale, applica SUBITO la nuova quotazione
// (quindi stipendio e clausola) ai giocatori già in rosa.
export async function importa01Agosto(rows, stagione = getStagioneQuota()) {
  return _importDatabaseCore(rows, stagione, { aggiornaQuotazioneRosa: true });
}

// ─── STAGIONE ─────────────────────────────────────────────────────────────────
export async function getStagioneLabel() {
  const { data } = await supabase.from('impostazioni').select('valore').eq('chiave', 'stagione_label').limit(1);
  return data?.[0]?.valore || '2026/27';
}
export async function setStagioneLabel(label) {
  await supabase.from('impostazioni').upsert({ chiave: 'stagione_label', valore: label }, { onConflict: 'chiave' });
}

// ─── TORNEI (Coppa Italia + Supercoppa) ──────────────────────────────────────
export async function getTorneo(chiave, { throwOnError = false } = {}) {
  const { data, error } = await supabase.from('impostazioni').select('valore').eq('chiave', chiave).limit(1);
  if (error && throwOnError) throw error;
  if (!data?.[0]?.valore) return null;
  try { return JSON.parse(data[0].valore); } catch { return null; }
}
export async function setTorneo(chiave, obj) {
  await supabase.from('impostazioni').upsert({ chiave, valore: JSON.stringify(obj) }, { onConflict: 'chiave' });
}

// --- RIFORMA: il diritto nasce al riscatto, viene esercitato dalla squadra cedente.
export async function getRicompreDisponibili() {
  const { data,error }=await supabase.from('riforma_ricompre').select('*').order('esercitabile_fino');
  if(error) throw error;
  return data||[];
}
export async function esercitaRicompra(trattativaId) {
  const {data:r}=await supabase.from('riforma_ricompre').select('*').eq('trattativa_id',trattativaId).single();
  if(!r) throw new Error('Diritto di ricompra non trovato');
  const {data:players,error:e}=await supabase.from('rosa').select('*').eq('squadra',r.club_riscattante).ilike('nome',r.giocatore).limit(1);
  if(e||!players?.length) throw e||new Error('Giocatore non trovato nella rosa riscattante');
  await assertRosaDopoAggiunta(r.cedente_originario,players[0]);
  const sc=await _calcolaSalaryCapSquadra(r.cedente_originario);
  if(sc.negativo) throw new Error(`Salary cap negativo per ${r.cedente_originario}`);
  await checkEAggiornaPassaggi(r.giocatore,r.cedente_originario,'cessione',{soloControllo:true});
  const {data,error}=await supabase.rpc('riforma_esercita_ricompra',{p_trattativa_id:trattativaId});
  if(error) throw error;
  try { await checkEAggiornaPassaggi(r.giocatore,r.cedente_originario,'cessione'); }
  catch(e) { console.error('Ricompra riuscita, ma contatore passaggi da verificare:',e); }
  return data;
}
