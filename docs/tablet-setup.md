# Setting up the counter tablet

This guide is for the owner. Follow it in order on the day you set up the tablet, and again whenever you install a new version of the app.

You will need:

- The tablet (Xiaomi Redmi Pad 2, HyperOS)
- The app file, `app-debug.apk`
- The printer (CODENEX LP8801TM)
- The Wi-Fi password for the shop router
- The owner PIN and the device login details (from the office computer)

## 1. Install the app

1. Copy `app-debug.apk` to the tablet (email it to yourself, use a USB cable, or download it from the build page).
2. Open the file. Android will ask whether to allow installing from this source. Tap **Settings**, turn on **Allow from this source** for the app you opened the file with (Files or Chrome), go back, and tap **Install**.
3. When it is installed, tap **Open**.

**To update later:** install the new file over the old one in the same way. Your sales and settings stay. Do this only after the **Sync** screen's **Update readiness** line says the tablet is ready, or you have exported a backup (see `docs/android-build.md`, "Updating the app on the tablet").

## 2. Stop HyperOS from closing the app

HyperOS closes apps in the background to save battery. Set these for **TenzPOS**:

1. Open **Settings, Apps, Manage apps, TenzPOS**.
2. Tap **Battery saver** and choose **No restrictions**.
3. Turn **Autostart** on.
4. Open **Recents** (the square button), press and hold the TenzPOS card, and tap the lock icon so it stays in memory.

Then go to **Settings, Battery** and turn off any "Optimise for Wi-Fi" or power-saving option for the shop's opening hours.

For the screen: set **Settings, Display, Screen timeout** to 30 minutes. The app keeps the screen awake while it is open, but a longer timeout is a good backup.

## 3. Connect the tablet to the business

1. Open **TenzPOS** and go to the **Sync** screen.
2. Enter the **server address**, the **device email** and **device password** (from the office computer), and the **owner PIN**.
3. Wait for the first sync to finish. The tablet is now linked to the business.

Do this before the first shift, while you have time to fix anything.

## 4. Connect the printer

The printer settings are in the **Printer** section at the bottom of the **Sync** screen (open it with the owner PIN).

First, put the printer and the tablet on the **same Wi-Fi router** as the shop.

### Option A: Wi-Fi or network printer (recommended if the printer has a network port or Wi-Fi)

1. Print the printer's network settings (check the printer manual for the button or menu that prints them) and note its **IP address**.
2. **Give the printer a fixed IP address.** Log in to the shop router and reserve that address for the printer, so it does not change after a restart. Ask whoever set up the router if you are not sure how. If the address changes, printing stops until you enter the new one.
3. In the **Printer** section, set **Connection** to **Network (LAN)**, enter the printer's IP address, and leave the port as **9100**.
4. Tap **Save printer**.

### Option B: Bluetooth printer

1. Turn on the printer's Bluetooth and pair it in **Settings, Bluetooth** on the tablet first.
2. In the **Printer** section, set **Connection** to **Bluetooth**.
3. Type the printer's **Bluetooth address** (six pairs of letters and numbers, like `AA:BB:CC:DD:EE:FF`). You can find it in the tablet's Bluetooth settings under the paired printer, or on the printer's self-test page.
4. Optional helper: tap **Find paired printers** and pick the printer to fill in the address for you. If your printer is not in the list, type the address by hand.
5. Tap **Save printer**.
6. The first time the app uses Bluetooth, Android asks to allow **Nearby devices**. Tap **Allow**. If you tapped Don't allow, go to **Settings, Apps, Manage apps, TenzPOS, Permissions** and allow **Nearby devices**.

### Option C: USB cable, or an office printer

Plug a USB receipt printer into the tablet (you may need an OTG adapter), or print to an office or home printer through Android's print screen. Tap **Set up step by step** in the **Printer** section, or see `docs/printers.md`.

### Paper width, cut and cash drawer

- **Paper width** (58 mm or 80 mm) is set in the **back office**, not on the tablet. The Printer section only shows the current setting. Change it in the back office and the tablet picks it up on the next sync.
- **Paper cut** is chosen in the Printer section.
- **Open cash drawer with sale receipts**: tick this only if the drawer is plugged into the printer. The drawer opens only when it is ticked, and only for **cash** sales, and only for the first print of the receipt. A reprint, a test print, or a card or QR sale never opens the drawer.

### Test print

1. Check the paper width shown in the Printer section matches your roll (58 mm or 80 mm). If not, change it in the back office.
2. Tap **Test print**.
3. If the test prints, you are connected. If not, see the troubleshooting section.

## 5. Checkpoint with the real printer (required before you rely on it)

Run every item below once, with the real printer and tablet, and tick each one.

