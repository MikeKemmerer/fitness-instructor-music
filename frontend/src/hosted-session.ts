import { apiOrigin, cloudClient, CloudRequestError, fetchCloudSession, parseCloudIdentity, parseCloudSession,
  SESSION_TOKEN_STORAGE_KEY, type CloudClient, type CloudIdentity } from './cloud-client';

export const hostedUserKey = 'fitness-hosted-user';
export const hostedResetKey = 'fitness-hosted-reset';
export const hostedCloudSelectionKey = 'fitness-cloud-active';
export const hostedDatabase = 'fitness-rehearsal';
export const hostedSignIn = '/signin.html';
export const hostedDenied = '/access-denied.html';
export const hostedInvalidationEvent = 'fitness-hosted-invalidate';

export class HostedSessionError extends Error {
  readonly code: 'hostedStorageFailed' | 'hostedCleanupFailed';
  constructor(code: 'hostedStorageFailed' | 'hostedCleanupFailed') {
    super(code);
    this.code = code;
  }
}

export type PrincipalDecision = { kind: 'admit'; userId: string } | { kind: 'signin' | 'denied' };

export function decidePrincipal(payload: unknown): PrincipalDecision {
  const session = parseCloudSession(payload);
  return session ? { kind: 'admit', userId: session.user.id } : { kind: 'signin' };
}

export function hostedIdentityMarker(identity: CloudIdentity): string {
  return JSON.stringify({ id: identity.id, authVersion: identity.authVersion, role: identity.role });
}

function readHostedIdentity(marker: string | null): CloudIdentity | null {
  if (!marker) return null;
  try { return parseCloudIdentity(JSON.parse(marker)); }
  catch { return null; }
}

export function deleteHostedDatabase(database: Pick<IDBFactory, 'deleteDatabase'>,
  timeoutMs = 10_000): Promise<void> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new HostedSessionError('hostedCleanupFailed')), timeoutMs);
    const fail = () => { clearTimeout(timer); reject(new HostedSessionError('hostedCleanupFailed')); };
    try {
      const request = database.deleteDatabase(hostedDatabase);
      request.onsuccess = () => { clearTimeout(timer); resolve(); };
      request.onerror = fail;
      request.onblocked = fail;
    } catch { fail(); }
  });
}

// Must match rememberedSession in frontend/public/signin.js, which writes the token when
// "Keep me signed in on this device" is checked; sign-out deletes the database.
export const rememberedSessionDatabase = 'fitness-session';
const rememberedSessionStore = 'session';
const rememberedSessionKey = 'token';

/** Reads the remembered bearer token without creating the database; resolves null on any failure. */
export function readRememberedSessionToken(database: Pick<IDBFactory, 'open'>, timeoutMs = 3000): Promise<string | null> {
  return new Promise(resolve => {
    let settled = false;
    const finish = (value: string | null) => {
      if (settled) return;
      settled = true; clearTimeout(timer); resolve(value);
    };
    const timer = setTimeout(() => finish(null), timeoutMs);
    try {
      const request = database.open(rememberedSessionDatabase);
      request.onupgradeneeded = () => { request.transaction?.abort(); };
      request.onerror = () => finish(null);
      request.onsuccess = () => {
        const connection = request.result;
        try {
          if (!connection.objectStoreNames.contains(rememberedSessionStore)) { connection.close(); finish(null); return; }
          const read = connection.transaction(rememberedSessionStore, 'readonly').objectStore(rememberedSessionStore).get(rememberedSessionKey);
          read.onsuccess = () => {
            connection.close();
            finish(typeof read.result === 'string' && /^[A-Za-z0-9_-]{43}$/.test(read.result) ? read.result : null);
          };
          read.onerror = () => { connection.close(); finish(null); };
        } catch { connection.close(); finish(null); }
      };
    } catch { finish(null); }
  });
}

export interface HostedSessionDependencies {
  fetch: typeof fetch;
  storage: Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>;
  events: Pick<Window, 'addEventListener' | 'removeEventListener' | 'dispatchEvent'>;
  replace: (url: string) => void;
  deleteDatabase: () => Promise<void>;
  resetId: () => string;
  timeoutMs?: number;
  client?: CloudClient;
  tokenStorage?: Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>;
  /** Restores a "Keep me signed in" token when this tab has none (e.g. after an app restart). */
  restoreToken?: () => Promise<string | null>;
}

