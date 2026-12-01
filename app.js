/**
 * MyDiarySync ver09 - app.js (完全版)
 * - 天気・気持ちデフォルト「なし」対応
 * - 指定フォルダ内から「今編集中（作成中）の日記の日付（日本時間・EXIF撮影日時優先）」に撮影された写真・動画だけを厳密抽出
 * - スマホ最適化エディタ（日時・気分天気オプション・タイトル・大型本文・コンパクト写真候補・複数選択タグピッカー）
 * - 本文中の ![media](ID) によるブログ風「文章・画像・文章・画像」交互レイアウト
 */

import { StorageDriveManager } from './storage-drive.js';
import { AiJournalService } from './ai-service.js';

const storage = new StorageDriveManager();
const aiService = new AiJournalService();

const state = {
  entries: [],
  filteredEntries: [],
  config: loadConfig(),
  calYear: new Date().getFullYear(),
  calMonth: new Date().getMonth(),
  selectedDateFilter: null,
  selectedTagFilter: null,
  galleryMode: false,
  editingEntryId: null,
  editorSelectedTags: new Set(),
  editorMedia: [],
  pendingUploadFiles: [],
  editorSpots: [],
  photoDirHandle: null,
  dayCandidateFiles: [],
  scanToken: 0, // 日付変更時の連続スキャン競合防止用トークン
  miniMap: null,
  fullMap: null,
  editorMap: null,
  miniMapLayer: null,
  fullMapLayer: null,
  editorMapLayer: null,
  activeDetailEntry: null
};

// ==========================================================================
// 1. 初期化・Service Worker登録・ロック画面・永続ログイン復元
// ==========================================================================
document.addEventListener('DOMContentLoaded', async () => {
  registerServiceWorker();
  await storage.init();
  populateSettingsForm();
  bindAllEvents();
  initMaps();

  await restorePhotoFolderHandle();

  if (state.config.appPin || state.config.webAuthnCredId) {
    document.getElementById('lockScreen').classList.remove('hidden');
  }

  state.entries = await storage.getAllLocalEntries(state.config);
  refreshAllViews();
  updateSyncBadge();

  await checkIncomingShareTarget();

  if (state.config.googleClientId) {
    storage.clientId = state.config.googleClientId;
    if (storage.isLoggedIn()) {
      updateAuthUiLoggedIn();
      setTimeout(() => {
        storage.ensureValidToken()
          .then((ok) => { if (ok) handleManualSync(); })
          .catch(() => {});
      }, 600);
    } else {
      setTimeout(() => {
        storage.authenticate(state.config.googleClientId, false)
          .then(() => onAuthSuccess())
          .catch(() => {});
      }, 800);
    }
  }
});

function registerServiceWorker() {
  if ('serviceWorker' in navigator) {
    navigator.serviceWorker.register('./sw.js').catch((err) => {
      console.warn('SW registration failed:', err);
    });
    navigator.serviceWorker.addEventListener('message', (event) => {
      if (event.data?.type === 'TRIGGER_DRIVE_SYNC') {
        handleManualSync();
      }
    });
  }
}

function loadConfig() {
  try {
    const raw = localStorage.getItem('mydiarysync_config_v01');
    return raw ? JSON.parse(raw) : {
      googleClientId: '',
      driveFolderName: 'MyDiarySync_Data',
      readableMarkdown: true,
      geminiApiKey: '',
      geminiModel: 'gemini-2.5-flash',
      encryptBody: false,
      encryptPassphrase: '',
      appPin: '',
      webAuthnCredId: ''
    };
  } catch {
    return {};
  }
}

function saveConfigToLocal(cfg) {
  state.config = { ...state.config, ...cfg };
  localStorage.setItem('mydiarysync_config_v01', JSON.stringify(state.config));
}

// ==========================================================================
// 2. イベントバインディング一式
// ==========================================================================
function bindAllEvents() {
  document.getElementById('btnUnlockPin').addEventListener('click', () => {
    const input = document.getElementById('inputUnlockPin').value;
    if (input && input === state.config.appPin) {
      document.getElementById('lockScreen').classList.add('hidden');
      document.getElementById('inputUnlockPin').value = '';
    } else {
      showToast('PINが一致しません', 'danger');
    }
  });
  document.getElementById('btnUnlockBio').addEventListener('click', unlockWithWebAuthn);

  document.getElementById('btnGoogleAuth').addEventListener('click', async () => {
    try {
      await storage.authenticate(state.config.googleClientId, true);
      await onAuthSuccess();
    } catch (err) {
      showToast(err.message, 'danger');
      openModal('settingsModal');
    }
  });
  document.getElementById('btnGoogleLogout').addEventListener('click', () => {
    if (!confirm('Googleアカウントからログアウトしますか？（ローカルにキャッシュされた日記は端末に残ります）')) return;
    storage.logout();
    const authBtn = document.getElementById('btnGoogleAuth');
    authBtn.textContent = 'Googleログイン';
    authBtn.classList.remove('logged-in');
    document.getElementById('btnGoogleLogout').classList.add('hidden');
    updateSyncBadge();
    showToast('ログアウトしました');
  });
  document.getElementById('btnSyncNow').addEventListener('click', handleManualSync);
  document.getElementById('btnOpenSettings').addEventListener('click', () => openModal('settingsModal'));
  document.getElementById('btnAiInsights').addEventListener('click', () => openModal('aiModal'));

  document.querySelectorAll('[data-close]').forEach((btn) => {
    btn.addEventListener('click', () => closeModal(btn.dataset.close));
  });

  document.getElementById('btnPrevMonth').addEventListener('click', () => {
    state.calMonth--;
    if (state.calMonth < 0) { state.calMonth = 11; state.calYear--; }
    renderCalendar();
  });
  document.getElementById('btnNextMonth').addEventListener('click', () => {
    state.calMonth++;
    if (state.calMonth > 11) { state.calMonth = 0; state.calYear++; }
    renderCalendar();
  });

  document.getElementById('btnExpandMap').addEventListener('click', () => switchMobileTab('map', true));
  document.getElementById('btnMapPlaceSearch').addEventListener('click', () => {
    const q = document.getElementById('inputMapPlaceSearch').value;
    searchPlaceAndPan(q, state.fullMap);
  });
  document.getElementById('chkDrawRouteLines').addEventListener('change', () => renderAllMaps());

  document.getElementById('inputSearchKeyword').addEventListener('input', refreshTimeline);
  document.getElementById('selectMoodFilter').addEventListener('change', refreshTimeline);
  document.getElementById('selectMediaFilter').addEventListener('change', refreshTimeline);
  document.getElementById('btnClearFilter').addEventListener('click', () => {
    state.selectedDateFilter = null;
    state.selectedTagFilter = null;
    state.galleryMode = false;
    document.getElementById('inputSearchKeyword').value = '';
    document.getElementById('selectMoodFilter').value = '';
    document.getElementById('selectMediaFilter').value = '';
    refreshTimeline();
    renderCalendar();
    renderTagCloud();
  });
  document.getElementById('btnOpenGalleryMode').addEventListener('click', () => {
    state.galleryMode = !state.galleryMode;
    refreshTimeline();
    if (window.innerWidth <= 1024) switchMobileTab('timeline');
  });

  document.querySelectorAll('.mobile-bottom-nav .nav-item').forEach((btn) => {
    btn.addEventListener('click', () => switchMobileTab(btn.dataset.target));
  });

  document.getElementById('fabNewEntry').addEventListener('click', () => openEditorForNew());
  document.getElementById('entryDateTime').addEventListener('change', () => {
    scanDayCandidatesForCurrentDate();
  });
  document.getElementById('entryDateTime').addEventListener('input', () => {
    scanDayCandidatesForCurrentDate();
  });

  document.getElementById('btnToggleMoodWeather').addEventListener('click', () => {
    document.getElementById('moodWeatherDrawer').classList.toggle('hidden');
  });

  document.getElementById('btnToggleTagDrawer').addEventListener('click', () => {
    const drawer = document.getElementById('tagPickerDrawer');
    drawer.classList.toggle('hidden');
    if (!drawer.classList.contains('hidden')) {
      renderEditorTagMultiSelect();
    }
  });
  document.getElementById('btnAddNewTagInline').addEventListener('click', addNewInlineTag);
  document.getElementById('inputNewTagInline').addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      addNewInlineTag();
    }
  });

  document.getElementById('btnSelectPhotoFolder').addEventListener('click', selectPhotoFolderWithPicker);
  document.getElementById('btnConnectPhotoFolderQuick').addEventListener('click', async () => {
    await selectPhotoFolderWithPicker();
    await scanDayCandidatesForCurrentDate();
  });
  document.getElementById('btnRefreshDayCandidates').addEventListener('click', scanDayCandidatesForCurrentDate);

  document.querySelectorAll('#moodPicker button').forEach((btn) => {
    btn.addEventListener('click', () => {
      document.querySelectorAll('#moodPicker button').forEach((b) => b.classList.remove('selected'));
      btn.classList.add('selected');
      updateMoodWeatherToggleBadge();
    });
  });
  document.querySelectorAll('#weatherPicker button').forEach((btn) => {
    btn.addEventListener('click', () => {
      document.querySelectorAll('#weatherPicker button').forEach((b) => b.classList.remove('selected'));
      btn.classList.add('selected');
      updateMoodWeatherToggleBadge();
    });
  });

  document.getElementById('btnInsertTemplate').addEventListener('click', () => {
    const bodyEl = document.getElementById('entryBody');
    const tpl = `【今日の出来事】\n\n【体調・運動】\n\n【良かったこと・メモ】\n`;
    bodyEl.value = bodyEl.value ? `${bodyEl.value}\n\n${tpl}` : tpl;
  });

  document.getElementById('btnAiFormatDiary').addEventListener('click', handleAiFormatInEditor);
  document.getElementById('entryMediaFiles').addEventListener('change', handleEditorMediaSelected);
  document.getElementById('btnToggleEditorMap').addEventListener('click', () => {
    const wrap = document.getElementById('editorMapWrapper');
    wrap.classList.toggle('hidden');
    if (!wrap.classList.contains('hidden') && state.editorMap) {
      setTimeout(() => state.editorMap.invalidateSize(), 150);
    }
  });
  document.getElementById('btnEditorMapSearch').addEventListener('click', () => {
    const q = document.getElementById('editorMapSearchInput').value;
    searchPlaceAndPan(q, state.editorMap, true);
  });

  document.getElementById('btnSaveEntry').addEventListener('click', handleSaveEntry);
  document.getElementById('btnDeleteEntry').addEventListener('click', handleDeleteEntry);

  document.getElementById('btnEditEntry').addEventListener('click', () => {
    if (!state.activeDetailEntry) return;
    closeModal('detailModal');
    openEditorForEdit(state.activeDetailEntry);
  });
  document.getElementById('btnShareEntryNative').addEventListener('click', shareCurrentEntryNative);

  document.getElementById('btnAiMemoryLetter').addEventListener('click', () => {
    openModal('aiModal');
    runOnThisDayLetter();
  });
  document.getElementById('btnRunWeeklyAnalysis').addEventListener('click', runWeeklyTrendAnalysis);
  document.getElementById('btnRunOnThisDayLetter').addEventListener('click', runOnThisDayLetter);

  document.getElementById('btnSaveSettings').addEventListener('click', handleSaveSettings);
  document.getElementById('btnRegisterWebAuthn').addEventListener('click', registerWebAuthnCredential);
  document.getElementById('inputDiariumImport').addEventListener('change', handleDiariumImport);
  document.getElementById('btnExportBlogHtml').addEventListener('click', exportAsBlogHtml);
  document.getElementById('btnExportJson').addEventListener('click', exportAllAsJson);
  document.getElementById('btnExportMarkdown').addEventListener('click', exportAllAsMarkdown);
}