- [ ] Test print at **58 mm** (if your roll is 58 mm). The text fits the paper width.
- [ ] Test print at **80 mm** (if your roll is 80 mm). The text fits the paper width.
- [ ] Measure the ruler line on the receipt. It fits across the paper with no cut-off.
- [ ] A sample sale prints with the amounts correct, and "RM" shows before every amount.
- [ ] Unplug the printer, try to print (it should show an error, not freeze), plug it back in, and print again. It works.
- [ ] Turn the printer off and on again. Print again. It works.
- [ ] Reprint an old sale from the **History** tab (tap **Print again**). It prints the same as the original, marked REPRINT.
- [ ] If your printer has a cash drawer and **Open cash drawer with sale receipts** is ticked: a cash sale opens the drawer when you print it, and a card sale or a reprint does not.

Keep this page with the tablet. Write the date you completed it.

## 6. Taking an order (pre-orders)

All orders are keyed in on the tablet, including the ones the owner sends on WhatsApp.

1. **Ring up the items** in the cart as usual.
2. **Set the collection time.** Tap **Collect: Now** next to Pay. Pick the date and time, and enter the customer's name and phone number (both are required). If the shop is closed that day, the tablet warns "Shop is closed on …". You can still continue.
3. **Take payment or leave it unpaid:**
   - **Pay now:** the customer pays as normal. The receipt shows "Collect: <date time>".
   - **Pay at collection:** nothing is charged. An order slip prints with "ORDER — NOT PAID" and the amount due. Vouchers and discounts can't be added at this point; they are added when the customer pays.
4. **Each morning,** open **Pickups**. Pick **Today**, **Next working day** or any date. The top table shows the total of each item to prepare. Below it is each order with its time, customer, items, and **Paid** or **Not paid RM x.xx**.
5. **When an order is made,** tap **Item ready**.
6. **When the customer comes:**
   - for a paid order, tap **Item collected**;
   - for an unpaid order, tap **Collect & pay**. The customer pays at the price agreed when the order was keyed in. A voucher or discount can be added here.
7. **Red orders** say "Not collected — follow up with customer". Those customers didn't come on their day, so call them. A red order stays on the list until it is collected or cancelled.
8. **To cancel:**
   - an unpaid order can be cancelled by any cashier, with an optional reason; the back office logs who cancelled it and why;
   - a paid order needs the owner PIN and refunds the customer.

The owner sets closed weekdays and holidays in the back office, under **Settings**.

## 7. Troubleshooting

**The test print does nothing.**
- Check the printer is on, has paper, and the cover is closed.
- For a network printer: check the IP address and port 9100 in the Printer section, and that the printer and tablet are on the same router.
- For Bluetooth: check the printer is paired and the Bluetooth address is right.

**The app says to allow Nearby devices, or Bluetooth printing fails the first time.**
- Go to **Settings, Apps, Manage apps, TenzPOS, Permissions**. Allow **Nearby devices**, then try again.
- Check **Battery saver** is set to **No restrictions** (step 2).

**A Chinese or emoji item name prints as "Item".**
- The printer can only print plain English letters and numbers. Such names print as **Item**, with a note at the bottom of the receipt.

**The tablet shows an update warning.**
- Sync the tablet first. Do not install the update until the sync is complete, or export a backup from the Sync screen.

## Technical notes

- Printer protocol: ESC/POS over TCP port 9100 (through the `capacitor-tcp-socket` plugin), with a Bluetooth serial fallback (`@e-is/capacitor-bluetooth-serial`). The printer's model is CODENEX LP8801TM; its supported connection types and paper widths should be confirmed against the printer manual during the checkpoint.
- The paper widths map to 32 characters (58 mm) and 48 characters (80 mm).
- Printer config and the print service live in `src/counter/printing/`; the native plugin adapters are in `src/counter/native/` (`printers.ts`, `platform.ts`). The labels used above ("Network (LAN)", "Bluetooth address", "Find paired printers", "Save printer", "Test print") match the Printer section of the Sync screen.
- On Android 12 and newer the app asks for the **Nearby devices** permission before it uses Bluetooth. On Android 13 and newer an app cannot switch Bluetooth on, so if it is off the app says "Turn Bluetooth on".
- The keep-awake plugin (`@capacitor-community/keep-awake`) keeps the screen on while the app is open. HyperOS battery restrictions can still stop the app in the background, which is why step 2 matters.
- The app package name is `com.tenzpos.counter`. Permissions added by `scripts/android-configure.ts`: INTERNET, Bluetooth connect and scan (scan is flagged `neverForLocation`), and legacy Bluetooth for Android 11 and older.
- Build and signing: see `docs/android-build.md`.
- Still to do before the stage is finished: run the checkpoint above on the real LP8801TM and the real Redmi Pad 2 with a built APK. Until then the printing feature is code-complete but not hardware-verified.