export async function establishHostedSession(dependencies: HostedSessionDependencies): Promise<boolean> {
  const { storage, events, replace } = dependencies;
  const client = dependencies.client ?? cloudClient;
  let invalidated = false;
  const redirect = (url = hostedSignIn): false => {
    if (!invalidated) {
      invalidated = true;
      client.invalidate();
      try { dependencies.tokenStorage?.removeItem(SESSION_TOKEN_STORAGE_KEY); } catch {}
      events.dispatchEvent(new Event(hostedInvalidationEvent));
      replace(url);
    }
    return false;
  };
  const onStorage = (event: StorageEvent) => {
    if (event.storageArea && event.storageArea !== storage) return;
    if (event.key === null
      || (event.key === hostedResetKey && event.newValue !== null)
      || (event.key === hostedUserKey && event.newValue !== event.oldValue)) redirect();
  };
  const onPageShow = (event: PageTransitionEvent) => {
    if (event.persisted) { invalidated = false; redirect('/'); }
  };
  events.addEventListener('storage', onStorage);
  events.addEventListener('pageshow', onPageShow);
  let admitted = false;
  try {
    let remembered: string | null;
    let resetting: string | null;
    try {
      if (storage.getItem(SESSION_TOKEN_STORAGE_KEY) !== null) storage.removeItem(SESSION_TOKEN_STORAGE_KEY);
      remembered = storage.getItem(hostedUserKey);
      resetting = storage.getItem(hostedResetKey);
    } catch { throw new HostedSessionError('hostedStorageFailed'); }
    if (resetting?.startsWith('logout:') || resetting?.startsWith('signin:')) return redirect();
    const guard = (marker: string) => () => {
      try {
        if (!invalidated && storage.getItem(hostedUserKey) === marker && storage.getItem(hostedResetKey) === null) return;
      } catch {}
      redirect();
      throw new CloudRequestError('session_changed');
    };
    let session;
    const tokenStorage = dependencies.tokenStorage;
    if (tokenStorage && dependencies.restoreToken) {
      let current: string | null = null;
      try { current = tokenStorage.getItem(SESSION_TOKEN_STORAGE_KEY); } catch {}
      if (current === null) {
        let restored: string | null = null;
        try { restored = await dependencies.restoreToken(); } catch {}
        if (invalidated) return false;
        if (restored) try { tokenStorage.setItem(SESSION_TOKEN_STORAGE_KEY, restored); } catch {}
      }
    }
    try { session = await fetchCloudSession(dependencies.fetch, dependencies.timeoutMs, apiOrigin, dependencies.tokenStorage); }
    catch (error) {
      if (invalidated) return false;
      const identity = readHostedIdentity(remembered);
      const access = error instanceof CloudRequestError && error.code === 'network_unavailable' ? 'offline'
        : error instanceof CloudRequestError && error.status === 401 ? 'signin-required' : null;
      if (access && identity && remembered && resetting === null
        && storage.getItem(hostedUserKey) === remembered && storage.getItem(hostedResetKey) === null) {
        client.admitLocal(identity, access, guard(remembered), () => { redirect(); });
        admitted = true;
        return true;
      }
      return redirect(error instanceof CloudRequestError && error.status === 403 ? hostedDenied : hostedSignIn);
    }
    if (invalidated) return false;
    if (storage.getItem(hostedUserKey) !== remembered || storage.getItem(hostedResetKey) !== resetting) return redirect();
    const marker = hostedIdentityMarker(session.user);
    if (remembered !== marker || resetting !== null) {
      const reset = dependencies.resetId();
      try { storage.setItem(hostedResetKey, reset); }
      catch { throw new HostedSessionError('hostedStorageFailed'); }
      try { await dependencies.deleteDatabase(); }
      catch { throw new HostedSessionError('hostedCleanupFailed'); }
      if (invalidated) return false;
      if (storage.getItem(hostedResetKey) !== reset || storage.getItem(hostedUserKey) !== remembered) return redirect();
      try {
        storage.removeItem(hostedCloudSelectionKey);
        storage.setItem(hostedUserKey, marker);
        storage.removeItem(hostedResetKey);
      } catch { throw new HostedSessionError('hostedStorageFailed'); }
    }
    client.admitSession(session, guard(marker), () => { redirect(); });
    admitted = true;
    return true;
  } finally {
    if (!admitted) {
      events.removeEventListener('storage', onStorage);
      events.removeEventListener('pageshow', onPageShow);
    }
  }
}

export function startHostedSession(): Promise<boolean> {
  try {
    return establishHostedSession({
      fetch: window.fetch.bind(window), storage: window.localStorage, events: window,
      tokenStorage: window.sessionStorage,
      restoreToken: apiOrigin ? () => readRememberedSessionToken(window.indexedDB) : undefined,
      replace: url => window.location.replace(url),
      deleteDatabase: () => {
        try { window.indexedDB.deleteDatabase('fitness-plex'); } catch {}
        return deleteHostedDatabase(window.indexedDB);
      },
      resetId: () => window.crypto.randomUUID(),
    });
  } catch { return Promise.reject(new HostedSessionError('hostedStorageFailed')); }
}