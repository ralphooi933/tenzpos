// TenzPOS daily report -> Google Drive. Paste into a new Apps Script project and deploy as a web app
// (Execute as: Me, Who has access: Anyone). Set the script property DRIVE_TOKEN first.
// See docs/google-drive-report.md. The payload (the sales file) is never logged.

var FOLDER_NAME = 'TenzPOS daily reports';
var XLSX_MIME = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';

function reply_(obj) {
  return ContentService.createTextOutput(JSON.stringify(obj)).setMimeType(ContentService.MimeType.JSON);
}

// Compares every character, so the time taken does not reveal how much of the token matched.
function sameToken_(a, b) {
  a = String(a || '');
  b = String(b || '');
  var diff = a.length ^ b.length;
  var n = Math.max(a.length, b.length);
  for (var i = 0; i < n; i++) {
    diff |= (a.charCodeAt(i) || 0) ^ (b.charCodeAt(i) || 0);
  }
  return diff === 0;
}

function folder_() {
  var found = DriveApp.getFoldersByName(FOLDER_NAME);
  return found.hasNext() ? found.next() : DriveApp.createFolder(FOLDER_NAME);
}

function doPost(e) {
  var data;
  try {
    data = JSON.parse(e.postData.contents);
  } catch (err) {
    return reply_({ ok: false, error: 'bad request' });
  }
  if (data === null || typeof data !== 'object' || Array.isArray(data)) {
    return reply_({ ok: false, error: 'bad request' });
  }
  var expected = PropertiesService.getScriptProperties().getProperty('DRIVE_TOKEN');
  if (!expected || !sameToken_(data.token, expected)) {
    return reply_({ ok: false, error: 'unauthorized' });
  }
  if (typeof data.fileName !== 'string' || data.fileName === '' || typeof data.base64 !== 'string') {
    return reply_({ ok: false, error: 'bad request' });
  }
  var lock = LockService.getScriptLock();
  try {
    lock.waitLock(20000);
  } catch (err) {
    return reply_({ ok: false, error: 'busy' });
  }
  try {
    var dir = folder_();
    var blob = Utilities.newBlob(Utilities.base64Decode(data.base64), XLSX_MIME, data.fileName);
    // Create the new file first, so a failed save never loses the previous report.
    var file = dir.createFile(blob);
    var newId = file.getId();
    // Then replace: an updated report has the same name as the earlier one.
    var old = dir.getFilesByName(data.fileName);
    while (old.hasNext()) {
      var f = old.next();
      if (f.getId() !== newId) f.setTrashed(true);
    }
    return reply_({ ok: true, fileId: newId });
  } catch (err) {
    return reply_({ ok: false, error: 'save failed' });
  } finally {
    lock.releaseLock();
  }
}