// ==========================================================================
// 3. Google Drive 認証＆同期ハンドラ
// ==========================================================================
function updateAuthUiLoggedIn() {
  const authBtn = document.getElementById('btnGoogleAuth');
  authBtn.textContent = storage.userProfile?.name || 'ログイン済み';
  authBtn.classList.add('logged-in');
  document.getElementById('btnGoogleLogout').classList.remove('hidden');
}

async function onAuthSuccess() {
  updateAuthUiLoggedIn();
  showToast(`Google Driveに接続しました（${storage.userProfile?.email}）`);
  await handleManualSync();
}

async function handleManualSync() {
  const badge = document.getElementById('syncStatusBadge');
  badge.className = 'sync-badge syncing';
  badge.textContent = '🔄 同期中...';
  try {
    state.entries = await storage.syncAllEntries(state.config);
    refreshAllViews();
    updateSyncBadge();
    showToast('Google Driveとの同期が完了しました');
  } catch (err) {
    console.error(err);
    updateSyncBadge();
    showToast(`同期エラー: ${err.message}`, 'danger');
  }
}

async function updateSyncBadge() {
  const badge = document.getElementById('syncStatusBadge');
  const pendingCount = await storage.getPendingQueueCount();
  if (pendingCount > 0) {
    badge.className = 'sync-badge pending';
    badge.textContent = `🟡 未同期 (${pendingCount}件)`;
  } else if (storage.isLoggedIn()) {
    badge.className = 'sync-badge synced';
    badge.textContent = '🟢 Drive同期済み';
  } else {
    badge.className = 'sync-badge offline';
    badge.textContent = '● ローカル';
  }
}

// ==========================================================================
// 4. 日本時間（Asia/Tokyo）厳密変換 ＆ EXIF撮影日時優先スキャン
// ==========================================================================
/**
 * 任意のDateオブジェクトを確実に日本時間（Asia/Tokyo）の 'YYYY-MM-DDTHH:mm:ss' に変換
 */
function toJstIsoString(dateObj) {
  const d = (dateObj instanceof Date && !Number.isNaN(dateObj.getTime())) ? dateObj : new Date();
  const parts = new Intl.DateTimeFormat('sv-SE', {
    timeZone: 'Asia/Tokyo',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false
  }).formatToParts(d);

  const map = {};
  parts.forEach((p) => { map[p.type] = p.value; });
  const hour = map.hour === '24' ? '00' : map.hour;
  return `${map.year}-${map.month}-${map.day}T${hour}:${map.minute}:${map.second}`;
}

function inferDateFromFileName(fileName) {
  const m = fileName.match(/(20\d{2})[-_]?([01]\d)[-_]?([0-3]\d)/);
  return m ? `${m[1]}-${m[2]}-${m[3]}T12:00:00` : null;
}

/**
 * 1つの写真/動画ファイルから「本当の撮影日（日本時間 YYYY-MM-DD）」を判定
 * 優先順位: 1. EXIF DateTimeOriginal / CreateDate -> 2. ファイル名の日付 -> 3. lastModified(JST)
 */
async function getTrueCapturedDateJst(file) {
  const isImage = /\.(jpe?g|png|webp|heic|tiff?)$/i.test(file.name) || file.type.startsWith('image/');
  if (isImage && window.exifr) {
    try {
      // exifデータ先頭のみ高速パース（pickで日時タグだけ取得して高速化）
      const exif = await window.exifr.parse(file, ['DateTimeOriginal', 'CreateDate', 'ModifyDate']);
      if (exif) {
        const dtRaw = exif.DateTimeOriginal || exif.CreateDate || exif.ModifyDate;
        if (dtRaw instanceof Date && !Number.isNaN(dtRaw.getTime())) {
          return toJstIsoString(dtRaw).slice(0, 10);
        }
        if (typeof dtRaw === 'string') {
          // '2026:11:25 14:30:00' のような文字列形式にも対応
          const m = dtRaw.match(/(20\d{2})[:\-]([01]\d)[:\-]([0-3]\d)/);
          if (m) return `${m[1]}-${m[2]}-${m[3]}`;
        }
      }
    } catch {
      // EXIFなし画像は次へ
    }
  }

  const fromName = inferDateFromFileName(file.name);
  if (fromName) return fromName.slice(0, 10);

  return toJstIsoString(new Date(file.lastModified)).slice(0, 10);
}

async function openHandleDb() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open('MyDiarySync_Handles', 1);
    req.onupgradeneeded = () => req.result.createObjectStore('handles');
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

async function savePhotoFolderHandle(dirHandle) {
  const db = await openHandleDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction('handles', 'readwrite');
    tx.objectStore('handles').put(dirHandle, 'photoRoot');
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}

async function restorePhotoFolderHandle() {
  try {
    const db = await openHandleDb();
    const handle = await new Promise((resolve) => {
      const tx = db.transaction('handles', 'readonly');
      const req = tx.objectStore('handles').get('photoRoot');
      req.onsuccess = () => resolve(req.result || null);
      req.onerror = () => resolve(null);
    });
    if (handle) {
      state.photoDirHandle = handle;
      const statusEl = document.getElementById('photoFolderStatus');
      if (statusEl) statusEl.textContent = `連携済み: 📂 ${handle.name}`;
      const quickBtn = document.getElementById('btnConnectPhotoFolderQuick');
      if (quickBtn) quickBtn.textContent = `📂 ${handle.name}`;
    }
  } catch {/* ignore */}
}

async function selectPhotoFolderWithPicker() {
  if (!window.showDirectoryPicker) {
    showToast('このブラウザはフォルダ連携に未対応です。「📎 写真」から選択してください。', 'danger');
    return;
  }
  try {
    const dirHandle = await window.showDirectoryPicker({ mode: 'read' });
    state.photoDirHandle = dirHandle;
    await savePhotoFolderHandle(dirHandle);
    const statusEl = document.getElementById('photoFolderStatus');
    if (statusEl) statusEl.textContent = `連携済み: 📂 ${dirHandle.name}`;
    const quickBtn = document.getElementById('btnConnectPhotoFolderQuick');
    if (quickBtn) quickBtn.textContent = `📂 ${dirHandle.name}`;
    showToast(`写真フォルダ「${dirHandle.name}」を連携しました！`);
  } catch (err) {
    if (err.name !== 'AbortError') {
      showToast(`フォルダ選択エラー: ${err.message}`, 'danger');
    }
  }
}

/**
 * 指定されたフォルダ内を走査し、現在エディタで指定している日付（日本時間 YYYY-MM-DD）に
 * 撮影された写真・動画のみを抽出してサムネイル表示する
 */
