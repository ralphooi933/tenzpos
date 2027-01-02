# TenzPOS on one tablet (free)

Using a laptop or desktop instead? See [Using TenzPOS on a computer](#using-tenzpos-on-a-computer). An iPad or iPhone? See [Using TenzPOS on an iPad or iPhone](#using-tenzpos-on-an-ipad-or-iphone).

For a small shop that wants a till on one Android tablet. No account, no email, no monthly fee, and no internet needed.

## Before you start

- An Android tablet. A receipt printer is optional.
- Keep the tablet plugged in while you set up.
- **Your records live on this tablet.** Set up backup on the first day. Without a backup, a lost or broken tablet, or clearing TenzPOS's storage, loses everything.

## Start

1. Open TenzPOS.
2. "What will you use TenzPOS for?" Tap **A shop or restaurant**, or **An event or market stall** (see [Event](#event-a-market-stall-or-short-event) below).
3. "Where should your shop's data live?" Tap **On this device (free)**.
4. The first time, wait while the tablet gets ready. Keep the app open.

## Setup guide

After you name your shop, the back office opens with a bar at the top. It says what to do next and takes you to the page for it, and the button to press moves gently. You type your owner PIN once, not at every step. Tap **Do this later** to skip a step, **All steps** to see what is done, or **Close setup** to put the bar away. To come back, tap **Setup guide** in the counter's menu.

### 1. Name your shop and set your owner PIN

Type your shop name, your name and a 6-number PIN (twice), then tap **Create my shop**.
Why this matters: your name goes on every receipt, and your PIN keeps your shop's figures private.

**Write your PIN down. If you forget it, it cannot be recovered.** This step cannot be skipped.

### 2. Add your first items

Choose one: **Upload my menu** (fill in our simple sheet in Excel or Google Sheets, then check it before it is saved), **Add items myself**, or **Use a sample menu**, which you can remove later with **Remove the sample menu**.
Why this matters: the counter can only sell what is on your menu.

### 3. Add staff (optional)

Tap **Add staff**. Give each person their own 6-number PIN.
Why this matters: you can see who made each sale.

### 4. Connect your receipt printer (optional)

Turn the printer on and follow the page. It takes you through connecting it and a test print, and goes on once the page has come out. No printer yet? Tap **No printer now, do this later**.
Why this matters: customers who want a receipt can have one straight away.

### 5. Set up backup

1. Choose a place: **Google Drive** (your own Google account), **A folder** (on a computer, in Chrome or Edge) or **A file**. Google Drive is the safest, because the copy is not on the device. It shows only when your copy of TenzPOS was made with it.
2. Choose a **backup password** (8 or more letters or numbers) and, if you like, a hint. Write the password down somewhere that is not the tablet. TenzPOS refuses the ones guessed first, such as `password`, `12345678`, a date or your shop's name. A few words only you would put together work well.
3. Tap **Make my first backup**.

**If you forget the backup password, nobody can open your backups, not even us.** The hint can be read by anyone who has a backup file, so do not put the password in it.

Why this matters: a backup keeps your records if the tablet is lost or broken.

### 6. Make a test sale

1. Tap **Go to the counter** and enter your PIN.
2. Type the cash in your drawer and tap **Open shift**.
3. Tap an item, tap **Pay**, choose **Cash**.
4. A test sale counts in your reports. To undo it, tap **Transaction**, pick the sale and refund it.

Why this matters: the first real customer is easy.

## Every day

- Enter your PIN, open your shift, sell, and close your shift at the end of the day.
- **Back office** (in the menu) has your menu, staff, stock and reports. It asks for the owner's or a manager's PIN. Tap **Back to counter** to return.
- Today's sales are on the back office **Home** page.
- **Space on this tablet** is under Settings in the back office.

## Backup

**When it happens.** On the Android app, by itself, after you close a shift, and once a day when nobody has touched the tablet for a couple of minutes. It only works while TenzPOS is open. It waits while you are selling. **Back up now** does it straight away.

**Is it working?** The counter and the back office show **Last backup: today 18:02 ✓**. A yellow strip appears after 2 days without a good backup, and a red one after 7. Tap **Back up now** on the strip.

**The date and time matter.** Keep the tablet's date and time right. If a backup is dated later than the tablet thinks it is now (the date was wrong, or fell back after the battery ran flat), TenzPOS says so and removes no old backup until the date makes sense again. If one backup was made with a date far in the future, delete that one file yourself to start the tidying again.

**Google Drive.** Backups are in a folder called **TenzPOS Backups** in your Drive. TenzPOS can see only the files it made there, nothing else of yours. The newest backup of each of the last 14 days and of each of the last 8 weeks is kept (also for files in Downloads); older ones go to the Drive bin, which Google empties after 30 days. If Drive says it is full, delete some files and tap **Back up now**. "Not available in this build" means your copy of TenzPOS was made without Google: use a file.

**A file.** The backup is saved in the tablet's Downloads, in a folder called TenzPOS (Android 10 or newer). **A file on the tablet is lost with the tablet**, so now and then tap **Send a copy** and put it somewhere else: email it to yourself, or move it to another phone or a memory stick. On an older tablet, Send a copy is the only way.

**Sending a copy**, and showing your password hint, ask for the owner PIN.

**Your password** is asked for when you restore. You can see your hint and change the password in the back office under **Settings**, **Backup**. Older backups still open with the old password.

## Restore

**On a new tablet** (or after reinstalling):

1. Open TenzPOS and tap **Restore my shop from a backup**.
2. Tap **From Google Drive** and sign in with the same Google account, or **From a file** and pick the file ending in `.tenzpos`.
3. Type the backup password, then tap **Restore my shop**.

The tablet restarts with your shop as it was when the backup was made: menu, staff and their PINs, sales, stock and settings. Sign in with your usual PIN. Connect the printer again if it does not print. Sales made after that backup are not in it, so their receipt numbers will be used again.

**Over a shop that is already on the tablet:** open **Settings**, **Backup** in the back office, and tap **Restore my shop from a backup**. You also need the owner PIN and must type **RESTORE**. Everything on the tablet is replaced. Where the tablet can, it first makes one more backup of what is there.

**Choosing the right one.** If TenzPOS can see a newer backup of the same shop, it says so before you restore an older one. **Backups made before a restore are never removed for you**, so picking the wrong one costs nothing: restore again with the right one. When you are sure, the Backup page has **Tidy the older backups too**.

Use one tablet at a time for one shop. If you restore onto a second tablet and sell on both, the two will not join up again, and both will write backups under the same shop.

## Moving to a server

When your shop grows (a second tablet, a back office on a computer), move it to a server: TenzPOS online, or one you run yourself ([self-host.md](self-host.md)). Your menu, staff and PINs, members and their points and credit, stock, past sales, receipt numbers and shifts move with you.

**Before you start:** internet, an email address, and for your own server its address and public (anon) key. Make sure the tablet's date and time are right.

1. Open **Settings** on the counter and tap **Move this shop to a server**. Type the owner PIN.
2. **Back up.** A new backup is required before you go on.
3. **Sign in**, or tap **I am new here** to make your account. If an email arrives, open its link, then come back and tap **Sign in**.
4. Agree to the terms and tap **Copy my shop**. Keep the app open. The server adds everything up and compares it with the tablet. If anything differs, nothing is kept and the screen says what.
5. Tap **Switch this tablet**. It now works with the server. Receipt numbers carry on.

**Stopping.** Before the last button you can tap **Cancel the move**, or simply close the app: the tablet works as before. Selling pauses only while the move screen is open. If you sell after copying and before switching, the app sees it and asks you to make a new copy (the old, unused one can be deleted from the server's back office). Unfinished uploads are removed from the server after a week.

**After the move.**

- Sign in to the back office on the web with the same email.
- Other staff who need their own web login are invited again under **Team**. Extra tablets are added under **Devices**.
- Set up again: the daily report email, QR ordering, and anything under billing. These are not copied.
- Check your pictures and receipt printer.
- Old activity-log entries are marked **Imported**: they came from the tablet.
- Your old records stay on the tablet, unused. When you are sure, remove them: **Settings, Owner settings, Old copy on this tablet**. Keep your last backup.

**If your shop was made with an earlier version** and refunds say "approval proof invalid", set the owner PIN again (**Back office, Staff**).

## Event: a market stall or short event

For a bazaar, fair or pop-up. It is the same app and the same data with fewer, bigger screens.

### Set up (8 steps)

Only step 1 has to be done now. Tap **Do this later** on any other step; **Setup guide** in the counter's menu brings you back.

1. **Name your stall and set your owner PIN.**
2. **Make your quick menu.** Add your items, or start from a sample menu. After an earlier event your menu is still there.
3. **Say how many you brought.** Type the numbers and tap **Save the numbers**. They go on the event when you start it.
4. **Add your payment QR picture.** Save the QR picture from your bank app first.
5. **Connect your receipt printer** (optional).
6. **Set up backup.** Google Drive or a file, as described in **Backup** above. Your figures live only on this device until you do.
7. **Make a test sale.** Tap **No event today: just open the till**. Refund the test sale afterwards.
8. **Start your event.** Name, dates and the cash you start each day with.

### Selling

- Tap the big item buttons, then **Pay** and **Cash**: tap RM10, RM20, RM50 or RM100 and the change is shown.
- **QR pay** shows your picture. Look at your phone, then tap **Paid**. TenzPOS does not check that the money arrived.
- Each day, count your cash to open the day and again to close it (**Settings**, then **Close shift**).
- At the end, tap **End the event**. The **Event report** in the back office covers the whole event.

### What Event leaves out

Members and points, vouchers, combo and special-price promotions (percent or amount off and buy X get Y stay), tables, the kitchen screen, ordering from customers' phones, purchasing and suppliers, recipes, transfers, stock-takes, bookings and deposits, e-invoice, outlets, role editing and the audit log screen (actions are still recorded).

### Switching to the full version, and back

The owner does this in **Back office**, then **Settings**, then **What you use TenzPOS for**. Nothing is deleted or changed, and you can switch back at any time. End a running event before switching to the full version. Before switching to Event, settle unpaid table bills, use or return booking deposits and turn QR ordering off.

On an online shop, the same setting is used by the back office and every tablet; tablets change on their next sync. Choosing "An event or market stall" on a new tablet is not enough by itself: the owner also chooses Event in the back office.

## What one tablet does not do

Ordering from customers' phones, a second kitchen screen (kitchen printing works), more than one outlet, inviting people by email, and the daily report email. These need an online TenzPOS shop.

## If something goes wrong

- The screen says what happened and what to tap, usually **Try again**.
- "TenzPOS is already open": close the other TenzPOS window.
- "Not saved yet": the storage is full. Keep TenzPOS open and delete photos, videos or apps you do not need. Sales keep working and wait in a queue; they are saved by themselves once there is space.
- "Too many tries": wait 5 minutes with TenzPOS open. Changing the date does not shorten it.
- "That is not the backup password": check capital letters. Tap **Show my backup password hint**.
- "This backup file is damaged": choose an older backup.
- "This backup was made by a newer TenzPOS": install the newest TenzPOS first.
- After an app update fails: your data has not changed. Tap **Try again**, or install the version you had before.

# Using TenzPOS on a computer

The same free shop, on a Windows PC, a Mac or a Chromebook, for shops with no tablet. No account and no monthly fee.

## Before you start

- Use **Google Chrome** or **Microsoft Edge** if you can. Safari and Firefox work for selling, but cannot connect straight to a receipt printer, and Firefox cannot install the app.
- Use a normal window, not a private or incognito one.
- Always use the **same browser** and the same computer account. Another browser does not see your shop.

## Start

1. Open your TenzPOS web address.
2. Tap **A shop or restaurant**, then **On this computer (free)**. If your browser cannot do it, the screen says why.
3. Name your shop and set your owner PIN. If the browser asks to keep data, choose **Allow**.
4. Follow the setup guide, the same as on a tablet (above).

## Install it

Installed, TenzPOS has its own icon and window and opens with no internet.

- **Chrome or Edge:** tap the link **Install TenzPOS on this computer** on Home or the Backup page, or the install icon at the right of the address bar.
- **Safari on a Mac:** open **File**, then **Add to Dock**.
- **Chromebook:** same as Chrome.

The first time you open it you need the internet. After the Backup page says "Saved on this computer", you do not.

**Updates.** TenzPOS is saved in your browser so that it works offline, and it stays on that saved version until you say otherwise. When a new version is ready, a message at the bottom of the screen says so. Nothing changes until you tap **Update now**, and your shop stays as it is. Finish or clear the sale first.

## Keep your data safe

Your shop is stored **inside the browser on this computer**. There is no other copy.

- **Never clear browsing data, cookies or "site data" for TenzPOS. That deletes your shop.** Watch out for "clear everything when I close the browser" settings and clean-up programs.
- Do not remove the browser, or the computer account you use.
- If you see "Your browser may delete your shop's data", tap **Turn on backup**. Installing TenzPOS also helps. Browsers may clear a website's data when the disk is almost full; the message goes away once you have a backup.
- On a Mac, Safari may remove a website's data after some days without use. Add TenzPOS to the Dock, or use Chrome.
- **Backup to a folder** (Chrome or Edge). Choose a folder once, best on a USB stick or inside your OneDrive or iCloud Drive folder. Every backup is then saved there. Keep these files safe: do not delete, rename or move them. After the browser is closed it may ask for one tap on **Keep saving**.
- **Backup to a file** (other browsers). Nothing is saved by itself: at the end of every day you sell, tap **Save a copy** on the Backup page, move the file to a USB stick or your email, then tap **Yes, it is saved**. TenzPOS reminds you on the counter.
- **Space on this computer** is under Settings in the back office.

## Print

Open **Settings**, **Receipt printer** in the back office.

**Print through this computer** (works with every printer and browser):

1. Set the printer up on the computer first, so other programs can print to it.
2. Choose the paper: **80 mm receipt roll**, **58 mm receipt roll**, or A4.
3. Each time you print, the print window opens. Choose your printer and click **Print**. For receipt rolls, set margins to **None** and turn off "Headers and footers" if they appear.
4. This way cannot open a cash drawer.

**Connect a receipt printer** (Chrome and Edge only; prints at once and can open the cash drawer):

- **USB cable:** tap **Choose your USB printer** and pick it. On Windows the computer usually keeps the printer for itself; if the test page fails, use "Print through this computer".
- **Bluetooth or serial port:** pair it in the computer's Bluetooth settings first, then tap **Choose the port**. Try speed 9600 first.

## Keyboard

- **Enter** opens payment, and completes the sale once the money is in.
- **Esc** closes a box.
- Number keys type your PIN and the cash received.

## One window at a time

If you open TenzPOS twice, the second one says **"TenzPOS is already open in another tab"**. Use the first one.

# Using TenzPOS on an iPad or iPhone

The same free shop. On a phone, the cart opens from the bar at the bottom of the selling screen.

## Start

1. Open your TenzPOS web address in **Safari**.
2. Tap **Share** (the square with an arrow pointing up), then **Add to Home Screen**, then **Add**. If you see "Open as Web App", leave it on.
3. Open TenzPOS **from its new icon**, every time. Safari and the icon do not share your shop.
4. Tap **A shop or restaurant**, then **On this iPad (free)**, and follow the setup.

## Keep your data safe

- **Never remove the TenzPOS icon, or clear Safari's website data. That deletes your shop.**
- **It never backs up by itself.** At the end of every day you sell, open **Settings**, **Backup**, tap **Send a copy**, and send the file to your email, iCloud Drive or another phone.

## What is different

- **Printing** needs a printer with AirPrint on the same Wi-Fi. Small Bluetooth and USB receipt printers do not work, and the cash drawer does not open by itself.
- **Google Drive backup** is not offered yet.

# Updates (every device)

On a computer, iPad or iPhone, a message says when a new version is ready: tap **Update now**. The Android app asks GitHub once a day whether there is a newer version, and shows a message when there is. It sends nothing about your shop. Make a backup, then install the new version over the old one. Never remove the old one first: that deletes your shop.
