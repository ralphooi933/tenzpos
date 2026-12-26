# Running the TenzPOS server on your own computer

This sets up the sync server on your own PC for trying things out. **Nothing goes online:**
the server, its database and Studio (the admin screen) run only on this computer.

1. **Install Docker Desktop** from docker.com, open it, and wait until it says "Engine running".
2. **Start the server.** Open a terminal in the project folder and run `npx supabase start`.
   The first time takes a few minutes. It builds the database from `supabase/migrations`.
   When it finishes it prints an **API URL** (`http://127.0.0.1:54321`) and an **anon key**.
   Keep both. To stop the server later, run `npx supabase stop`.
3. **Create two logins in Studio.** Open Studio at `http://127.0.0.1:54323`, go to
   **Authentication → Users → Add user** (tick "Auto Confirm User"), and add:
   - the owner (your email and a password), and
   - the tablet, e.g. `t1@tenzpos.local` with its own password.
   Studio is the only place logins are made (the back office never holds the server's secret key).
   No SQL is needed: the first time the owner signs in, the back office asks them to **Name your shop**.
   Someone who should sign in to the same shop later is added on the **Team** page (their email and a
   role); they join when they sign in with that email.
4. **Set up the owner in the back office.** Copy `.env.example` to `.env.local`, put the
   API URL and anon key from step 2 in it, run `npm run dev`, and open
   `http://localhost:5173/backoffice.html`. Sign in with the owner's email and password.
   The first time, the page asks you to **Name your shop**, then to **Set up the owner**: enter your name and a
   six-digit PIN twice. Nothing is inserted by hand. Then open **Staff** to add the
   people who use the tablet (each gets their own six-digit PIN), and open **Devices**:
   enter the tablet's email (`t1@tenzpos.local`) and a device id such as `T1`, and tap
   **Provision tablet**. No SQL is needed. To stop a lost tablet, tap **Revoke** next to it
   (provision it again to bring it back).
5. **Connect the tablet.** A new tablet starts blank, with no staff and no PIN pad: it shows
   **Set up this tablet**. Enter the
   **Server URL** (the API URL, using this PC's network address instead of `127.0.0.1`),
   the **Anon key**, and the tablet's email and password. Tap **Bind device**. The tablet then loads the catalog and staff and shows the PIN pad.
   (A development build, `npm run dev`, starts with demo staff and PINs instead; a real build never does.)
   Once bound it reports each good sync, and **Devices** shows "Last synced" and what is still waiting.
   The tablet stays usable offline; it sends its sales whenever it can reach this PC.

## The back office, start to finish

1. Start the server (step 2), add the owner and the tablet in Studio (step 3).
2. Open `http://localhost:5173/backoffice.html`, sign in, and complete **Set up the owner** (step 4).
3. Under **Devices**, provision the tablet's email with a device id, then bind the tablet (step 5).
4. Day to day: **Catalog**, **Promotions**, **Vouchers**, **Staff**, **Settings** (receipt and report emails), **Stock**
   (counts and adjustments reach the tablet on its next sync), **Pre-orders**, **Dashboard**, **Sales** and **Shifts**.
5. **Export** gives Excel (five sheets) or CSV for any range of days; **Catalog → Import** loads items from Excel or CSV.
6. **Delete history** is the only way sales history is ever removed. Pick a date; export every day before it to
   Excel in the same browser session; enter the owner PIN; type `DELETE HISTORY BEFORE <date>`. It is refused unless
   every active tablet has reported within the last 15 minutes with nothing waiting and no problems (open each
   tablet and tap **Sync now** first; the screen shows each tablet's last report time). Stock on hand does not
   change, open pre-orders and their payments stay, and each tablet applies the deletion on its next sync
   (after its own queue is empty).

If something goes wrong, the tablet keeps every sale. Use **Export backup** on the Sync screen
before resetting anything.
