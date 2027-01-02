# Printers

TenzPOS prints receipts, table bills, order slips, deposit slips and kitchen tickets on small thermal receipt printers that
understand ESC/POS, the command set most receipt printers use. An office or home printer can be used instead, through
Android's own print screen, with limits (see below).

## Printers known to work

| Model | Notes |
|---|---|
| CODENEX LP8801TM | |

The list grows as shops report theirs. Only printers that a shop or the developers have really used go on it.

## What works

- **Bluetooth** printers, paired with the Android tablet first.
- **Wi-Fi or cable network** printers, by their IP address (port 9100).
- **USB** printers, plugged into the Android tablet (see below).
- **Office and home printers** (inkjet and laser), through Android's print screen.
- **58 mm and 80 mm** paper.
- Automatic cutter (full or partial), and a cash drawer plugged into the printer.
- **Your language.** Chinese, Tamil, Arabic script, Thai, emoji and other text the printer has no letters for is drawn by the
  tablet and printed as a picture. English and Malay print as normal text, which is faster.

## What does not work yet

- **Star printers** that do not have an ESC/POS emulation mode. Many Star models speak their own language by default; some can
  be switched to ESC/POS. Check the manual before buying.
- **Label printers** (the sticker kind). They use different commands.
- Printing from the web version. Printing needs the Android tablet app.

## Setting up

Open Settings, find **Printer** and tap **Set up step by step**. It asks how the printer is connected, helps you find it, prints
a test page and asks what you see. The next step opens once a printer is chosen and you have said that the test page came out. Without a printer, tap **No printer now, do this later**.

- **Bluetooth:** switch the printer on, open the tablet's Settings, then Bluetooth, and pair it. A common PIN is 0000 or 1234.
- **Network:** print the printer's self-test page to see its IP address (usually: switch off, hold FEED, switch on). If the
  router gives the printer a new address after a restart, reserve the address in the router's settings.

## USB printers

Plug the printer into the tablet with a USB cable and switch the printer on. In the setup choose **USB cable**, tap
**Find USB printers**, pick yours, then **Allow and use this printer** and answer **OK** to Android's question.

- **OTG adapter.** Most tablets have only a small USB-C (or micro-USB) socket, and printer cables end in the large USB-A plug.
  Use an OTG ("on the go") adapter between them. A plain charging adapter without OTG will not work.
- **Power.** The printer needs its own power lead or battery; the tablet does not power it.
- **Charging.** While the adapter is in the tablet's only socket, the tablet cannot charge, unless the adapter or hub also has a
  charging input and the tablet supports charging while it does that. Test this before a long day.
- **After unplugging.** Plug it back in and print; there is nothing to set up again. Android may ask once more whether TenzPOS
  may use the device. If it offers to always open TenzPOS for this printer, tick that and it stops asking. Android makes that
  offer only for devices that identify themselves as printers.
- **Cash drawer.** A drawer plugged into the printer works over USB as it does over Bluetooth and network.
- **Two identical printers** are told apart by serial number, where they have one.
- Some tablets have no USB host support at all. The setup then says nothing is found, or that USB is not supported.

## Office and home printers

Choose **Another printer (office or home printer)** and the paper size (A4, A5 or Letter). Receipts, bills, order slips,
deposit slips and kitchen tickets are laid out like the receipt, in one column on the sheet. In the Android app, the back
office's **Print** buttons use the same Android print screen.

Limits:

- Android's print screen opens **every time** something is printed. Someone has to tap the print button.
- **No cash drawer** and no paper cutter.
- The app cannot tell whether the page came out. Closing the print screen counts as done.
- The tablet must be able to see the printer: usually the same Wi-Fi, with a print service on the tablet (Android has a default
  one; some makers need their own app from the Play Store). "Save as PDF" also works.
- The shop logo needs internet the first time the page is made.
- It is slow for a busy counter and wastes paper. A receipt printer is the better choice for daily sales.

## Print in my language

For receipt printers (an office printer draws every language by itself). In the printer settings:

- **Auto** (normal choice): only the lines that need it are printed as pictures.
- **Always image:** the whole slip is a picture. Try this if some letters come out wrong. Printing is slower.
- **Text only:** never send pictures of text. Use this if the printer prints rubbish for pictures. Names the printer cannot show
  then come out as the item code, or "Item".

The shop logo is always a picture, whatever this is set to. The logo and QR code settings are in the back office.

## Buying advice

- Ask the seller: "Does it support ESC/POS?" If the answer is not a clear yes, choose another.
- **58 mm** is cheaper and fine for a stall or a small shop. **80 mm** fits longer names and is easier to read.
- A **network** printer is the steadiest choice for a fixed counter or a kitchen. **Bluetooth** suits a single tablet that moves.
  **USB** suits a fixed counter with no router, if the tablet can still be charged.
- If you want a cash drawer, choose a printer with a drawer port (often marked DK or RJ11).
- If you want receipts in Chinese, Tamil or Arabic script, check the printer can print pictures (graphics, or raster printing).
  Nearly all ESC/POS printers can.
- Try one before buying several: run the setup and look at the test page.

## When it does not print

| What you see | Try |
|---|---|
| Cannot reach the printer | Switch it on. Bluetooth: check it is paired and nothing else is connected to it. Network: same Wi-Fi, and check the address again. |
| Sent, but nothing comes out | Check paper and cover. If the paper comes out blank, turn the roll over. |
| USB: nothing found, or cannot reach | Check the cable and OTG adapter, switch the printer on, unplug and plug in again. |
| Stops half way | Check paper, battery or power. Print again from the receipt. |
| Boxes or rubbish instead of your language | Set "Print in my language" to Text only, and tell us the printer model. |