async function scanDayCandidatesForCurrentDate() {
  const grid = document.getElementById('dayCandidatesGrid');
  const dtVal = document.getElementById('entryDateTime').value;
  if (!dtVal) return;

  const targetDay = dtVal.slice(0, 10); // エディタ上の日付 'YYYY-MM-DD'
  const currentToken = ++state.scanToken;

  if (!state.photoDirHandle) {
    grid.innerHTML = `<span class="muted-text" style="font-size:0.76rem;">📷 フォルダ未連携</span>`;
    return;
  }

  try {
    let perm = await state.photoDirHandle.queryPermission({ mode: 'read' });
    if (perm !== 'granted') {
      perm = await state.photoDirHandle.requestPermission({ mode: 'read' });
    }
    if (perm !== 'granted') {
      grid.innerHTML = `<span class="muted-text" style="font-size:0.76rem;">📷 許可が必要（「🔄」をタップ）</span>`;
      return;
    }
  } catch {
    grid.innerHTML = `<span class="muted-text" style="font-size:0.76rem;">📷 フォルダ再連携が必要</span>`;
    return;
  }

  grid.innerHTML = `<span class="muted-text" style="font-size:0.76rem;">🔍 ${targetDay}(日本時間)の撮影写真を検索中...</span>`;
  const matchedFiles = [];

  async function walkDir(dirHandle, depth = 0) {
    if (depth > 3 || currentToken !== state.scanToken) return;
    for await (const entry of dirHandle.values()) {
      if (currentToken !== state.scanToken) return;
      if (entry.kind === 'directory') {
        if (!entry.name.startsWith('.')) {
          await walkDir(entry, depth + 1);
        }
      } else if (entry.kind === 'file') {
        if (!/\.(jpe?g|png|webp|heic|mp4|mov|webm)$/i.test(entry.name)) continue;
        const file = await entry.getFile();
        const capturedDayJst = await getTrueCapturedDateJst(file);
        if (capturedDayJst === targetDay) {
          matchedFiles.push(file);
        }
      }
    }
  }

  await walkDir(state.photoDirHandle, 0);
  if (currentToken !== state.scanToken) return;

  // ファイル名（撮影時刻順）にソート
  matchedFiles.sort((a, b) => a.name.localeCompare(b.name));
  state.dayCandidateFiles = matchedFiles;

  if (!matchedFiles.length) {
    grid.innerHTML = `<span class="muted-text" style="font-size:0.76rem;">📷 ${targetDay} の撮影写真なし</span>`;
    return;
  }

  grid.innerHTML = '';
  for (const file of matchedFiles) {
    if (currentToken !== state.scanToken) return;
    const thumbBlob = file.type.startsWith('video/')
      ? await generateVideoThumbnailBlob(file).catch(() => null)
      : await generateImageThumbnailBlob(file, 160, 0.7).catch(() => null);
    const thumbUrl = URL.createObjectURL(thumbBlob || file);

    const item = document.createElement('div');
    item.className = 'candidate-item';
    item.title = `${file.name}（タップで本文に挿入）`;
    item.innerHTML = `
      <img src="${thumbUrl}" alt="" />
      <span class="candidate-add-badge">＋</span>
    `;
    item.addEventListener('click', async () => {
      await addFileToEditorAndInsertAtCursor(file);
      item.style.opacity = '0.45';
      item.querySelector('.candidate-add-badge').textContent = '✓';
    });
    grid.appendChild(item);
  }
}

async function addFileToEditorAndInsertAtCursor(file) {
  const { meta, uploadBundle } = await processSelectedMediaFile(file);
  state.editorMedia.push(meta);
  state.pendingUploadFiles.push(uploadBundle);

  if (meta.gps) {
    state.editorSpots.push({
      id: `spot_${meta.mediaId}`,
      lat: meta.gps.lat,
      lng: meta.gps.lng,
      label: `写真地点 (${meta.capturedAt.slice(11, 16)})`,
      mediaId: meta.mediaId
    });
  }

  insertMediaPlaceholderIntoTextarea(meta.mediaId);
  renderEditorMediaPreview();
  renderEditorSpots();
  showToast('写真を本文のカーソル位置に挿入しました');
}

function insertMediaPlaceholderIntoTextarea(mediaId) {
  const textarea = document.getElementById('entryBody');
  const tag = `\n![media](${mediaId})\n`;
  const start = textarea.selectionStart ?? textarea.value.length;
  const end = textarea.selectionEnd ?? textarea.value.length;
  textarea.value = textarea.value.slice(0, start) + tag + textarea.value.slice(end);
  textarea.selectionStart = textarea.selectionEnd = start + tag.length;
  textarea.focus();
}

// ==========================================================================
// 5. 写真EXIF抽出（日本時間固定） ＆ サムネイル生成
// ==========================================================================
async function processSelectedMediaFile(file) {
  const mediaId = `med_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
  const isVideo = file.type.startsWith('video/');
  let gps = null;
  let capturedAt = null;

  if (!isVideo && window.exifr) {
    try {
      const exifData = await window.exifr.parse(file, { gps: true, tiff: true, exif: true });
      if (exifData) {
        if (typeof exifData.latitude === 'number' && typeof exifData.longitude === 'number' &&
            !Number.isNaN(exifData.latitude) && !Number.isNaN(exifData.longitude)) {
          gps = { lat: exifData.latitude, lng: exifData.longitude };
        }
        const dtRaw = exifData.DateTimeOriginal || exifData.CreateDate;
        if (dtRaw instanceof Date && !Number.isNaN(dtRaw.getTime())) {
          capturedAt = toJstIsoString(dtRaw);
        }
      }
    } catch (e) {
      console.warn('EXIF parse skipped:', e);
    }
  }

  if (!capturedAt) {
    capturedAt = inferDateFromFileName(file.name)
      || toJstIsoString(file.lastModified ? new Date(file.lastModified) : new Date());
  }

  const thumbBlob = isVideo
    ? await generateVideoThumbnailBlob(file).catch(() => null)
    : await generateImageThumbnailBlob(file, 480, 0.78).catch(() => null);

  await storage.cacheMediaLocally(mediaId, file);
  if (thumbBlob) {
    await storage.cacheMediaLocally(`${mediaId}_thumb`, thumbBlob);
  }

  const previewUrl = URL.createObjectURL(thumbBlob || file);
  const safeName = `${capturedAt.slice(0, 19).replace(/[-:T]/g, '')}_${file.name.replace(/[^a-zA-Z0-9._-]/g, '_')}`;

  return {
    meta: {
      mediaId,
      fileName: safeName,
      type: isVideo ? 'video' : 'photo',
      mimeType: file.type || 'image/jpeg',
      driveFileId: null,
      driveThumbId: null,
      gps,
      capturedAt,
      previewUrl,
      isNew: true
    },
    uploadBundle: {
      mediaId,
      fileName: safeName,
      originalBlob: file,
      thumbBlob
    }
  };
}

function generateImageThumbnailBlob(file, maxSide = 480, quality = 0.78) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    const url = URL.createObjectURL(file);
    img.onload = () => {
      URL.revokeObjectURL(url);
      const scale = Math.min(1, maxSide / Math.max(img.width, img.height));
      const w = Math.max(1, Math.round(img.width * scale));
      const h = Math.max(1, Math.round(img.height * scale));
      const canvas = document.createElement('canvas');
      canvas.width = w;
      canvas.height = h;
      const ctx = canvas.getContext('2d');
      ctx.drawImage(img, 0, 0, w, h);
      canvas.toBlob((blob) => (blob ? resolve(blob) : reject(new Error('toBlob failed'))), 'image/jpeg', quality);
    };
    img.onerror = (err) => { URL.revokeObjectURL(url); reject(err); };
    img.src = url;
  });
}

function generateVideoThumbnailBlob(file) {
  return new Promise((resolve, reject) => {
    const video = document.createElement('video');
    const url = URL.createObjectURL(file);
    video.preload = 'metadata';
    video.muted = true;
    video.playsInline = true;
    video.onloadeddata = () => { video.currentTime = Math.min(0.5, video.duration || 0); };
    video.onseeked = () => {
      const canvas = document.createElement('canvas');
      canvas.width = Math.min(480, video.videoWidth || 320);
      canvas.height = Math.round(canvas.width * ((video.videoHeight || 240) / (video.videoWidth || 320)));
      canvas.getContext('2d').drawImage(video, 0, 0, canvas.width, canvas.height);
      URL.revokeObjectURL(url);
      canvas.toBlob((blob) => (blob ? resolve(blob) : reject(new Error('video thumb failed'))), 'image/jpeg', 0.75);
    };
    video.onerror = (e) => { URL.revokeObjectURL(url); reject(e); };
    video.src = url;
  });
}

// ==========================================================================
// 6. エディタ操作（気分・天気デフォルト「なし」・複数選択タグピッカー・保存・削除）
// ==========================================================================
function updateMoodWeatherToggleBadge() {
  const mood = document.querySelector('#moodPicker button.selected')?.dataset.mood || '';
  const weather = document.querySelector('#weatherPicker button.selected')?.dataset.weather || '';
  const label = `${mood}${weather}`.trim();
  document.getElementById('btnToggleMoodWeather').textContent = label || '気分/天気: なし';
}

function syncEditorSelectedTagsUi() {
  const preview = document.getElementById('selectedTagsPreview');
  const hiddenInput = document.getElementById('entryTagsInput');
  const tagsArr = Array.from(state.editorSelectedTags);
  hiddenInput.value = tagsArr.join(' ');

  preview.innerHTML = '';
  tagsArr.forEach((tag) => {
    const chip = document.createElement('span');
    chip.className = 'selected-tag-chip';
    chip.innerHTML = `#${escapeHtml(tag)} <span>✕</span>`;
    chip.addEventListener('click', () => {
      state.editorSelectedTags.delete(tag);
      syncEditorSelectedTagsUi();
      renderEditorTagMultiSelect();
    });
    preview.appendChild(chip);
  });
}

