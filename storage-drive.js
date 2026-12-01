/**
 * MyDiarySync ver06 - storage-drive.js (完全版)
 * IndexedDB ローカルキャッシュ / Google Identity Services 永続ログイン維持 /
 * 自動サイレントトークン更新 / Google Drive REST API (drive.file) 差分マージ ＋ 削除伝播同期
 */

const DB_NAME = 'MyDiarySync_DB_v01';
const DB_VERSION = 1;
const DRIVE_SCOPE = 'https://www.googleapis.com/auth/drive.file openid profile email';
const AUTH_STORAGE_KEY = 'mydiarysync_auth_session_v05';/**
 * MyDiarySync ver07 - storage-drive.js (完全版)
 * IndexedDB ローカルキャッシュ / Google Identity Services 永続ログイン維持 /
 * 自動サイレントトークン更新 / 削除完全伝播（deletedIds双方向マージ） / 同期時自動重複クリーンアップ
 */

const DB_NAME = 'MyDiarySync_DB_v01';
const DB_VERSION = 1;
const DRIVE_SCOPE = 'https://www.googleapis.com/auth/drive.file openid profile email';
const AUTH_STORAGE_KEY = 'mydiarysync_auth_session_v05';

export class StorageDriveManager {
  constructor() {
    this.db = null;
    this.accessToken = null;
    this.tokenExpiresAt = 0;
    this.userProfile = null;
    this.tokenClient = null;
    this.clientId = null;
    this.folderIdCache = new Map();
    this._restoreAuthFromStorage();
  }

  // ========================================================================
  // 0. ログイン状態の永続保存・復元（F5更新後もログアウトするまで維持）
  // ========================================================================
  _restoreAuthFromStorage() {
    try {
      const raw = localStorage.getItem(AUTH_STORAGE_KEY);
      if (!raw) return;
      const saved = JSON.parse(raw);
      if (saved && saved.accessToken) {
        this.accessToken = saved.accessToken;
        this.tokenExpiresAt = saved.tokenExpiresAt || 0;
        this.userProfile = saved.userProfile || null;
      }
    } catch {
      // ignore
    }
  }

  _persistAuthToStorage() {
    try {
      localStorage.setItem(AUTH_STORAGE_KEY, JSON.stringify({
        accessToken: this.accessToken,
        tokenExpiresAt: this.tokenExpiresAt,
        userProfile: this.userProfile
      }));
    } catch {
      // ignore
    }
  }

  logout() {
    if (this.accessToken && window.google?.accounts?.oauth2) {
      try {
        window.google.accounts.oauth2.revoke(this.accessToken, () => {});
      } catch {/* ignore */}
    }
    this.accessToken = null;
    this.tokenExpiresAt = 0;
    this.userProfile = null;
    this.folderIdCache.clear();
    localStorage.removeItem(AUTH_STORAGE_KEY);
  }

  // ========================================================================
  // 1. IndexedDB 初期化
  // ========================================================================
  async init() {
    return new Promise((resolve, reject) => {
      const req = indexedDB.open(DB_NAME, DB_VERSION);
      req.onupgradeneeded = (e) => {
        const db = e.target.result;
        if (!db.objectStoreNames.contains('entries')) {
          const store = db.createObjectStore('entries', { keyPath: 'storageKey' });
          store.createIndex('userId', 'userId', { unique: false });
          store.createIndex('dateTime', 'dateTime', { unique: false });
        }
        if (!db.objectStoreNames.contains('syncQueue')) {
          db.createObjectStore('syncQueue', { keyPath: 'id' });
        }
        if (!db.objectStoreNames.contains('mediaCache')) {
          db.createObjectStore('mediaCache', { keyPath: 'mediaId' });
        }
      };
      req.onsuccess = () => {
        this.db = req.result;
        resolve();
      };
      req.onerror = () => reject(req.error);
    });
  }

  getCurrentUserId() {
    return this.userProfile?.sub || 'local_default_user';
  }

  isLoggedIn() {
    return Boolean(this.accessToken);
  }

  isTokenValid() {
    return Boolean(this.accessToken && Date.now() < this.tokenExpiresAt - 60000);
  }

  // ========================================================================
  // 2. Google Identity Services 認証 ＆ 期限切れ自動サイレント更新
  // ========================================================================
  async authenticate(clientId, interactive = true) {
    if (!clientId) throw new Error('設定画面で Google OAuth クライアントID を入力してください。');
    this.clientId = clientId;

    if (this.isTokenValid() && this.userProfile) {
      return this.userProfile;
    }

    if (!window.google || !window.google.accounts) {
      throw new Error('Google認証スクリプトの読み込み中です。数秒後に再試行してください。');
    }

    return new Promise((resolve, reject) => {
      this.tokenClient = window.google.accounts.oauth2.initTokenClient({
        client_id: clientId,
        scope: DRIVE_SCOPE,
        callback: async (resp) => {
          if (resp.error) {
            reject(new Error(`Google認証エラー: ${resp.error}`));
            return;
          }
          this.accessToken = resp.access_token;
          const expiresInSec = Number(resp.expires_in) || 3500;
          this.tokenExpiresAt = Date.now() + expiresInSec * 1000;
          try {
            const infoRes = await fetch('https://www.googleapis.com/oauth2/v3/userinfo', {
              headers: { Authorization: `Bearer ${this.accessToken}` }
            });
            this.userProfile = await infoRes.json();
            this._persistAuthToStorage();
            resolve(this.userProfile);
          } catch (err) {
            reject(err);
          }
        }
      });

      this.tokenClient.requestAccessToken({
        prompt: interactive ? 'consent' : '',
        hint: this.userProfile?.email || undefined
      });
    });
  }

  async ensureValidToken() {
    if (this.isTokenValid()) return true;
    if (!this.clientId) return false;
    try {
      await this.authenticate(this.clientId, false);
      return true;
    } catch {
      return false;
    }
  }

