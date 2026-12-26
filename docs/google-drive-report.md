# Daily report to Google Drive

Each day's sales report (an Excel file) can be saved straight into your Google Drive, instead of being emailed. You set this up once. These steps are for Windows and a normal Google account.

## 1. Create the script

1. Open https://script.google.com and sign in with the Google account that should own the reports.
2. Click **New project**.
3. Delete everything in the editor, then open `scripts/drive-report.gs` from the POS folder, copy all of it and paste it in.
4. Click the disk icon to save. Name the project "TenzPOS reports" if it asks.

## 2. Set the secret token

1. Make a long random token. Open PowerShell and run:

   ```
   node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"
   ```

   Copy the long line it prints. Keep it private: anyone with it can write files to your Drive folder.
2. In the Apps Script page, click **Project Settings** (the gear on the left).
3. Under **Script Properties**, click **Add script property**. Property: `DRIVE_TOKEN`. Value: the token. Click **Save script properties**.

## 3. Deploy it as a web app

1. Click **Deploy**, then **New deployment**.
2. Click the gear next to "Select type" and choose **Web app**.
3. Execute as: **Me**. Who has access: **Anyone**. (The token is what keeps it safe.)
4. Click **Deploy**, then **Authorize access**, pick your account, and allow it. If Google says the app is not verified, click **Advanced**, then **Go to TenzPOS reports**.
5. Copy the **Web app URL**.

If you change the script later, use **Deploy**, **Manage deployments**, edit, and choose **New version**, so the URL stays the same.

## 4. Give them to the developer

Send the developer the Web app URL and the token (not in a group chat). They set them as the function secrets `DRIVE_WEBHOOK_URL` and `DRIVE_WEBHOOK_TOKEN`. Until both are set, reports keep arriving by email as before. This works on a self-hosted server only; the hosted service always emails.

## 5. What you will see in Drive

- A folder called **TenzPOS daily reports** in My Drive.
- Each evening, at the usual report time, a file named `<your shop name> sales 2026-12-06.xlsx`.
- If sales change after that, the same file is replaced with the newer figures. Older copies go to the Drive bin.
- No email is sent while Drive is set up.

## 6. The tablet button

In the counter, open **Settings** and press **Save today's report to Drive**. It saves the sales so far today as `<your shop name> sales 2026-12-06 (so far 15.42).xlsx` (Malaysia time). Any staff can press it, up to 6 times a day. It does not count as the day's official report. The message tells you the result:

- **Saved to Google Drive**: done.
- **Drive report is not set up yet**: the developer has not set the secrets.
- **No connection. Try again when online**: the tablet is offline.
- **Limit reached for today**: 6 saves already.