function renderEditorTagMultiSelect() {
  const grid = document.getElementById('existingTagsMultiSelect');
  grid.innerHTML = '';
  const allTags = Array.from(new Set([...getAllUniqueTags(), ...state.editorSelectedTags]));

  if (!allTags.length) {
    grid.innerHTML = `<span class="muted-text" style="font-size:0.76rem;">下の入力欄から新しいタグを追加できます</span>`;
    return;
  }

  allTags.forEach((tag) => {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'tag-option-btn';
    if (state.editorSelectedTags.has(tag)) btn.classList.add('selected');
    btn.textContent = `#${tag}`;
    btn.addEventListener('click', () => {
      if (state.editorSelectedTags.has(tag)) {
        state.editorSelectedTags.delete(tag);
      } else {
        state.editorSelectedTags.add(tag);
      }
      syncEditorSelectedTagsUi();
      renderEditorTagMultiSelect();
    });
    grid.appendChild(btn);
  });
}

function addNewInlineTag() {
  const input = document.getElementById('inputNewTagInline');
  const parsed = parseTagsInput(input.value);
  if (!parsed.length) return;
  parsed.forEach((t) => state.editorSelectedTags.add(t));
  input.value = '';
  syncEditorSelectedTagsUi();
  renderEditorTagMultiSelect();
}

function openEditorForNew(prefill = {}) {
  state.editingEntryId = null;
  state.editorMedia = [];
  state.pendingUploadFiles = [];
  state.editorSpots = [];
  state.editorSelectedTags = new Set(prefill.tags || []);

  document.getElementById('btnDeleteEntry').classList.add('hidden');
  document.getElementById('moodWeatherDrawer').classList.add('hidden');
  document.getElementById('tagPickerDrawer').classList.add('hidden');
  document.getElementById('editorMapWrapper').classList.add('hidden');

  const nowLocal = toJstIsoString(new Date()).slice(0, 16);
  document.getElementById('entryDateTime').value = prefill.dateTime || nowLocal;
  document.getElementById('entryTitle').value = prefill.title || '';
  document.getElementById('entryBody').value = prefill.body || '';

  // 天気・気持ちは指定がない限りデフォルト「なし（""）」
  selectPickerValue('moodPicker', 'mood', prefill.mood || '');
  selectPickerValue('weatherPicker', 'weather', prefill.weather || '');
  updateMoodWeatherToggleBadge();
  syncEditorSelectedTagsUi();

  renderEditorMediaPreview();
  renderEditorSpots();
  openModal('editorModal');
  scanDayCandidatesForCurrentDate();
}

async function openEditorForEdit(entry) {
  state.editingEntryId = entry.id;
  state.pendingUploadFiles = [];
  state.editorSpots = JSON.parse(JSON.stringify(entry.spots || []));
  state.editorSelectedTags = new Set(entry.tags || []);

  document.getElementById('btnDeleteEntry').classList.remove('hidden');
  document.getElementById('moodWeatherDrawer').classList.add('hidden');
  document.getElementById('tagPickerDrawer').classList.add('hidden');
  document.getElementById('editorMapWrapper').classList.add('hidden');

  document.getElementById('entryDateTime').value = entry.dateTime.slice(0, 16);
  document.getElementById('entryTitle').value = entry.title || '';
  document.getElementById('entryBody').value = entry.body || '';

  selectPickerValue('moodPicker', 'mood', entry.mood || '');
  selectPickerValue('weatherPicker', 'weather', entry.weather || '');
  updateMoodWeatherToggleBadge();
  syncEditorSelectedTagsUi();

  state.editorMedia = [];
  for (const m of entry.media || []) {
    const url = await storage.getMediaObjectUrl(`${m.mediaId}_thumb`, m.driveThumbId)
      || await storage.getMediaObjectUrl(m.mediaId, m.driveFileId);
    state.editorMedia.push({ ...m, previewUrl: url, isNew: false });
  }

  renderEditorMediaPreview();
  renderEditorSpots();
  openModal('editorModal');
  scanDayCandidatesForCurrentDate();
}

function selectPickerValue(containerId, attrName, val) {
  document.querySelectorAll(`#${containerId} button`).forEach((btn) => {
    btn.classList.toggle('selected', (btn.dataset[attrName] || '') === (val || ''));
  });
}

async function handleEditorMediaSelected(e) {
  const files = Array.from(e.target.files || []);
  if (!files.length) return;
  showToast(`${files.length}件のメディアを追加中...`);

  for (const file of files) {
    await addFileToEditorAndInsertAtCursor(file);
  }
  e.target.value = '';
}

function renderEditorMediaPreview() {
  const grid = document.getElementById('editorMediaPreview');
  grid.innerHTML = '';
  state.editorMedia.forEach((m, idx) => {
    const div = document.createElement('div');
    div.className = 'preview-item';
    div.innerHTML = `
      ${m.type === 'video'
        ? `<video src="${m.previewUrl || ''}" muted></video>`
        : `<img src="${m.previewUrl || ''}" alt="" />`}
      <button type="button" class="preview-insert-btn">＋本文挿入</button>
      <button type="button" class="preview-remove-btn" data-idx="${idx}">✕</button>
    `;
    div.querySelector('.preview-insert-btn').addEventListener('click', () => {
      insertMediaPlaceholderIntoTextarea(m.mediaId);
      showToast('本文のカーソル位置へ写真を挿入しました');
    });
    div.querySelector('.preview-remove-btn').addEventListener('click', () => {
      const removed = state.editorMedia.splice(idx, 1)[0];
      state.pendingUploadFiles = state.pendingUploadFiles.filter((p) => p.mediaId !== removed.mediaId);
      state.editorSpots = state.editorSpots.filter((s) => s.mediaId !== removed.mediaId);
      const bodyEl = document.getElementById('entryBody');
      bodyEl.value = bodyEl.value.replace(new RegExp(`\\n?!\\[media\\]\\(${removed.mediaId}\\)\\n?`, 'g'), '\n');
      renderEditorMediaPreview();
      renderEditorSpots();
    });
    grid.appendChild(div);
  });
}

function renderEditorSpots() {
  const list = document.getElementById('extractedSpotsList');
  if (!state.editorSpots.length) {
    list.innerHTML = '';
    return;
  }
  list.innerHTML = '';
  state.editorSpots.forEach((spot, idx) => {
    const chip = document.createElement('span');
    chip.className = 'spot-chip';
    chip.innerHTML = `📍 ${escapeHtml(spot.label)} <button type="button" class="btn-text">✕</button>`;
    chip.querySelector('button').addEventListener('click', () => {
      state.editorSpots.splice(idx, 1);
      renderEditorSpots();
      syncEditorMapMarkers();
    });
    list.appendChild(chip);
  });
  syncEditorMapMarkers();
}

async function handleAiFormatInEditor() {
  const rawBody = document.getElementById('entryBody').value;
  const btn = document.getElementById('btnAiFormatDiary');
  const origLabel = btn.textContent;
  btn.disabled = true;
  btn.textContent = '✨ 整形中';

  try {
    const existingTags = getAllUniqueTags();
    const result = await aiService.formatVoiceMemoToDiary(rawBody, existingTags, state.config);
    if (result.title && !document.getElementById('entryTitle').value.trim()) {
      document.getElementById('entryTitle').value = result.title;
    }
    document.getElementById('entryBody').value = result.formattedBody;
    if (result.tags.length > 0) {
      result.tags.forEach((t) => state.editorSelectedTags.add(t));
      syncEditorSelectedTagsUi();
      renderEditorTagMultiSelect();
    }
    showToast('AIによる日記整形とタグ提案を反映しました');
  } catch (err) {
    showToast(err.message, 'danger');
  } finally {
    btn.disabled = false;
    btn.textContent = origLabel;
  }
}