  // ========================================================================
  // 3. Google Drive REST API ラッパー（キャッシュ回避 ＆ 自動サイレント再認証付き）
  // ========================================================================
  async _driveFetch(url, options = {}, retried = false) {
    if (!this.isTokenValid() && this.clientId) {
      await this.ensureValidToken();
    }
    if (!this.accessToken) throw new Error('Google未ログインです');

    const headers = new Headers(options.headers || {});
    headers.set('Authorization', `Bearer ${this.accessToken}`);
    const res = await fetch(url, { ...options, headers, cache: 'no-store' });

    if (res.status === 401 && !retried && this.clientId) {
      this.tokenExpiresAt = 0;
      const ok = await this.ensureValidToken();
      if (ok) {
        return this._driveFetch(url, options, true);
      }
    }

    if (!res.ok) {
      const errText = await res.text();
      throw new Error(`Drive API Error (${res.status}): ${errText}`);
    }
    return res;
  }

  async ensureFolderPath(pathString) {
    if (this.folderIdCache.has(pathString)) {
      return this.folderIdCache.get(pathString);
    }
    const parts = pathString.split('/').filter(Boolean);
    let parentId = 'root';
    let currentPath = '';

    for (const part of parts) {
      currentPath += `/${part}`;
      if (this.folderIdCache.has(currentPath)) {
        parentId = this.folderIdCache.get(currentPath);
        continue;
      }
      const q = encodeURIComponent(
        `name='${part.replace(/'/g, "\\'")}' and mimeType='application/vnd.google-apps.folder' and '${parentId}' in parents and trashed=false`
      );
      const listRes = await this._driveFetch(`https://www.googleapis.com/drive/v3/files?q=${q}&fields=files(id,name)`);
      const listJson = await listRes.json();

      if (listJson.files && listJson.files.length > 0) {
        parentId = listJson.files[0].id;
      } else {
        const createRes = await this._driveFetch('https://www.googleapis.com/drive/v3/files', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            name: part,
            mimeType: 'application/vnd.google-apps.folder',
            parents: [parentId]
          })
        });
        const created = await createRes.json();
        parentId = created.id;
      }
      this.folderIdCache.set(currentPath, parentId);
    }
    this.folderIdCache.set(pathString, parentId);
    return parentId;
  }

  async findFileInFolder(folderId, fileName) {
    const q = encodeURIComponent(
      `name='${fileName.replace(/'/g, "\\'")}' and '${folderId}' in parents and trashed=false`
    );
    const res = await this._driveFetch(`https://www.googleapis.com/drive/v3/files?q=${q}&fields=files(id,name,modifiedTime)`);
    const data = await res.json();
    return data.files && data.files.length > 0 ? data.files[0] : null;
  }

  async uploadTextFile(folderPath, fileName, contentStr, mimeType = 'application/json') {
    const folderId = await this.ensureFolderPath(folderPath);
    const existing = await this.findFileInFolder(folderId, fileName);

    const metadata = { name: fileName, mimeType };
    if (!existing) metadata.parents = [folderId];

    const boundary = '-------MyDiarySyncBoundary98765';
    const delimiter = `\r\n--${boundary}\r\n`;
    const closeDelim = `\r\n--${boundary}--`;

    const multipartBody =
      delimiter +
      'Content-Type: application/json; charset=UTF-8\r\n\r\n' +
      JSON.stringify(metadata) +
      delimiter +
      `Content-Type: ${mimeType}; charset=UTF-8\r\n\r\n` +
      contentStr +
      closeDelim;

    const url = existing
      ? `https://www.googleapis.com/upload/drive/v3/files/${existing.id}?uploadType=multipart`
      : 'https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart';

    const res = await this._driveFetch(url, {
      method: existing ? 'PATCH' : 'POST',
      headers: { 'Content-Type': `multipart/related; boundary="${boundary}"` },
      body: multipartBody
    });
    return res.json();
  }

  async uploadMediaBlob(folderPath, fileName, blob) {
    const folderId = await this.ensureFolderPath(folderPath);
    const metadata = {
      name: fileName,
      mimeType: blob.type || 'application/octet-stream',
      parents: [folderId]
    };

    const form = new FormData();
    form.append('metadata', new Blob([JSON.stringify(metadata)], { type: 'application/json' }));
    form.append('file', blob);

    const res = await this._driveFetch('https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&fields=id,name', {
      method: 'POST',
      body: form
    });
    return res.json();
  }

  async downloadFileText(fileId) {
    // Drive CDNキャッシュによる古いJSON取得を防ぐためダミークエリを付与
    const res = await this._driveFetch(`https://www.googleapis.com/drive/v3/files/${fileId}?alt=media&_t=${Date.now()}`);
    return res.text();
  }

  async downloadFileBlob(fileId) {
    const res = await this._driveFetch(`https://www.googleapis.com/drive/v3/files/${fileId}?alt=media`);
    return res.blob();
  }

  // ========================================================================
  // 4. Web Crypto API (AES-GCM) 本文暗号化・復号
  // ========================================================================
  async _deriveAesKey(passphrase, saltUint8) {
    const enc = new TextEncoder();
    const baseKey = await crypto.subtle.importKey('raw', enc.encode(passphrase), 'PBKDF2', false, ['deriveKey']);
    return crypto.subtle.deriveKey(
      { name: 'PBKDF2', salt: saltUint8, iterations: 100000, hash: 'SHA-256' },
      baseKey,
      { name: 'AES-GCM', length: 256 },
      false,
      ['encrypt', 'decrypt']
    );
  }

  async encryptText(plainText, passphrase) {
    if (!plainText || !passphrase) return plainText;
    const salt = crypto.getRandomValues(new Uint8Array(16));
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const key = await this._deriveAesKey(passphrase, salt);
    const cipherBuf = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, new TextEncoder().encode(plainText));
    const combined = new Uint8Array(salt.byteLength + iv.byteLength + cipherBuf.byteLength);
    combined.set(salt, 0);
    combined.set(iv, 16);
    combined.set(new Uint8Array(cipherBuf), 28);
    return `ENC_V1:${btoa(String.fromCharCode(...combined))}`;
  }

  async decryptText(cipherStr, passphrase) {
    if (!cipherStr || !cipherStr.startsWith('ENC_V1:')) return cipherStr;
    if (!passphrase) return '🔒 [暗号化されています：設定画面でパスフレーズを入力してください]';
    try {
      const raw = Uint8Array.from(atob(cipherStr.slice(7)), (c) => c.charCodeAt(0));
      const salt = raw.slice(0, 16);
      const iv = raw.slice(16, 28);
      const data = raw.slice(28);
      const key = await this._deriveAesKey(passphrase, salt);
      const plainBuf = await crypto.subtle.decrypt({ name: 'AES-GCM', iv }, key, data);
      return new TextDecoder().decode(plainBuf);
    } catch {
      return '⚠️ [復号エラー：パスフレーズが一致しません]';
    }
  }

  // ========================================================================
  // 5. 日記エントリの保存・同期（削除完全伝播 ＆ 重複自動クリーンアップ内蔵）
  // ========================================================================
  _deduplicateAndCollectDroppedIds(entriesArray, deletedSet) {
    const bySignature = new Map(); // 'dateTime::bodyHead' -> bestEntry
    for (const item of entriesArray) {
      if (!item || item.deleted || deletedSet.has(item.id)) continue;
      const bodyKey = (item.body || '').trim().slice(0, 80);
      const titleKey = (item.title || '').trim();
      const sig = `${item.dateTime}::${bodyKey || titleKey}`;

      if (!bySignature.has(sig)) {
        bySignature.set(sig, item);
      } else {
        const existing = bySignature.get(sig);
        const existingScore = (existing.media?.length || 0) * 100 + (existing.tags?.length || 0) * 5 + (existing.updatedAt || 0) / 1e13;
        const currentScore = (item.media?.length || 0) * 100 + (item.tags?.length || 0) * 5 + (item.updatedAt || 0) / 1e13;
        if (currentScore > existingScore) {
          deletedSet.add(existing.id);
          bySignature.set(sig, item);
        } else {
          deletedSet.add(item.id);
        }
      }
    }
    return Array.from(bySignature.values());
  }

  async saveEntry(entry, pendingMediaFiles = [], config = {}) {
    const userId = this.getCurrentUserId();
    const record = {
      ...entry,
      userId,
      storageKey: `${userId}::${entry.id}`,
      updatedAt: Date.now()
    };

    await this._idbPut('entries', record);

    for (const mf of pendingMediaFiles) {
      if (mf.originalBlob) await this.cacheMediaLocally(mf.mediaId, mf.originalBlob);
      if (mf.thumbBlob) await this.cacheMediaLocally(`${mf.mediaId}_thumb`, mf.thumbBlob);
    }

    if (!navigator.onLine || !this.isLoggedIn()) {
      await this._idbPut('syncQueue', {
        id: record.id,
        entry: record,
        pendingMediaMeta: pendingMediaFiles.map((m) => ({ mediaId: m.mediaId, fileName: m.fileName })),
        queuedAt: Date.now()
      });
      if ('serviceWorker' in navigator && 'SyncManager' in window) {
        const reg = await navigator.serviceWorker.ready;
        reg.sync.register('sync-diary-entries').catch(() => {});
      }
      return { synced: false, entry: record };
    }

    await this._pushEntryToDrive(record, pendingMediaFiles, config);
    return { synced: true, entry: record };
  }

  async _pushEntryToDrive(record, pendingMediaFiles, config) {
    const rootName = config.driveFolderName || 'MyDiarySync_Data';
    const dt = new Date(record.dateTime || Date.now());
    const yyyy = String(dt.getFullYear());
    const mm = String(dt.getMonth() + 1).padStart(2, '0');
    const mediaFolder = `${rootName}/media/${yyyy}/${mm}`;

    for (const mf of pendingMediaFiles) {
      const targetMedia = (record.media || []).find((m) => m.mediaId === mf.mediaId);
      if (!targetMedia) continue;

      if (mf.originalBlob && !targetMedia.driveFileId) {
        const uploadedOrig = await this.uploadMediaBlob(mediaFolder, mf.fileName, mf.originalBlob);
        targetMedia.driveFileId = uploadedOrig.id;
      }
      if (mf.thumbBlob && !targetMedia.driveThumbId) {
        const uploadedThumb = await this.uploadMediaBlob(mediaFolder, `thumb_${mf.fileName}.jpg`, mf.thumbBlob);
        targetMedia.driveThumbId = uploadedThumb.id;
      }
    }

    await this._idbPut('entries', record);

    const rootId = await this.ensureFolderPath(rootName);
    const jsonFile = await this.findFileInFolder(rootId, 'diary_entries.json');
    let remoteMap = new Map();
    let deletedSet = new Set();

    if (jsonFile) {
      try {
        const raw = await this.downloadFileText(jsonFile.id);
        const parsed = JSON.parse(raw);
        (parsed.entries || []).forEach((e) => remoteMap.set(e.id, e));
        (parsed.deletedIds || []).forEach((id) => deletedSet.add(id));
      } catch (e) {
        console.warn('Remote JSON parse fallback:', e);
      }
    }

    if (record.deleted) {
      deletedSet.add(record.id);
      remoteMap.delete(record.id);
    } else {
      deletedSet.delete(record.id);
      const entryForDrive = { ...record };
      delete entryForDrive.storageKey;
      delete entryForDrive.userId;
      if (config.encryptBody && config.encryptPassphrase && entryForDrive.body) {
        entryForDrive.body = await this.encryptText(entryForDrive.body, config.encryptPassphrase);
      }
      remoteMap.set(entryForDrive.id, entryForDrive);
    }

    const localEntries = await this.getAllLocalEntries(config, true);
    for (const le of localEntries) {
      if (le.deleted) {
        deletedSet.add(le.id);
        remoteMap.delete(le.id);
        continue;
      }
      if (deletedSet.has(le.id)) continue;

      const existingRemote = remoteMap.get(le.id);
      if (!existingRemote || le.updatedAt > existingRemote.updatedAt) {
        const copy = { ...le };
        delete copy.storageKey;
        delete copy.userId;
        if (config.encryptBody && config.encryptPassphrase && copy.body) {
          copy.body = await this.encryptText(copy.body, config.encryptPassphrase);
        }
        remoteMap.set(copy.id, copy);
      }
    }

    const deduplicated = this._deduplicateAndCollectDroppedIds(Array.from(remoteMap.values()), deletedSet);
    const mergedList = deduplicated.sort((a, b) => new Date(b.dateTime) - new Date(a.dateTime));

    await this.uploadTextFile(
      rootName,
      'diary_entries.json',
      JSON.stringify({
        version: '07',
        updatedAt: Date.now(),
        deletedIds: Array.from(deletedSet),
        entries: mergedList
      }, null, 2),
      'application/json'
    );

    if (config.readableMarkdown && !record.deleted) {
      const mdFolder = `${rootName}/Readable_Markdown/${yyyy}-${mm}`;
      const safeTitle = (record.title || '無題').replace(/[\\/:*?"<>|]/g, '_').slice(0, 30);
      const mdName = `${record.dateTime.slice(0, 10)}_${safeTitle}.md`;
      const spotsText = (record.spots || []).map((s) => `- 📍 ${s.label || '地点'} (${s.lat.toFixed(5)}, ${s.lng.toFixed(5)})`).join('\n');
      const mdContent = [
        `# ${record.title || '無題の日記'}`,
        `- **日時**: ${record.dateTime.replace('T', ' ')}`,
        `- **気分 / 天気**: ${record.mood || ''} / ${record.weather || ''}`,
        `- **タグ**: ${(record.tags || []).map((t) => `#${t}`).join(' ')}`,
        spotsText ? `\n### 訪問スポット\n${spotsText}` : '',
        `\n---\n\n${record.body || ''}\n`
      ].filter(Boolean).join('\n');

      await this.uploadTextFile(mdFolder, mdName, mdContent, 'text/markdown');
    }

    await this._idbDelete('syncQueue', record.id);
  }

  async syncAllEntries(config = {}) {
    if (!this.isLoggedIn() || !navigator.onLine) {
      return this.getAllLocalEntries(config);
    }

    const userId = this.getCurrentUserId();
    const rootName = config.driveFolderName || 'MyDiarySync_Data';
    const rootId = await this.ensureFolderPath(rootName);

    // 1. 未送信キューを先に消化
    const queueItems = await this._idbGetAll('syncQueue');
    for (const qItem of queueItems) {
      const mediaBlobs = [];
      for (const meta of qItem.pendingMediaMeta || []) {
        const orig = await this.getCachedMediaBlob(meta.mediaId);
        const thumb = await this.getCachedMediaBlob(`${meta.mediaId}_thumb`);
        mediaBlobs.push({ mediaId: meta.mediaId, fileName: meta.fileName, originalBlob: orig, thumbBlob: thumb });
      }
      await this._pushEntryToDrive(qItem.entry, mediaBlobs, config);
    }

    // 2. ローカルの全エントリ（deleted: true 含む）を取得
    const jsonFile = await this.findFileInFolder(rootId, 'diary_entries.json');
    const localRaw = await this.getAllLocalEntries(config, true);
    const mergedMap = new Map();
    const deletedSet = new Set();
    let needsDrivePush = false;

    localRaw.forEach((e) => {
      if (e.deleted) {
        deletedSet.add(e.id);
      } else {
        mergedMap.set(e.id, e);
      }
    });

    // 3. Drive側の JSON と双方向マージ
    if (jsonFile) {
      const text = await this.downloadFileText(jsonFile.id);
      const parsed = JSON.parse(text);
      const remoteDeletedIds = new Set(parsed.deletedIds || []);

      // ローカルにあってDriveのdeletedIdsに未登録の削除IDがあればDriveへ書き戻す必要あり
      for (const localDelId of deletedSet) {
        if (!remoteDeletedIds.has(localDelId)) {
          needsDrivePush = true;
        }
      }
      remoteDeletedIds.forEach((id) => deletedSet.add(id));

      for (const remoteEntry of parsed.entries || []) {
        if (deletedSet.has(remoteEntry.id)) {
          needsDrivePush = true;
          continue;
        }
        if (remoteEntry.body && remoteEntry.body.startsWith('ENC_V1:')) {
          remoteEntry.body = await this.decryptText(remoteEntry.body, config.encryptPassphrase);
        }
        const localMatch = mergedMap.get(remoteEntry.id);
        if (!localMatch || remoteEntry.updatedAt >= localMatch.updatedAt) {
          mergedMap.set(remoteEntry.id, {
            ...remoteEntry,
            userId,
            storageKey: `${userId}::${remoteEntry.id}`
          });
        } else if (localMatch.updatedAt > remoteEntry.updatedAt) {
          needsDrivePush = true;
        }
      }
    }

    // 4. 重複記事を自動検出・統合して余分なIDをdeletedSetへ追加
    const beforeDedupCount = mergedMap.size;
    const deduplicatedList = this._deduplicateAndCollectDroppedIds(Array.from(mergedMap.values()), deletedSet);
    if (deduplicatedList.length < beforeDedupCount) {
      needsDrivePush = true;
    }

    // 5. ローカルIndexedDBを完全にクリーンアップ・同期
    const allLocalKeys = await this._idbGetAll('entries');
    for (const rec of allLocalKeys) {
      if (rec.userId === userId && deletedSet.has(rec.id)) {
        await this._idbDelete('entries', rec.storageKey);
      }
    }
    for (const entry of deduplicatedList) {
      await this._idbPut('entries', {
        ...entry,
        userId,
        storageKey: `${userId}::${entry.id}`
      });
    }

    // 6. 削除や重複整理が発生していたらDrive側のdiary_entries.jsonも即座に上書き更新
    if (!jsonFile || needsDrivePush) {
      const cleanList = await Promise.all(deduplicatedList.map(async (item) => {
        const copy = { ...item };
        delete copy.storageKey;
        delete copy.userId;
        if (config.encryptBody && config.encryptPassphrase && copy.body) {
          copy.body = await this.encryptText(copy.body, config.encryptPassphrase);
        }
        return copy;
      }));

      await this.uploadTextFile(
        rootName,
        'diary_entries.json',
        JSON.stringify({
          version: '07',
          updatedAt: Date.now(),
          deletedIds: Array.from(deletedSet),
          entries: cleanList.sort((a, b) => new Date(b.dateTime) - new Date(a.dateTime))
        }, null, 2),
        'application/json'
      );
    }

    return deduplicatedList.sort((a, b) => new Date(b.dateTime) - new Date(a.dateTime));
  }

  async getAllLocalEntries(config = {}, includeDeleted = false) {
    const userId = this.getCurrentUserId();
    const all = await this._idbGetAll('entries');
    const mine = all.filter((e) => e.userId === userId && (includeDeleted || !e.deleted));
    for (const item of mine) {
      if (item.body && item.body.startsWith('ENC_V1:')) {
        item.body = await this.decryptText(item.body, config.encryptPassphrase);
      }
    }
    return mine.sort((a, b) => new Date(b.dateTime) - new Date(a.dateTime));
  }

  async getPendingQueueCount() {
    const q = await this._idbGetAll('syncQueue');
    return q.length;
  }

  // ========================================================================
  // 6. メディアキャッシュ取得
  // ========================================================================
  async cacheMediaLocally(mediaId, blob) {
    await this._idbPut('mediaCache', { mediaId, blob, cachedAt: Date.now() });
  }

  async getCachedMediaBlob(mediaId) {
    const rec = await this._idbGet('mediaCache', mediaId);
    return rec ? rec.blob : null;
  }

  async getMediaObjectUrl(mediaId, driveFileId = null) {
    let blob = await this.getCachedMediaBlob(mediaId);
    if (!blob && driveFileId && this.isLoggedIn() && navigator.onLine) {
      try {
        blob = await this.downloadFileBlob(driveFileId);
        await this.cacheMediaLocally(mediaId, blob);
      } catch (e) {
        console.warn('Drive media download failed:', e);
      }
    }
    return blob ? URL.createObjectURL(blob) : null;
  }

  // ========================================================================
  // 7. IndexedDB プリミティブ操作
  // ========================================================================
  _idbPut(storeName, value) {
    return new Promise((resolve, reject) => {
      const tx = this.db.transaction(storeName, 'readwrite');
      tx.objectStore(storeName).put(value);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
  }

  _idbGet(storeName, key) {
    return new Promise((resolve, reject) => {
      const tx = this.db.transaction(storeName, 'readonly');
      const req = tx.objectStore(storeName).get(key);
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
  }

  _idbGetAll(storeName) {
    return new Promise((resolve, reject) => {
      const tx = this.db.transaction(storeName, 'readonly');
      const req = tx.objectStore(storeName).getAll();
      req.onsuccess = () => resolve(req.result || []);
      req.onerror = () => reject(req.error);
    });
  }

  _idbDelete(storeName, key) {
    return new Promise((resolve, reject) => {
      const tx = this.db.transaction(storeName, 'readwrite');
      tx.objectStore(storeName).delete(key);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
  }
}
export class StorageDriveManager {
  constructor() {
    this.db = null;
    this.accessToken = null;
    this.tokenExpiresAt = 0;
    this.userProfile = null;
    this.tokenClient = null;
    this.clientId = null;
    this.folderIdCache = new Map();
    this._restoreAuthFromStorage();
  }

  // ========================================================================
  // 0. ログイン状態の永続保存・復元（F5更新後もログアウトするまで維持）
  // ========================================================================
  _restoreAuthFromStorage() {
    try {
      const raw = localStorage.getItem(AUTH_STORAGE_KEY);
      if (!raw) return;
      const saved = JSON.parse(raw);
      if (saved && saved.accessToken) {
        this.accessToken = saved.accessToken;
        this.tokenExpiresAt = saved.tokenExpiresAt || 0;
        this.userProfile = saved.userProfile || null;
      }
    } catch {
      // ignore
    }
  }

  _persistAuthToStorage() {
    try {
      localStorage.setItem(AUTH_STORAGE_KEY, JSON.stringify({
        accessToken: this.accessToken,
        tokenExpiresAt: this.tokenExpiresAt,
        userProfile: this.userProfile
      }));
    } catch {
      // ignore
    }
  }

  logout() {
    if (this.accessToken && window.google?.accounts?.oauth2) {
      try {
        window.google.accounts.oauth2.revoke(this.accessToken, () => {});
      } catch {/* ignore */}
    }
    this.accessToken = null;
    this.tokenExpiresAt = 0;
    this.userProfile = null;
    this.folderIdCache.clear();
    localStorage.removeItem(AUTH_STORAGE_KEY);
  }

  // ========================================================================
  // 1. IndexedDB 初期化
  // ========================================================================
  async init() {
    return new Promise((resolve, reject) => {
      const req = indexedDB.open(DB_NAME, DB_VERSION);
      req.onupgradeneeded = (e) => {
        const db = e.target.result;
        if (!db.objectStoreNames.contains('entries')) {
          const store = db.createObjectStore('entries', { keyPath: 'storageKey' });
          store.createIndex('userId', 'userId', { unique: false });
          store.createIndex('dateTime', 'dateTime', { unique: false });
        }
        if (!db.objectStoreNames.contains('syncQueue')) {
          db.createObjectStore('syncQueue', { keyPath: 'id' });
        }
        if (!db.objectStoreNames.contains('mediaCache')) {
          db.createObjectStore('mediaCache', { keyPath: 'mediaId' });
        }
      };
      req.onsuccess = () => {
        this.db = req.result;
        resolve();
      };
      req.onerror = () => reject(req.error);
    });
  }

  getCurrentUserId() {
    return this.userProfile?.sub || 'local_default_user';
  }

  isLoggedIn() {
    return Boolean(this.accessToken);
  }

  isTokenValid() {
    return Boolean(this.accessToken && Date.now() < this.tokenExpiresAt - 60000);
  }

  // ========================================================================
  // 2. Google Identity Services 認証 ＆ 期限切れ自動サイレント更新
  // ========================================================================
  async authenticate(clientId, interactive = true) {
    if (!clientId) throw new Error('設定画面で Google OAuth クライアントID を入力してください。');
    this.clientId = clientId;

    if (this.isTokenValid() && this.userProfile) {
      return this.userProfile;
    }

    if (!window.google || !window.google.accounts) {
      throw new Error('Google認証スクリプトの読み込み中です。数秒後に再試行してください。');
    }

    return new Promise((resolve, reject) => {
      this.tokenClient = window.google.accounts.oauth2.initTokenClient({
        client_id: clientId,
        scope: DRIVE_SCOPE,
        callback: async (resp) => {
          if (resp.error) {
            reject(new Error(`Google認証エラー: ${resp.error}`));
            return;
          }
          this.accessToken = resp.access_token;
          const expiresInSec = Number(resp.expires_in) || 3500;
          this.tokenExpiresAt = Date.now() + expiresInSec * 1000;
          try {
            const infoRes = await fetch('https://www.googleapis.com/oauth2/v3/userinfo', {
              headers: { Authorization: `Bearer ${this.accessToken}` }
            });
            this.userProfile = await infoRes.json();
            this._persistAuthToStorage();
            resolve(this.userProfile);
          } catch (err) {
            reject(err);
          }
        }
      });

      this.tokenClient.requestAccessToken({
        prompt: interactive ? 'consent' : '',
        hint: this.userProfile?.email || undefined
      });
    });
  }

  async ensureValidToken() {
    if (this.isTokenValid()) return true;
    if (!this.clientId) return false;
    try {
      await this.authenticate(this.clientId, false);
      return true;
    } catch {
      return false;
    }
  }

  // ========================================================================
  // 3. Google Drive REST API ラッパー（401時の自動サイレント再認証付き）
  // ========================================================================
  async _driveFetch(url, options = {}, retried = false) {
    if (!this.isTokenValid() && this.clientId) {
      await this.ensureValidToken();
    }
    if (!this.accessToken) throw new Error('Google未ログインです');

    const headers = new Headers(options.headers || {});
    headers.set('Authorization', `Bearer ${this.accessToken}`);
    const res = await fetch(url, { ...options, headers });

    if (res.status === 401 && !retried && this.clientId) {
      this.tokenExpiresAt = 0;
      const ok = await this.ensureValidToken();
      if (ok) {
        return this._driveFetch(url, options, true);
      }
    }

    if (!res.ok) {
      const errText = await res.text();
      throw new Error(`Drive API Error (${res.status}): ${errText}`);
    }
    return res;
  }

  async ensureFolderPath(pathString) {
    if (this.folderIdCache.has(pathString)) {
      return this.folderIdCache.get(pathString);
    }
    const parts = pathString.split('/').filter(Boolean);
    let parentId = 'root';
    let currentPath = '';

    for (const part of parts) {
      currentPath += `/${part}`;
      if (this.folderIdCache.has(currentPath)) {
        parentId = this.folderIdCache.get(currentPath);
        continue;
      }
      const q = encodeURIComponent(
        `name='${part.replace(/'/g, "\\'")}' and mimeType='application/vnd.google-apps.folder' and '${parentId}' in parents and trashed=false`
      );
      const listRes = await this._driveFetch(`https://www.googleapis.com/drive/v3/files?q=${q}&fields=files(id,name)`);
      const listJson = await listRes.json();

      if (listJson.files && listJson.files.length > 0) {
        parentId = listJson.files[0].id;
      } else {
        const createRes = await this._driveFetch('https://www.googleapis.com/drive/v3/files', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            name: part,
            mimeType: 'application/vnd.google-apps.folder',
            parents: [parentId]
          })
        });
        const created = await createRes.json();
        parentId = created.id;
      }
      this.folderIdCache.set(currentPath, parentId);
    }
    this.folderIdCache.set(pathString, parentId);
    return parentId;
  }

  async findFileInFolder(folderId, fileName) {
    const q = encodeURIComponent(
      `name='${fileName.replace(/'/g, "\\'")}' and '${folderId}' in parents and trashed=false`
    );
    const res = await this._driveFetch(`https://www.googleapis.com/drive/v3/files?q=${q}&fields=files(id,name,modifiedTime)`);
    const data = await res.json();
    return data.files && data.files.length > 0 ? data.files[0] : null;
  }

  async uploadTextFile(folderPath, fileName, contentStr, mimeType = 'application/json') {
    const folderId = await this.ensureFolderPath(folderPath);
    const existing = await this.findFileInFolder(folderId, fileName);

    const metadata = { name: fileName, mimeType };
    if (!existing) metadata.parents = [folderId];

    const boundary = '-------MyDiarySyncBoundary98765';
    const delimiter = `\r\n--${boundary}\r\n`;
    const closeDelim = `\r\n--${boundary}--`;

    const multipartBody =
      delimiter +
      'Content-Type: application/json; charset=UTF-8\r\n\r\n' +
      JSON.stringify(metadata) +
      delimiter +
      `Content-Type: ${mimeType}; charset=UTF-8\r\n\r\n` +
      contentStr +
      closeDelim;

    const url = existing
      ? `https://www.googleapis.com/upload/drive/v3/files/${existing.id}?uploadType=multipart`
      : 'https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart';

    const res = await this._driveFetch(url, {
      method: existing ? 'PATCH' : 'POST',
      headers: { 'Content-Type': `multipart/related; boundary="${boundary}"` },
      body: multipartBody
    });
    return res.json();
  }

  async uploadMediaBlob(folderPath, fileName, blob) {
    const folderId = await this.ensureFolderPath(folderPath);
    const metadata = {
      name: fileName,
      mimeType: blob.type || 'application/octet-stream',
      parents: [folderId]
    };

    const form = new FormData();
    form.append('metadata', new Blob([JSON.stringify(metadata)], { type: 'application/json' }));
    form.append('file', blob);

    const res = await this._driveFetch('https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&fields=id,name', {
      method: 'POST',
      body: form
    });
    return res.json();
  }

  async downloadFileText(fileId) {
    const res = await this._driveFetch(`https://www.googleapis.com/drive/v3/files/${fileId}?alt=media`);
    return res.text();
  }

  async downloadFileBlob(fileId) {
    const res = await this._driveFetch(`https://www.googleapis.com/drive/v3/files/${fileId}?alt=media`);
    return res.blob();
  }

  // ========================================================================
  // 4. Web Crypto API (AES-GCM) 本文暗号化・復号
  // ========================================================================
  async _deriveAesKey(passphrase, saltUint8) {
    const enc = new TextEncoder();
    const baseKey = await crypto.subtle.importKey('raw', enc.encode(passphrase), 'PBKDF2', false, ['deriveKey']);
    return crypto.subtle.deriveKey(
      { name: 'PBKDF2', salt: saltUint8, iterations: 100000, hash: 'SHA-256' },
      baseKey,
      { name: 'AES-GCM', length: 256 },
      false,
      ['encrypt', 'decrypt']
    );
  }

  async encryptText(plainText, passphrase) {
    if (!plainText || !passphrase) return plainText;
    const salt = crypto.getRandomValues(new Uint8Array(16));
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const key = await this._deriveAesKey(passphrase, salt);
    const cipherBuf = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, new TextEncoder().encode(plainText));
    const combined = new Uint8Array(salt.byteLength + iv.byteLength + cipherBuf.byteLength);
    combined.set(salt, 0);
    combined.set(iv, 16);
    combined.set(new Uint8Array(cipherBuf), 28);
    return `ENC_V1:${btoa(String.fromCharCode(...combined))}`;
  }

  async decryptText(cipherStr, passphrase) {
    if (!cipherStr || !cipherStr.startsWith('ENC_V1:')) return cipherStr;
    if (!passphrase) return '🔒 [暗号化されています：設定画面でパスフレーズを入力してください]';
    try {
      const raw = Uint8Array.from(atob(cipherStr.slice(7)), (c) => c.charCodeAt(0));
      const salt = raw.slice(0, 16);
      const iv = raw.slice(16, 28);
      const data = raw.slice(28);
      const key = await this._deriveAesKey(passphrase, salt);
      const plainBuf = await crypto.subtle.decrypt({ name: 'AES-GCM', iv }, key, data);
      return new TextDecoder().decode(plainBuf);
    } catch {
      return '⚠️ [復号エラー：パスフレーズが一致しません]';
    }
  }

  // ========================================================================
  // 5. 日記エントリの保存・同期（差分マージ ＋ 削除伝播対応）
  // ========================================================================
  async saveEntry(entry, pendingMediaFiles = [], config = {}) {
    const userId = this.getCurrentUserId();
    const record = {
      ...entry,
      userId,
      storageKey: `${userId}::${entry.id}`,
      updatedAt: Date.now()
    };

    await this._idbPut('entries', record);

    for (const mf of pendingMediaFiles) {
      if (mf.originalBlob) await this.cacheMediaLocally(mf.mediaId, mf.originalBlob);
      if (mf.thumbBlob) await this.cacheMediaLocally(`${mf.mediaId}_thumb`, mf.thumbBlob);
    }

    if (!navigator.onLine || !this.isLoggedIn()) {
      await this._idbPut('syncQueue', {
        id: record.id,
        entry: record,
        pendingMediaMeta: pendingMediaFiles.map((m) => ({ mediaId: m.mediaId, fileName: m.fileName })),
        queuedAt: Date.now()
      });
      if ('serviceWorker' in navigator && 'SyncManager' in window) {
        const reg = await navigator.serviceWorker.ready;
        reg.sync.register('sync-diary-entries').catch(() => {});
      }
      return { synced: false, entry: record };
    }

    await this._pushEntryToDrive(record, pendingMediaFiles, config);
    return { synced: true, entry: record };
  }

  async _pushEntryToDrive(record, pendingMediaFiles, config) {
    const rootName = config.driveFolderName || 'MyDiarySync_Data';
    const dt = new Date(record.dateTime || Date.now());
    const yyyy = String(dt.getFullYear());
    const mm = String(dt.getMonth() + 1).padStart(2, '0');
    const mediaFolder = `${rootName}/media/${yyyy}/${mm}`;

    for (const mf of pendingMediaFiles) {
      const targetMedia = (record.media || []).find((m) => m.mediaId === mf.mediaId);
      if (!targetMedia) continue;

      if (mf.originalBlob && !targetMedia.driveFileId) {
        const uploadedOrig = await this.uploadMediaBlob(mediaFolder, mf.fileName, mf.originalBlob);
        targetMedia.driveFileId = uploadedOrig.id;
      }
      if (mf.thumbBlob && !targetMedia.driveThumbId) {
        const uploadedThumb = await this.uploadMediaBlob(mediaFolder, `thumb_${mf.fileName}.jpg`, mf.thumbBlob);
        targetMedia.driveThumbId = uploadedThumb.id;
      }
    }

    await this._idbPut('entries', record);

    const rootId = await this.ensureFolderPath(rootName);
    const jsonFile = await this.findFileInFolder(rootId, 'diary_entries.json');
    let remoteMap = new Map();
    let deletedSet = new Set();

    if (jsonFile) {
      try {
        const raw = await this.downloadFileText(jsonFile.id);
        const parsed = JSON.parse(raw);
        (parsed.entries || []).forEach((e) => remoteMap.set(e.id, e));
        (parsed.deletedIds || []).forEach((id) => deletedSet.add(id));
      } catch (e) {
        console.warn('Remote JSON parse fallback:', e);
      }
    }

    if (record.deleted) {
      deletedSet.add(record.id);
      remoteMap.delete(record.id);
    } else {
      deletedSet.delete(record.id);
      const entryForDrive = { ...record };
      delete entryForDrive.storageKey;
      delete entryForDrive.userId;
      if (config.encryptBody && config.encryptPassphrase && entryForDrive.body) {
        entryForDrive.body = await this.encryptText(entryForDrive.body, config.encryptPassphrase);
      }
      remoteMap.set(entryForDrive.id, entryForDrive);
    }

    const localEntries = await this.getAllLocalEntries(config, true);
    for (const le of localEntries) {
      if (le.deleted) {
        deletedSet.add(le.id);
        remoteMap.delete(le.id);
        continue;
      }
      if (deletedSet.has(le.id)) continue;

      const existingRemote = remoteMap.get(le.id);
      if (!existingRemote || le.updatedAt > existingRemote.updatedAt) {
        const copy = { ...le };
        delete copy.storageKey;
        delete copy.userId;
        if (config.encryptBody && config.encryptPassphrase && copy.body) {
          copy.body = await this.encryptText(copy.body, config.encryptPassphrase);
        }
        remoteMap.set(copy.id, copy);
      }
    }

    const mergedList = Array.from(remoteMap.values())
      .filter((e) => !e.deleted && !deletedSet.has(e.id))
      .sort((a, b) => new Date(b.dateTime) - new Date(a.dateTime));

    await this.uploadTextFile(
      rootName,
      'diary_entries.json',
      JSON.stringify({
        version: '06',
        updatedAt: Date.now(),
        deletedIds: Array.from(deletedSet),
        entries: mergedList
      }, null, 2),
      'application/json'
    );

    if (config.readableMarkdown && !record.deleted) {
      const mdFolder = `${rootName}/Readable_Markdown/${yyyy}-${mm}`;
      const safeTitle = (record.title || '無題').replace(/[\\/:*?"<>|]/g, '_').slice(0, 30);
      const mdName = `${record.dateTime.slice(0, 10)}_${safeTitle}.md`;
      const spotsText = (record.spots || []).map((s) => `- 📍 ${s.label || '地点'} (${s.lat.toFixed(5)}, ${s.lng.toFixed(5)})`).join('\n');
      const mdContent = [
        `# ${record.title || '無題の日記'}`,
        `- **日時**: ${record.dateTime.replace('T', ' ')}`,
        `- **気分 / 天気**: ${record.mood || ''} / ${record.weather || ''}`,
        `- **タグ**: ${(record.tags || []).map((t) => `#${t}`).join(' ')}`,
        spotsText ? `\n### 訪問スポット\n${spotsText}` : '',
        `\n---\n\n${record.body || ''}\n`
      ].filter(Boolean).join('\n');

      await this.uploadTextFile(mdFolder, mdName, mdContent, 'text/markdown');
    }

    await this._idbDelete('syncQueue', record.id);
  }

  async syncAllEntries(config = {}) {
    if (!this.isLoggedIn() || !navigator.onLine) {
      return this.getAllLocalEntries(config);
    }

    const userId = this.getCurrentUserId();
    const rootName = config.driveFolderName || 'MyDiarySync_Data';
    const rootId = await this.ensureFolderPath(rootName);

    const queueItems = await this._idbGetAll('syncQueue');
    for (const qItem of queueItems) {
      const mediaBlobs = [];
      for (const meta of qItem.pendingMediaMeta || []) {
        const orig = await this.getCachedMediaBlob(meta.mediaId);
        const thumb = await this.getCachedMediaBlob(`${meta.mediaId}_thumb`);
        mediaBlobs.push({ mediaId: meta.mediaId, fileName: meta.fileName, originalBlob: orig, thumbBlob: thumb });
      }
      await this._pushEntryToDrive(qItem.entry, mediaBlobs, config);
    }

    const jsonFile = await this.findFileInFolder(rootId, 'diary_entries.json');
    const localRaw = await this.getAllLocalEntries(config, true);
    const mergedMap = new Map();
    const deletedSet = new Set();

    localRaw.forEach((e) => {
      if (e.deleted) deletedSet.add(e.id);
      else mergedMap.set(e.id, e);
    });

    if (jsonFile) {
      const text = await this.downloadFileText(jsonFile.id);
      const parsed = JSON.parse(text);
      (parsed.deletedIds || []).forEach((id) => deletedSet.add(id));

      for (const remoteEntry of parsed.entries || []) {
        if (deletedSet.has(remoteEntry.id)) continue;
        if (remoteEntry.body && remoteEntry.body.startsWith('ENC_V1:')) {
          remoteEntry.body = await this.decryptText(remoteEntry.body, config.encryptPassphrase);
        }
        const localMatch = mergedMap.get(remoteEntry.id);
        if (!localMatch || remoteEntry.updatedAt >= localMatch.updatedAt) {
          mergedMap.set(remoteEntry.id, {
            ...remoteEntry,
            userId,
            storageKey: `${userId}::${remoteEntry.id}`
          });
        }
      }
    }

    // Drive側で削除された記事をローカルDBからも確実に消去
    for (const delId of deletedSet) {
      mergedMap.delete(delId);
      await this._idbDelete('entries', `${userId}::${delId}`);
    }

    const finalEntries = Array.from(mergedMap.values()).filter((e) => !e.deleted);
    for (const entry of finalEntries) {
      await this._idbPut('entries', entry);
    }

    if (!jsonFile && finalEntries.length > 0) {
      const cleanList = finalEntries.map(({ storageKey, userId: uid, ...rest }) => rest);
      await this.uploadTextFile(
        rootName,
        'diary_entries.json',
        JSON.stringify({
          version: '06',
          updatedAt: Date.now(),
          deletedIds: Array.from(deletedSet),
          entries: cleanList
        }, null, 2),
        'application/json'
      );
    }

    return finalEntries.sort((a, b) => new Date(b.dateTime) - new Date(a.dateTime));
  }

  async getAllLocalEntries(config = {}, includeDeleted = false) {
    const userId = this.getCurrentUserId();
    const all = await this._idbGetAll('entries');
    const mine = all.filter((e) => e.userId === userId && (includeDeleted || !e.deleted));
    for (const item of mine) {
      if (item.body && item.body.startsWith('ENC_V1:')) {
        item.body = await this.decryptText(item.body, config.encryptPassphrase);
      }
    }
    return mine.sort((a, b) => new Date(b.dateTime) - new Date(a.dateTime));
  }

  async getPendingQueueCount() {
    const q = await this._idbGetAll('syncQueue');
    return q.length;
  }

  // ========================================================================
  // 6. メディアキャッシュ取得
  // ========================================================================
  async cacheMediaLocally(mediaId, blob) {
    await this._idbPut('mediaCache', { mediaId, blob, cachedAt: Date.now() });
  }

  async getCachedMediaBlob(mediaId) {
    const rec = await this._idbGet('mediaCache', mediaId);
    return rec ? rec.blob : null;
  }

  async getMediaObjectUrl(mediaId, driveFileId = null) {
    let blob = await this.getCachedMediaBlob(mediaId);
    if (!blob && driveFileId && this.isLoggedIn() && navigator.onLine) {
      try {
        blob = await this.downloadFileBlob(driveFileId);
        await this.cacheMediaLocally(mediaId, blob);
      } catch (e) {
        console.warn('Drive media download failed:', e);
      }
    }
    return blob ? URL.createObjectURL(blob) : null;
  }

  // ========================================================================
  // 7. IndexedDB プリミティブ操作
  // ========================================================================
  _idbPut(storeName, value) {
    return new Promise((resolve, reject) => {
      const tx = this.db.transaction(storeName, 'readwrite');
      tx.objectStore(storeName).put(value);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
  }

  _idbGet(storeName, key) {
    return new Promise((resolve, reject) => {
      const tx = this.db.transaction(storeName, 'readonly');
      const req = tx.objectStore(storeName).get(key);
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
  }

  _idbGetAll(storeName) {
    return new Promise((resolve, reject) => {
      const tx = this.db.transaction(storeName, 'readonly');
      const req = tx.objectStore(storeName).getAll();
      req.onsuccess = () => resolve(req.result || []);
      req.onerror = () => reject(req.error);
    });
  }

  _idbDelete(storeName, key) {
    return new Promise((resolve, reject) => {
      const tx = this.db.transaction(storeName, 'readwrite');
      tx.objectStore(storeName).delete(key);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
  }
}
