import { useCallback, useState, type ReactNode } from 'react';
import { useLiveQuery } from 'dexie-react-hooks';
import { can, canDiscount, type Grants, type Permission } from '../../../domain/permissions';
import type { Staff } from '../../db/schema';
import { verifyApproverPin } from '../../services/pin';
import { grantsForStaff, loadRoles } from '../../services/permissions';
import { useDeps } from '../DepsContext';
import { Dialog } from './Dialog';
import { PinPad } from './PinPad';

/** What the signed-in staff member may do (live: a role edit pulled while they work takes effect). */
export function useGrants(staff: Pick<Staff, 'role' | 'roleId'>): Grants {
  const deps = useDeps();
  const roles = useLiveQuery(() => loadRoles(deps), [deps]);
  return grantsForStaff(staff, roles ?? new Map());
}

/**
 * "Ask a manager": the PIN of someone whose role holds `permission` (an owner always does). Calls `onApproved` with that person.
 * `permission` may be a list that must all be held; `discountPct` is the discount the approver's cap must reach.
 */
export function ApproverPinDialog({
  permission,
  discountPct,
  title = 'Ask a manager',
  onApproved,
  onCancel,
}: {
  permission: Permission | Permission[];
  discountPct?: number;
  title?: string;
  onApproved: (approver: Staff) => void;
  onCancel: () => void;
}) {
  const deps = useDeps();
  return (
    <Dialog title={title} onClose={onCancel} front>
      <p className="mb-3 text-center text-ink-2">A manager enters their PIN to allow this.</p>
      <div className="flex justify-center">
        <PinPad
          onSubmit={async (pin) => {
            onApproved(await verifyApproverPin(deps, pin, permission, discountPct));
          }}
        />
      </div>
    </Dialog>
  );
}

export interface Approval {
  grants: Grants;
  /** Does the signed-in staff member hold it themselves? */
  can: (p: Permission) => boolean;
  /**
   * Runs `run(null)` at once when the staff member holds the permission, else asks a manager and runs `run(approver)` with the
   * approver who held it. `discountPct` also needs a cap that reaches it. `pin` always asks, for what the server takes only
   * with a PIN's proof.
   */
  require: (p: Permission | Permission[], run: (approvedBy: Staff | null) => void, opts?: { discountPct?: number; title?: string; pin?: boolean }) => void;
  /** Render once in the screen: the PIN dialog while one is open. */
  dialog: ReactNode;
}

export function useApproval(staff: Pick<Staff, 'role' | 'roleId'>): Approval {
  const grants = useGrants(staff);
  const [ask, setAsk] = useState<{
    permission: Permission | Permission[];
    discountPct?: number;
    title?: string;
    run: (approvedBy: Staff | null) => void;
  } | null>(null);

  const require = useCallback<Approval['require']>(
    (permission, run, opts) => {
      const all = Array.isArray(permission) ? permission : [permission];
      const ok = opts?.discountPct === undefined ? all.every((p) => can(grants, p)) : canDiscount(grants, opts.discountPct);
      if (ok && !opts?.pin) run(null);
      else setAsk({ permission, discountPct: opts?.discountPct, title: opts?.title, run });
    },
    [grants],
  );

  return {
    grants,
    can: (p) => can(grants, p),
    require,
    dialog: ask ? (
      <ApproverPinDialog
        permission={ask.permission}
        discountPct={ask.discountPct}
        title={ask.title}
        onCancel={() => setAsk(null)}
        onApproved={(approver) => {
          const run = ask.run;
          setAsk(null);
          run(approver);
        }}
      />
    ) : null,
  };
}