async function handleSaveEntry() {
  const dateTime = document.getElementById('entryDateTime').value;
  if (!dateTime) {
    showToast('日時を指定してください', 'danger');
    return;
  }
  const title = document.getElementById('entryTitle').value.trim();
  const body = document.getElementById('entryBody').value;
  const tags = Array.from(state.editorSelectedTags);
  // 選ばれていない場合は空文字（なし）として保存
  const mood = document.querySelector('#moodPicker button.selected')?.dataset.mood || '';
  const weather = document.querySelector('#weatherPicker button.selected')?.dataset.weather || '';

  const existing = state.editingEntryId
    ? state.entries.find((e) => e.id === state.editingEntryId)
    : null;

  const cleanMedia = state.editorMedia.map(({ previewUrl, isNew, ...rest }) => rest);

  const entryObj = {
    id: state.editingEntryId || `entry_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
    dateTime,
    title,
    body,
    tags,
    mood,
    weather,
    media: cleanMedia,
    spots: state.editorSpots,
    createdAt: existing?.createdAt || Date.now(),
    updatedAt: Date.now()
  };

  closeModal('editorModal');
  showToast('保存中...');

  try {
    const res = await storage.saveEntry(entryObj, state.pendingUploadFiles, state.config);
    state.entries = await storage.getAllLocalEntries(state.config);
    refreshAllViews();
    updateSyncBadge();
    showToast(res.synced ? '保存してGoogle Driveへ同期しました' : 'オフライン下書きに保存しました');
  } catch (err) {
    console.error(err);
    showToast(`保存エラー: ${err.message}`, 'danger');
  }
}

async function handleDeleteEntry() {
  if (!state.editingEntryId || !confirm('この日記を削除しますか？')) return;
  const target = state.entries.find((e) => e.id === state.editingEntryId);
  if (!target) return;

  target.deleted = true;
  target.updatedAt = Date.now();
  closeModal('editorModal');
  await storage.saveEntry(target, [], state.config);
  state.entries = await storage.getAllLocalEntries(state.config);
  refreshAllViews();
  showToast('日記を削除しました');
}

// ==========================================================================
// 7. ビュー描画（ブログ風「文章・画像交互レイアウト」・タイムライン・カレンダー）
// ==========================================================================
function refreshAllViews() {
  renderOnThisDay();
  renderCalendar();
  renderHeatmap();
  renderTagCloud();
  refreshTimeline();
  renderAllMaps();
}

function renderOnThisDay() {
  const section = document.getElementById('onThisDaySection');
  const listEl = document.getElementById('onThisDayList');
  const memories = findOnThisDayEntries(new Date(), 3);

  if (!memories.length) {
    section.classList.add('hidden');
    return;
  }
  section.classList.remove('hidden');
  listEl.innerHTML = '';

  memories.forEach(async (m) => {
    const cleanExcerpt = (m.body || '').replace(/!\[media\]\([^)]+\)/g, '[写真]').trim();
    const card = document.createElement('div');
    card.className = 'memory-card';
    card.innerHTML = `
      <div class="memory-card-info">
        <span class="memory-years-badge">${escapeHtml(m.yearsAgoLabel)} (${m.dateTime.slice(0, 10)})</span>
        <div class="memory-card-title">${escapeHtml(m.title || '無題の日記')}</div>
        <div class="memory-card-excerpt">${escapeHtml(cleanExcerpt)}</div>
      </div>
    `;
    const firstPhoto = (m.media || []).find((x) => x.type === 'photo');
    if (firstPhoto) {
      const thumbUrl = await storage.getMediaObjectUrl(`${firstPhoto.mediaId}_thumb`, firstPhoto.driveThumbId);
      if (thumbUrl) {
        const img = document.createElement('img');
        img.className = 'memory-card-thumb';
        img.src = thumbUrl;
        card.appendChild(img);
      }
    }
    card.addEventListener('click', () => openEntryDetail(m));
    listEl.appendChild(card);
  });
}

function findOnThisDayEntries(baseDate = new Date(), dayWindow = 3) {
  const currentYear = baseDate.getFullYear();
  const results = [];

  for (const e of state.entries) {
    const d = new Date(e.dateTime);
    const diffYears = currentYear - d.getFullYear();
    if (diffYears <= 0) continue;

    const anniversary = new Date(currentYear, d.getMonth(), d.getDate());
    const todayZero = new Date(currentYear, baseDate.getMonth(), baseDate.getDate());
    const diffDays = Math.round((anniversary - todayZero) / (1000 * 60 * 60 * 24));

    if (Math.abs(diffDays) <= dayWindow) {
      const dayOffsetLabel = diffDays === 0 ? 'ちょうど' : (diffDays > 0 ? `${diffDays}日後` : `${Math.abs(diffDays)}日前`);
      results.push({
        ...e,
        yearsAgoLabel: `${diffYears}年前（${dayOffsetLabel}）`,
        absDayDiff: Math.abs(diffDays)
      });
    }
  }
  return results.sort((a, b) => a.absDayDiff - b.absDayDiff || new Date(b.dateTime) - new Date(a.dateTime));
}

function refreshTimeline() {
  const kw = document.getElementById('inputSearchKeyword').value.trim().toLowerCase();
  const mood = document.getElementById('selectMoodFilter').value;
  const mediaType = document.getElementById('selectMediaFilter').value;

  const filtered = state.entries.filter((e) => {
    if (state.selectedDateFilter && !e.dateTime.startsWith(state.selectedDateFilter)) return false;
    if (state.selectedTagFilter && !(e.tags || []).includes(state.selectedTagFilter)) return false;
    if (mood && e.mood !== mood) return false;
    if (mediaType === 'photo' && !(e.media || []).some((m) => m.type === 'photo')) return false;
    if (mediaType === 'video' && !(e.media || []).some((m) => m.type === 'video')) return false;
    if (mediaType === 'gps' && !(e.spots && e.spots.length > 0)) return false;
    if (kw) {
      const hay = `${e.title || ''} ${e.body || ''} ${(e.tags || []).join(' ')}`.toLowerCase();
      if (!hay.includes(kw)) return false;
    }
    return true;
  });

  state.filteredEntries = filtered;

  const filterBar = document.getElementById('activeFilterBar');
  const activeLabels = [];
  if (state.selectedDateFilter) activeLabels.push(`日付: ${state.selectedDateFilter}`);
  if (state.selectedTagFilter) activeLabels.push(`タグ: #${state.selectedTagFilter}`);
  if (state.galleryMode) activeLabels.push('🖼️ メディアギャラリー表示');
  if (activeLabels.length > 0) {
    filterBar.classList.remove('hidden');
    document.getElementById('activeFilterText').textContent = activeLabels.join(' / ');
  } else {
    filterBar.classList.add('hidden');
  }

  const listEl = document.getElementById('timelineList');
  listEl.innerHTML = '';

  if (!filtered.length) {
    listEl.innerHTML = `<div class="card empty-state"><p>該当する日記がありません。</p></div>`;
    return;
  }

  if (state.galleryMode) {
    const grid = document.createElement('div');
    grid.className = 'gallery-grid';
    filtered.forEach((entry) => {
      (entry.media || []).forEach(async (m) => {
        const item = document.createElement('div');
        item.className = 'media-thumb-wrap';
        const url = await storage.getMediaObjectUrl(`${m.mediaId}_thumb`, m.driveThumbId)
          || await storage.getMediaObjectUrl(m.mediaId, m.driveFileId);
        item.innerHTML = `
          <img src="${url || ''}" loading="lazy" alt="" />
          ${m.type === 'video' ? '<span class="video-badge">🎬 動画</span>' : ''}
        `;
        item.addEventListener('click', () => openEntryDetail(entry));
        grid.appendChild(item);
      });
    });
    listEl.appendChild(grid);
    return;
  }

  filtered.forEach((entry) => {
    const card = document.createElement('article');
    card.className = 'entry-card';

    const cleanPreviewText = (entry.body || '').replace(/!\[media\]\([^)]+\)/g, '').trim();
    const formattedBodyHtml = renderBodyWithWikiLinks(cleanPreviewText);
    const tagsHtml = (entry.tags || []).map((t) => `<span class="tag-pill">#${escapeHtml(t)}</span>`).join('');
    const spotsHtml = (entry.spots || []).length > 0
      ? `<span class="spot-pill">📍 ${escapeHtml(entry.spots[0].label || '地図ピン')} (${entry.spots.length}地点)</span>`
      : '';

    card.innerHTML = `
      <div class="entry-card-header">
        <div class="entry-date-group">
          <span>${entry.dateTime.replace('T', ' ')}</span>
          ${entry.weather ? `<span>${entry.weather}</span>` : ''}
          ${entry.mood ? `<span>${entry.mood}</span>` : ''}
        </div>
      </div>
      <h3 class="entry-title">${escapeHtml(entry.title || '無題の日記')}</h3>
      <div class="entry-body-preview">${formattedBodyHtml}</div>
      <div class="entry-media-strip" id="strip_${entry.id}"></div>
      <div class="entry-footer-meta">${tagsHtml}${spotsHtml}</div>
    `;

    card.querySelectorAll('.wiki-link').forEach((link) => {
      link.addEventListener('click', (ev) => {
        ev.stopPropagation();
        state.selectedDateFilter = link.dataset.date;
        refreshTimeline();
      });
    });

    card.addEventListener('click', () => openEntryDetail(entry));
    listEl.appendChild(card);

    if (entry.media && entry.media.length > 0) {
      const strip = card.querySelector(`#strip_${entry.id}`);
      entry.media.slice(0, 4).forEach(async (m) => {
        const wrap = document.createElement('div');
        wrap.className = 'media-thumb-wrap';
        const url = await storage.getMediaObjectUrl(`${m.mediaId}_thumb`, m.driveThumbId)
          || await storage.getMediaObjectUrl(m.mediaId, m.driveFileId);
        wrap.innerHTML = `
          <img src="${url || ''}" loading="lazy" alt="" />
          ${m.type === 'video' ? '<span class="video-badge">🎬 動画</span>' : ''}
        `;
        strip.appendChild(wrap);
      });
    }
  });
}

