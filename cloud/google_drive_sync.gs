/**
 * SCHOLIUM — Google Drive 非公開同期ブリッジ（Google Apps Script）
 *
 * 【セットアップ手順（約2分・完全無料・Googleドライブ非公開保存）】
 * 1. https://script.google.com を開き「新しいプロジェクト」を作成。
 * 2. このファイルの中身をそのまま貼り付け、下の SECRET_TOKEN を好きな合言葉に変更。
 * 3. 右上の「デプロイ」→「新しいデプロイ」→ 種類：「ウェブアプリ」
 *    - 実行するユーザー：自分（あなたのGoogleアカウント）
 *    - アクセスできるユーザー：全員（※合言葉 SECRET_TOKEN で保護されるため安全です）
 * 4. 発行されたウェブアプリ URL（https://script.google.com/macros/s/.../exec）と合言葉を
 *    Mac版 SCHOLIUM.app と iPhone版 SCHOLIUM の「設定・同期」タブに入力して保存！
 *
 * データはあなた個人の Google Drive 内の「SCHOLIUM_Sync/scholium_sync_state.json」に
 * 非公開保存され、PCアプリとスマホ間で学習履歴・PDF抽出モジュールが自動同期されます。
 */

const SECRET_TOKEN = 'CHANGE_ME_TO_YOUR_PRIVATE_PASSPHRASE';
const FOLDER_NAME = 'SCHOLIUM_Sync';
const FILE_NAME = 'scholium_sync_state.json';

function getOrCreateSyncFile_() {
  const folders = DriveApp.getFoldersByName(FOLDER_NAME);
  const folder = folders.hasNext() ? folders.next() : DriveApp.createFolder(FOLDER_NAME);
  const files = folder.getFilesByName(FILE_NAME);
  if (files.hasNext()) {
    return files.next();
  }
  return folder.createFile(FILE_NAME, '{}', MimeType.PLAIN_TEXT);
}

function jsonOut_(obj) {
  return ContentService
    .createTextOutput(JSON.stringify(obj))
    .setMimeType(ContentService.MimeType.JSON);
}

function doGet() {
  return jsonOut_({ ok: true, service: 'SCHOLIUM Google Drive Sync Bridge' });
}

function doPost(e) {
  const lock = LockService.getScriptLock();
  lock.waitLock(15000);
  try {
    const raw = (e && e.postData && e.postData.contents) ? e.postData.contents : '{}';
    const body = JSON.parse(raw);

    if (SECRET_TOKEN && SECRET_TOKEN !== 'CHANGE_ME_TO_YOUR_PRIVATE_PASSPHRASE') {
      if ((body.secret || '') !== SECRET_TOKEN) {
        return jsonOut_({ ok: false, error: '合言葉（Secret）が一致しません。' });
      }
    }

    const file = getOrCreateSyncFile_();

    if (body.action === 'pull') {
      const content = file.getBlob().getDataAsString('UTF-8').trim();
      const parsed = content && content !== '{}' ? JSON.parse(content) : null;
      return jsonOut_({ ok: true, data: parsed });
    }

    if (body.action === 'push') {
      const nextJson = JSON.stringify(body.data || {}, null, 2);
      file.setContent(nextJson);
      return jsonOut_({ ok: true, savedAt: Date.now() });
    }

    return jsonOut_({ ok: false, error: 'Unknown action' });
  } catch (err) {
    return jsonOut_({ ok: false, error: String(err) });
  } finally {
    lock.releaseLock();
  }
}
