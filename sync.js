import { packData, unpackData } from './zip.js?v=143';
// Dropbox app-folder sync (OAuth2 PKCE, no client secret).
// Payload is the ZIP form (see zip.js); legacy JSON payloads still read.
const KEY_APP = 'subdesk-dropbox-app-key';
const KEY_TOKEN = 'subdesk-dropbox-token';
const KEY_VERIFIER = 'subdesk-dropbox-verifier';
const KEY_STATE = 'subdesk-dropbox-state';
const PATH = '/subdesk-data.json';

export const syncAppKey = () => localStorage.getItem(KEY_APP) || '';
export const setSyncAppKey = (v) => localStorage.setItem(KEY_APP, v.trim());
export const syncConnected = () => !!localStorage.getItem(KEY_TOKEN);
export const syncDisconnect = () => localStorage.removeItem(KEY_TOKEN);

const b64url = (buf) => btoa(String.fromCharCode(...new Uint8Array(buf)))
  .replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

export async function syncConnect() {
  const appKey = syncAppKey();
  if (!appKey) throw new Error('DropboxのApp keyを入力してください');
  const verifier = b64url(crypto.getRandomValues(new Uint8Array(32)).buffer);
  localStorage.setItem(KEY_VERIFIER, verifier);
  const state = b64url(crypto.getRandomValues(new Uint8Array(16)).buffer);
  localStorage.setItem(KEY_STATE, state);
  const challenge = b64url(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier)));
  const params = new URLSearchParams({
    client_id: appKey,
    response_type: 'code',
    code_challenge: challenge,
    code_challenge_method: 'S256',
    redirect_uri: location.origin + location.pathname,
    token_access_type: 'offline',
    state,
  });
  location.href = `https://www.dropbox.com/oauth2/authorize?${params}`;
}

export async function syncHandleRedirect() {
  const params = new URLSearchParams(location.search);
  const code = params.get('code');
  if (!code) return false;
  if (!params.get('state') || params.get('state') !== localStorage.getItem(KEY_STATE)) {
    history.replaceState(null, '', location.pathname);
    localStorage.removeItem(KEY_STATE);
    throw new Error('Dropbox接続の確認に失敗しました。もう一度接続してください');
  }
  localStorage.removeItem(KEY_STATE);
  history.replaceState(null, '', location.pathname);
  const body = new URLSearchParams({
    code,
    grant_type: 'authorization_code',
    client_id: syncAppKey(),
    code_verifier: localStorage.getItem(KEY_VERIFIER) || '',
    redirect_uri: location.origin + location.pathname,
  });
  const res = await fetch('https://api.dropboxapi.com/oauth2/token', { method: 'POST', body });
  if (!res.ok) throw new Error(`Dropbox接続に失敗しました (${res.status})`);
  const data = await res.json();
  localStorage.setItem(KEY_TOKEN, JSON.stringify({
    access: data.access_token,
    refresh: data.refresh_token || '',
    expiresAt: Date.now() + (data.expires_in || 14400) * 1000,
  }));
  localStorage.removeItem(KEY_VERIFIER);
  return true;
}

async function accessToken() {
  const raw = localStorage.getItem(KEY_TOKEN);
  if (!raw) throw new Error('Dropboxに接続していません');
  const token = JSON.parse(raw);
  if (Date.now() < token.expiresAt - 60000) return token.access;
  if (!token.refresh) throw new Error('Dropboxの接続が切れました。再接続してください');
  const body = new URLSearchParams({
    grant_type: 'refresh_token',
    refresh_token: token.refresh,
    client_id: syncAppKey(),
  });
  const res = await fetch('https://api.dropboxapi.com/oauth2/token', { method: 'POST', body });
  if (!res.ok) throw new Error(`Dropbox再接続に失敗しました (${res.status})`);
  const data = await res.json();
  token.access = data.access_token;
  token.expiresAt = Date.now() + (data.expires_in || 14400) * 1000;
  localStorage.setItem(KEY_TOKEN, JSON.stringify(token));
  return token.access;
}

export async function syncDownload() {
  const token = await accessToken();
  const res = await fetch('https://content.dropboxapi.com/2/files/download', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'Dropbox-API-Arg': JSON.stringify({ path: PATH }),
    },
  });
  if (res.status === 409) return null;
  if (!res.ok) throw new Error(`Dropboxから取得できませんでした (${res.status})`);
  const meta = JSON.parse(res.headers.get('Dropbox-API-Result') || '{}');
  return { data: await unpackData(new Uint8Array(await res.arrayBuffer())), rev: meta.rev || null };
}

export async function syncUpload(data, rev) {
  const token = await accessToken();
  const res = await fetch('https://content.dropboxapi.com/2/files/upload', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'Dropbox-API-Arg': JSON.stringify({ path: PATH, mode: rev ? { '.tag': 'update', update: rev } : 'add', mute: true }),
      'Content-Type': 'application/octet-stream',
    },
    body: await packData(data),
  });
  if (res.status === 409) {
    // The file may have been deleted on Dropbox while this device kept an
    // old revision. Only recreate when the file is really gone.
    if (rev && await syncDownload() === null) return syncUpload(data, null);
    throw new Error('Dropbox側が別の端末で更新されています。「Dropboxから読み込み」で取り込んでから編集してください');
  }
  if (!res.ok) throw new Error(`Dropboxへ保存できませんでした (${res.status})`);
  return res.json();
}