async function openEntryDetail(entry) {
  state.activeDetailEntry = entry;
  const metaIcons = [entry.weather, entry.mood].filter(Boolean).join(' ');
  document.getElementById('detailDateBadge').textContent = `${entry.dateTime.replace('T', ' ')}${metaIcons ? `  ${metaIcons}` : ''}`;
  const bodyEl = document.getElementById('detailModalBody');

  const tagsHtml = (entry.tags || []).map((t) => `<span class="tag-pill">#${escapeHtml(t)}</span>`).join(' ');
  bodyEl.innerHTML = `
    <h2>${escapeHtml(entry.title || '無題の日記')}</h2>
    <div class="entry-footer-meta">${tagsHtml}</div>
    <div id="blogFlowContainer" class="blog-flow-content"></div>
  `;

  const flowContainer = bodyEl.querySelector('#blogFlowContainer');
  const mediaMap = new Map((entry.media || []).map((m) => [m.mediaId, m]));
  const renderedMediaIds = new Set();

  const parts = (entry.body || '').split(/(!\[media\]\([^)]+\))/g);
  for (const part of parts) {
    const match = part.match(/^!\[media\]\(([^)]+)\)$/);
    if (match) {
      const mediaId = match[1];
      const m = mediaMap.get(mediaId);
      if (m) {
        renderedMediaIds.add(mediaId);
        const fig = await createBlogMediaFigure(m);
        if (fig) flowContainer.appendChild(fig);
      }
    } else if (part.trim()) {
      const pDiv = document.createElement('div');
      pDiv.className = 'blog-text-block';
      pDiv.innerHTML = renderBodyWithWikiLinks(part.trim());
      flowContainer.appendChild(pDiv);
    }
  }

  for (const m of entry.media || []) {
    if (!renderedMediaIds.has(m.mediaId)) {
      const fig = await createBlogMediaFigure(m);
      if (fig) flowContainer.appendChild(fig);
    }
  }

  openModal('detailModal');
}

async function createBlogMediaFigure(m) {
  const fullUrl = await storage.getMediaObjectUrl(m.mediaId, m.driveFileId);
  if (!fullUrl) return null;
  const fig = document.createElement('figure');
  fig.className = 'blog-media-figure';
  if (m.type === 'video') {
    const v = document.createElement('video');
    v.src = fullUrl;
    v.controls = true;
    v.playsInline = true;
    fig.appendChild(v);
  } else {
    const img = document.createElement('img');
    img.src = fullUrl;
    img.alt = m.fileName || '';
    fig.appendChild(img);
  }
  return fig;
}

function renderCalendar() {
  document.getElementById('calMonthLabel').textContent = `${state.calYear}年${state.calMonth + 1}月`;
  const grid = document.getElementById('calendarGrid');
  grid.innerHTML = '';

  const firstDay = new Date(state.calYear, state.calMonth, 1).getDay();
  const daysInMonth = new Date(state.calYear, state.calMonth + 1, 0).getDate();
  const todayStr = toJstIsoString(new Date()).slice(0, 10);

  for (let i = 0; i < firstDay; i++) {
    const empty = document.createElement('div');
    empty.className = 'cal-cell empty';
    grid.appendChild(empty);
  }

  for (let d = 1; d <= daysInMonth; d++) {
    const dateStr = `${state.calYear}-${String(state.calMonth + 1).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
    const dayEntries = state.entries.filter((e) => e.dateTime.startsWith(dateStr));

    const cell = document.createElement('div');
    cell.className = 'cal-cell';
    if (dateStr === todayStr) cell.classList.add('today');
    if (state.selectedDateFilter === dateStr) cell.classList.add('selected');
    cell.innerHTML = `<span class="day-num">${d}</span>`;

    if (dayEntries.length > 0) {
      const photoEntry = dayEntries.find((e) => (e.media || []).some((m) => m.type === 'photo'));
      if (photoEntry) {
        const photoMeta = photoEntry.media.find((m) => m.type === 'photo');
        storage.getMediaObjectUrl(`${photoMeta.mediaId}_thumb`, photoMeta.driveThumbId).then((url) => {
          if (url) {
            const img = document.createElement('img');
            img.className = 'cal-thumb';
            img.src = url;
            cell.appendChild(img);
          }
        });
      } else {
        const dot = document.createElement('span');
        dot.className = 'cal-dot';
        cell.appendChild(dot);
      }
    }

    cell.addEventListener('click', () => {
      state.selectedDateFilter = (state.selectedDateFilter === dateStr) ? null : dateStr;
      renderCalendar();
      refreshTimeline();
      if (window.innerWidth <= 1024 && dayEntries.length > 0) {
        switchMobileTab('timeline');
      }
    });
    grid.appendChild(cell);
  }
}

function renderHeatmap() {
  document.getElementById('totalEntryCount').textContent = `全 ${state.entries.length} 件`;
  const grid = document.getElementById('heatmapGrid');
  grid.innerHTML = '';

  const countsByDate = new Map();
  state.entries.forEach((e) => {
    const d = e.dateTime.slice(0, 10);
    countsByDate.set(d, (countsByDate.get(d) || 0) + 1);
  });

  const now = new Date();
  for (let i = 181; i >= 0; i--) {
    const dt = new Date(now.getFullYear(), now.getMonth(), now.getDate() - i);
    const key = toJstIsoString(dt).slice(0, 10);
    const cnt = countsByDate.get(key) || 0;
    const cell = document.createElement('div');
    cell.className = 'heat-cell';
    if (cnt === 1) cell.classList.add('lv1');
    else if (cnt === 2) cell.classList.add('lv2');
    else if (cnt === 3) cell.classList.add('lv3');
    else if (cnt >= 4) cell.classList.add('lv4');
    cell.title = `${key}: ${cnt}件`;
    grid.appendChild(cell);
  }
}

function renderTagCloud() {
  const tagCounts = new Map();
  state.entries.forEach((e) => {
    (e.tags || []).forEach((t) => tagCounts.set(t, (tagCounts.get(t) || 0) + 1));
  });

  const cloud = document.getElementById('tagCloud');
  cloud.innerHTML = '';
  Array.from(tagCounts.entries())
    .sort((a, b) => b[1] - a[1])
    .forEach(([tag, count]) => {
      const btn = document.createElement('button');
      btn.className = 'tag-cloud-btn';
      if (state.selectedTagFilter === tag) btn.classList.add('active');
      btn.textContent = `#${tag} (${count})`;
      btn.addEventListener('click', () => {
        state.selectedTagFilter = (state.selectedTagFilter === tag) ? null : tag;
        renderTagCloud();
        refreshTimeline();
        if (window.innerWidth <= 1024) switchMobileTab('timeline');
      });
      cloud.appendChild(btn);
    });
}

// ==========================================================================
// 8. Leaflet 地図
// ==========================================================================
function initMaps() {
  if (!window.L) return;
  const defaultCenter = [34.7024, 135.4959];

  state.miniMap = L.map('miniMapContainer', { zoomControl: false }).setView(defaultCenter, 11);
  L.tileLayer('https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png', { attribution: '© OSM' }).addTo(state.miniMap);
  state.miniMapLayer = L.layerGroup().addTo(state.miniMap);

  state.fullMap = L.map('fullMapContainer').setView(defaultCenter, 11);
  L.tileLayer('https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png', { attribution: '© OpenStreetMap' }).addTo(state.fullMap);
  state.fullMapLayer = L.layerGroup().addTo(state.fullMap);

  state.editorMap = L.map('editorMapContainer').setView(defaultCenter, 12);
  L.tileLayer('https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png', { attribution: '© OSM' }).addTo(state.editorMap);
  state.editorMapLayer = L.layerGroup().addTo(state.editorMap);

  state.editorMap.on('click', (e) => {
    state.editorSpots.push({
      id: `spot_manual_${Date.now()}`,
      lat: e.latlng.lat,
      lng: e.latlng.lng,
      label: `指定地点 (${e.latlng.lat.toFixed(3)}, ${e.latlng.lng.toFixed(3)})`,
      mediaId: null
    });
    renderEditorSpots();
  });
}

function renderAllMaps() {
  if (!state.miniMap || !state.fullMap) return;
  state.miniMapLayer.clearLayers();
  state.fullMapLayer.clearLayers();

  const drawRoutes = document.getElementById('chkDrawRouteLines')?.checked;
  const bounds = [];

  state.entries.forEach((entry) => {
    const spots = entry.spots || [];
    if (!spots.length) return;

    const routeCoords = [];
    spots.forEach((spot) => {
      const latlng = [spot.lat, spot.lng];
      bounds.push(latlng);
      routeCoords.push(latlng);

      L.circleMarker(latlng, { radius: 5, color: '#38bdf8', fillOpacity: 0.9 }).addTo(state.miniMapLayer);

      const marker = L.marker(latlng).addTo(state.fullMapLayer);
      marker.bindPopup(`
        <div class="map-popup-card">
          <strong>${escapeHtml(entry.title || '無題')}</strong><br/>
          <small>${entry.dateTime.slice(0, 10)} / ${escapeHtml(spot.label || '')}</small>
        </div>
      `);
    });

    if (drawRoutes && routeCoords.length >= 2) {
      L.polyline(routeCoords, { color: '#e29568', weight: 3, dashArray: '6, 6' }).addTo(state.fullMapLayer);
    }
  });

  if (bounds.length > 0) {
    state.miniMap.fitBounds(bounds, { maxZoom: 13, padding: [20, 20] });
    state.fullMap.fitBounds(bounds, { maxZoom: 13, padding: [40, 40] });
  }
}

function syncEditorMapMarkers() {
  if (!state.editorMapLayer) return;
  state.editorMapLayer.clearLayers();
  state.editorSpots.forEach((s) => {
    L.marker([s.lat, s.lng]).addTo(state.editorMapLayer).bindPopup(escapeHtml(s.label));
  });
}

async function searchPlaceAndPan(query, mapInstance, addPinToEditor = false) {
  if (!query || !query.trim() || !mapInstance) return;
  try {
    const res = await fetch(`https://nominatim.openstreetmap.org/search?format=json&q=${encodeURIComponent(query.trim())}&limit=1`);
    const results = await res.json();
    if (!results.length) {
      showToast('場所が見つかりませんでした', 'danger');
      return;
    }
    const lat = parseFloat(results[0].lat);
    const lng = parseFloat(results[0].lon);
    mapInstance.setView([lat, lng], 15);
    if (addPinToEditor) {
      state.editorSpots.push({
        id: `spot_search_${Date.now()}`,
        lat,
        lng,
        label: query.trim(),
        mediaId: null
      });
      renderEditorSpots();
    }
  } catch {
    showToast('地図検索に失敗しました', 'danger');
  }
}

