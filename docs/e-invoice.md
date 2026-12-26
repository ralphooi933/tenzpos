# E-invoice (MyInvois) export

The back office makes files for you to upload or review in the MyInvois portal. Nothing is sent to LHDN.

**The format was written from memory and nobody has checked it against LHDN's documents.** Check every point under "Assumptions" before you rely on the files. If you know MyInvois, an issue or a pull request that confirms or corrects one of them is very welcome.

The download is one zip: a JSON file per document (`invoices/`, `credit-notes/`) and `summary.xlsx`. The field mapping is in `src/domain/einvoice.ts`.

## Decisions
- **One consolidated invoice per outlet per month** (`CONS-YYYYMM-<outlet code>`), because each outlet is a place of business
  with its own address. Its lines are runs of consecutive receipt numbers per tablet, split by SST rate.
- An individual invoice keeps the receipt number. A credit note is `CN-<receipt>-<n>`.
- **Voided sales are invoiced and then credit-noted**, so invoices minus credit notes equals the sales report for any period,
  to the sen (sales before tax, SST, service charge, rounding, total).
- Refunds and voids use document type 02 (credit note), also when money was paid back; type 04 (refund note) is not used.
- A credit note is in the month the refund was made. It names the document the sale was last exported in; if that month was
  never exported it names the number it will have, and the screen says so.
- A sale or refund that syncs after its month was exported shows that month's consolidated invoice as **changed**, under the
  same number. A number that has been exported is never given to another document.
- The export is refused as a whole while the business details or any buyer's details are incomplete.
- A receipt over RM10,000 inside a consolidated invoice is a warning only.
- A lapsed shop can export (and the export is recorded), but cannot change details or buyers.
- Buyer details are kept in their own table with no direct API access, are never pulled by tablets, appear in audit rows only
  as masked TIN and ID number, and are deleted with history clean-up. The export log (numbers and totals) stays.

## Assumptions to check against LHDN's SDK
Format of the files:
1. UBL 2.1 JSON, document **version 1.0, unsigned** (no `UBLExtensions`/`Signature`), with the `_D`, `_A`, `_B` namespace keys
   and every value as `[{"_": ...}]`. That the portal accepts such a JSON file as an upload is not confirmed.
2. Type codes `01` invoice (also consolidated), `02` credit note, `listVersionID` `1.0`.
3. `IssueDate`/`IssueTime` are the moment of export in UTC. The sale or refund date is in `InvoicePeriod` ("Monthly" for
   consolidated, else "Transaction date"). Whether the portal refuses a consolidated invoice after its deadline (7 days
   after month end, as we understand it) is not checked here.
4. A credit note's `BillingReference` carries our document number and `UUID` `NA`: **we do not know LHDN's UUID of the
   original**, because nothing is submitted from here. LHDN very likely requires the real UUID, to be filled in from the
   portal. This is the most important point to check.
5. General public: TIN `EI00000000010`, name "General Public", ID `NA`, address `NA`, state `17`. A private buyer with a MyKad
   or army number and no TIN uses the same TIN; a passport uses `EI00000000020`. A business must give its TIN.
6. Classification codes: `004` (consolidated) for consolidated lines and their credit notes, `022` (others) otherwise. A shop
   may need other codes per item.
7. Tax types: `01` Sales Tax or `02` Service Tax (one per shop, a setting), `06` for lines with no SST. Tax scheme `OTH`,
   `UN/ECE 5153`. No tax exemption reasons.
8. Service charge is a document-level charge (`AllowanceCharge`, `ChargeIndicator` true), taxed at the sale's SST rate when it
   carried SST. Line discounts are line-level allowances. Cash rounding is `PayableRoundingAmount`.
9. Unit code `C62` (one) for every line; weighed items are quantity 1 with the grams in the description. Refund lines' unit
   price is the net divided by the quantity (6 decimals).
10. A consolidated invoice may describe ranges of receipt numbers, and one per outlet is acceptable.
11. Supplier: `IndustryClassificationCode` (MSIC) with the business activity, identifications TIN, BRN/NRIC/passport/army,
    SST and tourism tax numbers (`NA` when none). No bank account, payment means or e-mail of the supplier is required.
12. 300 KB per document is the portal's limit (the screen warns; it does not split a consolidated invoice).
13. No currency other than MYR.

Checks on input:
- Sure enough to enforce: MSIC 5 digits, Malaysian postcode 5 digits, MyKad 12 digits, state codes 01 to 17, an e-mail shape.
- **Not confirmed**: TIN (accepted loosely as 1 to 3 letters and 8 to 13 digits), SST and tourism tax numbers (free text),
  business registration number (old or new form), phone numbers, passport and army numbers.
- The list of state codes and the general TINs are from memory too.

Business rules to confirm with an accountant: that the shop is in scope for e-invoicing and from when; which industries must
not consolidate; the RM10,000 rule; whether a same-month void should instead be left out (or cancelled within 72 hours).

## Not done
- Submission to the MyInvois API, signing, validation status and LHDN UUIDs.
- Self-billed invoices (purchases), debit and refund notes.
- Checking the JSON against LHDN's schema or sandbox.
- Buyer details cannot be added at the counter after payment; use the back office.
