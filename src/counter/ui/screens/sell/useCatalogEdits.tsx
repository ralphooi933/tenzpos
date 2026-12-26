import { useState } from 'react';
import type { Item, Staff } from '../../../db/schema';
import { AddItemDialog } from '../../components/AddItemDialog';
import { ApproverPinDialog, type Approval } from '../../components/Approval';
import { RenameItemDialog } from '../../components/RenameItemDialog';

/** Adding and renaming items from the Sell screen, asking a manager when the cashier may not. */
export function useCatalogEdits(staff: Staff, approval: Approval) {
  const [askOwnerPin, setAskOwnerPin] = useState(false);
  // The owner who approved adding an item (the signed-in owner, or the one whose PIN was typed); set while the form is open.
  const [addApprover, setAddApprover] = useState<Staff | null>(null);
  const [renamePin, setRenamePin] = useState<Item | null>(null);
  const [renameTarget, setRenameTarget] = useState<{ item: Item; approver: Staff } | null>(null);

  function askRename(item: Item) {
    if (approval.can('catalog')) setRenameTarget({ item, approver: staff });
    else setRenamePin(item);
  }

  const askAdd = () => (approval.can('catalog') ? setAddApprover(staff) : setAskOwnerPin(true));

  const dialogs = (
    <>
      {askOwnerPin && (
        <ApproverPinDialog
          permission="catalog"
          title="Ask a manager to add an item"
          onCancel={() => setAskOwnerPin(false)}
          onApproved={(owner) => {
            setAskOwnerPin(false);
            setAddApprover(owner);
          }}
        />
      )}
      {renamePin && (
        <ApproverPinDialog
          permission="catalog"
          title="Ask a manager to rename an item"
          onCancel={() => setRenamePin(null)}
          onApproved={(owner) => {
            setRenameTarget({ item: renamePin, approver: owner });
            setRenamePin(null);
          }}
        />
      )}
      {renameTarget && (
        <RenameItemDialog
          item={renameTarget.item}
          approvedBy={renameTarget.approver}
          onCancel={() => setRenameTarget(null)}
          onDone={() => setRenameTarget(null)}
        />
      )}
      {addApprover && <AddItemDialog staff={staff} approvedBy={addApprover} onCancel={() => setAddApprover(null)} onAdded={() => setAddApprover(null)} />}
    </>
  );

  return { askRename, askAdd, dialogs };
}