// ==========================================================================
// 9. AI分析レポート ＆ 「◯年前の今日」レター生成
// ==========================================================================
async function runWeeklyTrendAnalysis() {
  const box = document.getElementById('aiResultBox');
  box.innerHTML = '✨ Geminiが直近30日の日記・気分・タグを分析しています...';
  try {
    const md = await aiService.analyzeRecentTrends(state.entries, state.config);
    box.innerHTML = window.marked ? window.marked.parse(md) : `<pre>${escapeHtml(md)}</pre>`;
  } catch (err) {
    box.innerHTML = `<span style="color:var(--danger)">${escapeHtml(err.message)}</span>`;
  }
}

async function runOnThisDayLetter() {
  const box = document.getElementById('aiResultBox');
  box.innerHTML = '✨ 「◯年前の今日」の思い出を読み込んで振り返りレターを作成中...';
  try {
    const memories = findOnThisDayEntries(new Date(), 3);
    const md = await aiService.generateOnThisDayLetter(memories, state.entries, state.config);
    box.innerHTML = window.marked ? window.marked.parse(md) : `<pre>${escapeHtml(md)}</pre>`;
  } catch (err) {
    box.innerHTML = `<span style="color:var(--danger)">${escapeHtml(err.message)}</span>`;
  }
}

// ==========================================================================
// 10. ブログ形式HTMLエクスポート ＆ Diariumインポート
// ==========================================================================
function blobToDataUrl(blob) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result);
    reader.onerror = reject;
    reader.readAsDataURL(blob);
  });
}

async function exportAsBlogHtml() {
  const monthFilter = document.getElementById('exportBlogMonth').value;
  const targetEntries = state.entries
    .filter((e) => !monthFilter || e.dateTime.startsWith(monthFilter))
    .slice()
    .sort((a, b) => new Date(a.dateTime) - new Date(b.dateTime));

  if (!targetEntries.length) {
    showToast('指定された期間の日記が見つかりません', 'danger');
    return;
  }

  showToast(`${targetEntries.length}件の日記と写真をブログHTMLに編集中...`);

  const articlesHtml = [];
  for (const entry of targetEntries) {
    const mediaMap = new Map((entry.media || []).map((m) => [m.mediaId, m]));
    const usedIds = new Set();
    const parts = (entry.body || '').split(/(!\[media\]\([^)]+\))/g);
    const blocks = [];

    for (const part of parts) {
      const match = part.match(/^!\[media\]\(([^)]+)\)$/);
      if (match) {
        const m = mediaMap.get(match[1]);
        if (m && m.type === 'photo') {
          usedIds.add(m.mediaId);
          let blob = await storage.getCachedMediaBlob(m.mediaId) || await storage.getCachedMediaBlob(`${m.mediaId}_thumb`);
          if (!blob && m.driveFileId && storage.isLoggedIn() && navigator.onLine) {
            blob = await storage.downloadFileBlob(m.driveFileId).catch(() => null);
          }
          if (blob) {
            const dataUrl = await blobToDataUrl(blob);
            blocks.push(`<figure><img src="${dataUrl}" alt="" /></figure>`);
          }
        }
      } else if (part.trim()) {
        blocks.push(`<p>${escapeHtml(part.trim()).replace(/\n/g, '<br>')}</p>`);
      }
    }

    for (const m of entry.media || []) {
      if (!usedIds.has(m.mediaId) && m.type === 'photo') {
        let blob = await storage.getCachedMediaBlob(m.mediaId) || await storage.getCachedMediaBlob(`${m.mediaId}_thumb`);
        if (!blob && m.driveFileId && storage.isLoggedIn() && navigator.onLine) {
          blob = await storage.downloadFileBlob(m.driveFileId).catch(() => null);
        }
        if (blob) {
          const dataUrl = await blobToDataUrl(blob);
          blocks.push(`<figure><img src="${dataUrl}" alt="" /></figure>`);
        }
      }
    }

    const tags = (entry.tags || []).map((t) => `<span class="tag">#${escapeHtml(t)}</span>`).join(' ');
    articlesHtml.push(`
      <article>
        <div class="meta">${entry.dateTime.replace('T', ' ')} ${entry.weather || ''} ${entry.mood || ''}</div>
        <h2>${escapeHtml(entry.title || '無題の日記')}</h2>
        <div class="tags">${tags}</div>
        <div class="content">${blocks.join('\n')}</div>
      </article>
    `);
  }

  const label = monthFilter || '全期間';
  const htmlDoc = `<!DOCTYPE html>
<html lang="ja">
<head>
<meta charset="UTF-8">
<title>MyDiarySync ブログアーカイブ（${label}）</title>
<style>
  body { font-family: "Hiragino Kaku Gothic ProN", "Noto Sans JP", sans-serif; max-width: 760px; margin: 40px auto; padding: 0 20px; background: #fafafa; color: #222; line-height: 1.85; }
  header { text-align: center; border-bottom: 2px solid #e29568; padding-bottom: 20px; margin-bottom: 40px; }
  article { background: #fff; border-radius: 12px; padding: 28px; margin-bottom: 32px; box-shadow: 0 2px 10px rgba(0,0,0,0.05); page-break-inside: avoid; }
  .meta { color: #777; font-size: 0.9rem; }
  h2 { margin: 6px 0 10px; font-size: 1.35rem; color: #111; }
  .tags { margin-bottom: 16px; }
  .tag { display: inline-block; background: #f1f5f9; color: #0284c7; padding: 2px 10px; border-radius: 999px; font-size: 0.8rem; margin-right: 6px; }
  figure { margin: 18px 0; text-align: center; }
  img { max-width: 100%; max-height: 520px; border-radius: 8px; }
  p { margin: 14px 0; }
</style>
</head>
<body>
<header>
  <h1>📔 MyDiarySync 日記アーカイブ（${label}）</h1>
  <p>出力日: ${toJstIsoString(new Date()).slice(0, 10)} / 全 ${targetEntries.length} 件</p>
</header>
${articlesHtml.join('\n')}
</body>
</html>`;

  const blob = new Blob([htmlDoc], { type: 'text/html' });
  downloadBlob(blob, `MyDiarySync_Blog_${label}.html`);
  showToast('ブログ形式HTMLを出力しました！');
}

