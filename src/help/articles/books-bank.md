---
title: Bank and cash
screens: /books/drawer, /books/money, /books/bank-check, /books/cashbook
role: manager
permission: bookkeeping
keywords: bank, petty cash, drawer, reconcile, statement, duit, bank in
---
Your sales are recorded for you, but TenzPOS cannot see money leave the shop or reach your bank. This is where you tell it. Use it when:

- you take the day's cash to the bank
- card or e-wallet money arrives in your bank
- someone took cash from the till, for ice or petrol for example
- once a month, you want to check the bank statement against your records

If you never do these, you can leave it alone.

## The four pages
- **Drawer money to explain**: say what cash taken out or put into the till was for.
- **Bank and petty cash**: add your bank account, record money banked and card money that arrived.
- **Check the bank**: upload your bank's CSV statement, look over the preview, tap **Upload** (the button says how many lines), then confirm the matches. If the file has one amount column and a column saying which way (DR/CR, D/K, Debit/Credit), choose that column too. If nothing in the file says which amounts are money out, TenzPOS asks you. If you leave that column out because it is about the balance, it still asks about the amounts without a + or -.
- **Cash book**: every line in and out with the balance; print it or save a spreadsheet.

## Cash from the drawer is counted once
Only the till changes the drawer's cash in your books: its cash sales and refunds, deposits, **Cash in** and **Cash out**, the count at closing, and any change before the next shift opens. What you write down here (an expense, a supplier paid, money banked, a customer paying cash) says **what that money was for**. So it is never counted twice, and you can always save it, whether or not someone typed it in at the till.

- **Paid from: the cash drawer** (or into it) is enough. **Which till record was it?** is optional. When exactly one cash in or out of that amount is near that day, it is chosen for you. So is the latest count, if it was short (or over) by exactly your amount.
- **Before the count or after the count?** Otherwise, TenzPOS may ask whether the money was taken out (or put in) before or after the drawer was last counted. Nothing is filled in for you: answer it to save. **Before the count** means during the day or earlier. **After the count** means it left (or entered) the drawer after that shift was closed; you cannot choose it for more than was left there. If more than one drawer was closed within 7 days of the latest closing, choose **Before the counts**, or **After the count at** the outlet or drawer it was. You are not asked while a shift is open, or for a date before the count. With more than one drawer, if money was taken after one drawer's count and you write it down while another drawer's shift is open, choose **After closing** on the list. Picking a till record or a closing from the list answers it too.
- **After closing on a day** (on the list): choose this when the money was taken out (or put in) after that shift was counted, for example cash taken home for the bank. You can take no more than was counted.
- Anything the till saw that nothing explains yet is listed on **Drawer money to explain**, and shows in the reports as **Drawer money not explained yet**. You may leave it there.
- Each selling tablet has its own drawer, unless two are set to share one under **Devices**. If a new drawer's first cash came out of another drawer, choose **It came from another drawer**.
- If the first shift's cash does not match the cash you typed in the opening balances, that screen says so and offers to correct it.
- A customer paying cash that never went into the drawer: choose that it was kept apart. It counts as petty cash.
- Money you gave back by bank transfer, but recorded as cash: record it as moved from the bank to the drawer.

## Cancelling a customer's cash payment
Cancel it and it is taken back. Only for money received before the books started does it ask **Did you hand the money back?**, because that changes what is booked. If you pressed "Yes, I gave it back" by mistake, open the customer and press **I did not give it back**.

## Money from before the books started
Nothing dated before the books' first day is booked. If a till record belongs to that time, choose **From before the books started** on the list.