async function handleDiariumImport(e) {
  const file = e.target.files?.[0];
  if (!file) return;
  const text = await file.text();
  let importedCount = 0;

  const replaceExisting = confirm(
    '既存の「Diarium移行」データを一度クリアしてから、今回のJSONで綺麗に再インポートしますか？'
  );

  showToast('Diariumデータを解析中...');

  try {
    const userId = storage.getCurrentUserId();
    const now = Date.now();

    if (replaceExisting) {
      const currentAll = await storage._idbGetAll('entries');
      for (const old of currentAll) {
        if (old.userId === userId && (old.id?.startsWith('diarium_') || (old.tags || []).includes('Diarium移行'))) {
          await storage._idbDelete('entries', old.storageKey);
        }
      }
    }

    if (file.name.endsWith('.json')) {
      const data = JSON.parse(text);
      const list = Array.isArray(data) ? data : (data.entries || []);

      for (const item of list) {
        const rawDate = item.date || item.dateTime || toJstIsoString(new Date());
        const dt = rawDate.slice(0, 16);
        const dateTime = dt.includes('T') ? dt : `${dt}T20:00`;

        let plainBody = item.text || item.body || '';
        if (!plainBody && item.html) {
          plainBody = htmlToCleanText(item.html);
        }

        const tagSet = new Set(['Diarium移行']);
        if (Array.isArray(item.tags)) {
          item.tags.forEach((t) => { if (t) tagSet.add(String(t).replace(/^#/, '').trim()); });
        }
        if (Array.isArray(item.people)) {
          item.people.forEach((p) => { if (p) tagSet.add(String(p).trim()); });
        }

        const rawHeading = (item.heading || item.title || '').trim();
        const hashtagMatches = `${rawHeading} ${plainBody}`.match(/#([^\s#、。,.!?！？]+)/g) || [];
        hashtagMatches.forEach((m) => tagSet.add(m.replace(/^#/, '').trim()));

        let cleanTitle = rawHeading;
        const headingWithoutTags = rawHeading.replace(/#[^\s#]+/g, '').trim();
        if (!headingWithoutTags || plainBody.startsWith(rawHeading)) {
          cleanTitle = `${rawDate.slice(0, 10)} の記録`;
        }

        const spots = [];
        const lat = item.latitude ?? item.location?.latitude ?? item.location?.lat;
        const lng = item.longitude ?? item.location?.longitude ?? item.location?.lng;
        if (typeof lat === 'number' && typeof lng === 'number' && !Number.isNaN(lat) && !Number.isNaN(lng)) {
          spots.push({
            id: `sp_${rawDate.slice(0, 10)}_${importedCount}`,
            lat,
            lng,
            label: item.location?.name || 'Diarium記録地点'
          });
        }

        let mood = '';
        if (typeof item.rating === 'number') {
          if (item.rating >= 5) mood = '😄';
          else if (item.rating === 4) mood = '🙂';
          else if (item.rating === 3) mood = '😐';
          else if (item.rating === 2) mood = '😞';
          else if (item.rating === 1) mood = '😫';
        }

        const fixedId = `diarium_${rawDate.slice(0, 10)}_${importedCount}`;

        const entry = {
          id: fixedId,
          dateTime,
          title: cleanTitle,
          body: plainBody,
          tags: Array.from(tagSet),
          mood,
          weather: '',
          media: [],
          spots,
          createdAt: now,
          updatedAt: now
        };

        await storage._idbPut('entries', {
          ...entry,
          userId,
          storageKey: `${userId}::${entry.id}`
        });
        importedCount++;
      }
    }

    state.entries = await storage.getAllLocalEntries(state.config);
    refreshAllViews();
    showToast(`Diariumデータ ${importedCount}件を取り込みました！Driveへ同期します...`);

    if (storage.isLoggedIn() && navigator.onLine) {
      await handleManualSync();
    }
  } catch (err) {
    console.error(err);
    showToast(`インポートエラー: ${err.message}`, 'danger');
  }
  e.target.value = '';
}

function htmlToCleanText(htmlStr) {
  const temp = document.createElement('div');
  const withLineBreaks = String(htmlStr)
    .replace(/<\/p>\s*<p>/gi, '\n\n')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/div>/gi, '\n');
  temp.innerHTML = withLineBreaks;
  return (temp.textContent || temp.innerText || '').trim();
}

function exportAllAsJson() {
  const blob = new Blob([JSON.stringify({ exportedAt: toJstIsoString(new Date()), entries: state.entries }, null, 2)], { type: 'application/json' });
  downloadBlob(blob, `MyDiarySync_Backup_${toJstIsoString(new Date()).slice(0, 10)}.json`);
}

function exportAllAsMarkdown() {
  const md = state.entries.map((e) =>
    `# ${e.dateTime.replace('T', ' ')} ${e.title || '無題'}\nタグ: ${(e.tags || []).map((t) => `#${t}`).join(' ')}\n\n${e.body || ''}\n\n---\n`
  ).join('\n');
  const blob = new Blob([md], { type: 'text/markdown' });
  downloadBlob(blob, `MyDiarySync_Export_${toJstIsoString(new Date()).slice(0, 10)}.md`);
}

function downloadBlob(blob, filename) {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = filename;
  a.click();
}

// ==========================================================================
// 11. Android Web Share Target / ネイティブ共有 / 生体認証 / 設定ユーティリティ
// ==========================================================================
async function checkIncomingShareTarget() {
  const params = new URLSearchParams(window.location.search);
  if (params.get('shared') !== '1') return;

  window.history.replaceState({}, '', './index.html');
  const payload = await new Promise((resolve) => {
    const req = indexedDB.open('MyDiarySync_ShareInbox', 1);
    req.onsuccess = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains('inbox')) return resolve(null);
      const tx = db.transaction('inbox', 'readwrite');
      const getReq = tx.objectStore('inbox').get('latest');
      getReq.onsuccess = () => {
        tx.objectStore('inbox').delete('latest');
        resolve(getReq.result);
      };
    };
    req.onerror = () => resolve(null);
  });

  if (!payload) return;
  openEditorForNew({ title: payload.title, body: payload.text });
  if (payload.files && payload.files.length > 0) {
    for (const file of payload.files) {
      await addFileToEditorAndInsertAtCursor(file);
    }
  }
  showToast('他のアプリから共有されたデータを受け取りました');
}

async function shareCurrentEntryNative() {
  const entry = state.activeDetailEntry;
  if (!entry || !navigator.share) {
    showToast('このブラウザは共有機能に対応していません', 'danger');
    return;
  }
  try {
    await navigator.share({
      title: entry.title || '日記の記録',
      text: `${entry.dateTime.slice(0, 10)}\n${entry.title || ''}\n\n${(entry.body || '').replace(/!\[media\]\([^)]+\)/g, '')}`
    });
  } catch {/* キャンセル時は無視 */}
}

async function registerWebAuthnCredential() {
  if (!window.PublicKeyCredential) {
    showToast('この端末・ブラウザは生体認証に対応していません', 'danger');
    return;
  }
  try {
    const challenge = crypto.getRandomValues(new Uint8Array(32));
    const cred = await navigator.credentials.create({
      publicKey: {
        challenge,
        rp: { name: 'MyDiarySync ver09' },
        user: {
          id: new TextEncoder().encode(storage.getCurrentUserId()),
          name: storage.userProfile?.email || 'user@mydiarysync',
          displayName: 'MyDiarySync User'
        },
        pubKeyCredParams: [{ type: 'public-key', alg: -7 }],
        authenticatorSelection: { userVerification: 'required' },
        timeout: 60000
      }
    });
    const credIdB64 = btoa(String.fromCharCode(...new Uint8Array(cred.rawId)));
    saveConfigToLocal({ webAuthnCredId: credIdB64 });
    showToast('生体認証（指紋/顔）ロックを登録しました');
  } catch (err) {
    showToast(`生体認証登録エラー: ${err.message}`, 'danger');
  }
}

async function unlockWithWebAuthn() {
  if (!state.config.webAuthnCredId) {
    showToast('生体認証が未登録です。PINで解除してください。', 'danger');
    return;
  }
  try {
    const rawId = Uint8Array.from(atob(state.config.webAuthnCredId), (c) => c.charCodeAt(0));
    await navigator.credentials.get({
      publicKey: {
        challenge: crypto.getRandomValues(new Uint8Array(32)),
        allowCredentials: [{ type: 'public-key', id: rawId }],
        userVerification: 'required',
        timeout: 60000
      }
    });
    document.getElementById('lockScreen').classList.add('hidden');
  } catch {
    showToast('生体認証に失敗しました', 'danger');
  }
}

function populateSettingsForm() {
  document.getElementById('cfgGoogleClientId').value = state.config.googleClientId || '';
  document.getElementById('cfgDriveFolderName').value = state.config.driveFolderName || 'MyDiarySync_Data';
  document.getElementById('cfgReadableMarkdown').checked = state.config.readableMarkdown !== false;
  document.getElementById('cfgGeminiApiKey').value = state.config.geminiApiKey || '';
  document.getElementById('cfgGeminiModel').value = state.config.geminiModel || 'gemini-2.5-flash';
  document.getElementById('cfgEncryptBody').checked = Boolean(state.config.encryptBody);
  document.getElementById('cfgEncryptPassphrase').value = state.config.encryptPassphrase || '';
  document.getElementById('cfgAppPin').value = state.config.appPin || '';
}

function handleSaveSettings() {
  saveConfigToLocal({
    googleClientId: document.getElementById('cfgGoogleClientId').value.trim(),
    driveFolderName: document.getElementById('cfgDriveFolderName').value.trim() || 'MyDiarySync_Data',
    readableMarkdown: document.getElementById('cfgReadableMarkdown').checked,
    geminiApiKey: document.getElementById('cfgGeminiApiKey').value.trim(),
    geminiModel: document.getElementById('cfgGeminiModel').value,
    encryptBody: document.getElementById('cfgEncryptBody').checked,
    encryptPassphrase: document.getElementById('cfgEncryptPassphrase').value,
    appPin: document.getElementById('cfgAppPin').value.trim()
  });
  closeModal('settingsModal');
  showToast('設定を保存しました');
}

function switchMobileTab(target, forceMapFull = false) {
  const panes = {
    timeline: document.getElementById('paneTimeline'),
    calendar: document.getElementById('paneCalendar'),
    map: document.getElementById('paneMapFull'),
    search: document.getElementById('paneSearch')
  };

  if (forceMapFull) {
    panes.map.classList.toggle('hidden');
    if (!panes.map.classList.contains('hidden') && state.fullMap) {
      setTimeout(() => state.fullMap.invalidateSize(), 150);
    }
    return;
  }

  Object.entries(panes).forEach(([key, el]) => {
    if (!el) return;
    if (key === 'map') {
      el.classList.toggle('hidden', target !== 'map');
    } else {
      el.classList.toggle('mobile-active', key === target);
    }
  });

  document.querySelectorAll('.mobile-bottom-nav .nav-item').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.target === target);
  });

  if (target === 'map' && state.fullMap) {
    setTimeout(() => state.fullMap.invalidateSize(), 150);
  }
}

function openModal(id) {
  document.getElementById(id).classList.remove('hidden');
}

function closeModal(id) {
  document.getElementById(id).classList.add('hidden');
}

function parseTagsInput(str) {
  return Array.from(
    new Set(
      (str || '')
        .split(/[\s,、#]+/)
        .map((t) => t.trim())
        .filter(Boolean)
    )
  );
}

function getAllUniqueTags() {
  const set = new Set();
  state.entries.forEach((e) => (e.tags || []).forEach((t) => set.add(t)));
  return Array.from(set);
}

function renderBodyWithWikiLinks(text) {
  const escaped = escapeHtml(text);
  return escaped.replace(/\[\[(\d{4}-\d{2}-\d{2})\]\]/g, '<a href="javascript:void(0)" class="wiki-link" data-date="$1">📅 $1</a>');
}

function escapeHtml(str) {
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function showToast(message, type = 'info') {
  const container = document.getElementById('toastContainer');
  const toast = document.createElement('div');
  toast.className = 'toast';
  if (type === 'danger') toast.style.borderLeftColor = 'var(--danger)';
  toast.textContent = message;
  container.appendChild(toast);
  setTimeout(() => toast.remove(), 3800);
}
