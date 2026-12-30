import { useCallback, useEffect, useState, type FormEvent } from 'react';
import type { ShopRole } from '../../services/auth';
import { listRoles, myPermissions, setMemberRole, type RoleRow } from '../../services/roles';
import { inviteMember, listTeam, removeMember, withdrawInvite, type Team as TeamData } from '../../services/team';
import { useBoDeps } from '../BoDepsContext';
import { useShop } from '../ShopContext';
import { Field, inputClass } from '../components/Field';
import { Badge, Button, errorBoxClass } from '../../../ui';
import { reasonOf } from '../errors';

const ROLE_LABEL: Record<ShopRole, string> = { owner: 'Owner', manager: 'Manager', staff: 'Staff (tablet only)' };

/** People who can sign in to this shop: its members and the invitations still waiting. */
export function Team() {
  const deps = useBoDeps();
  // Lapsed: only removing people and withdrawing invitations works.
  const { shopId, whoami, readOnly } = useShop();
  const myRole = whoami?.shops.find((s) => s.id === shopId)?.role;
  const [team, setTeam] = useState<TeamData | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [email, setEmail] = useState('');
  const [role, setRole] = useState<ShopRole>('manager');
  const [busy, setBusy] = useState(false);
  const [sent, setSent] = useState<string | null>(null);
  const [roles, setRoles] = useState<RoleRow[]>([]);
  // A manager with a role of their own may invite tablet staff only.
  const [limited, setLimited] = useState(false);
  // The person whose removal is waiting for a second click.
  const [removing, setRemoving] = useState<string | null>(null);

  const reload = useCallback(async () => {
    if (shopId) setTeam(await listTeam(deps, shopId));
  }, [deps, shopId]);

  useEffect(() => {
    reload().catch((e: unknown) => setError(reasonOf(e)));
  }, [reload]);

  useEffect(() => {
    listRoles(deps).then(setRoles, () => undefined);
    myPermissions(deps).then(
      (p) => {
        setLimited(!p.unrestricted);
        if (!p.unrestricted) setRole('staff');
      },
      () => undefined,
    );
  }, [deps]);

  async function changeOverride(userId: string, roleId: string) {
    if (!shopId) return;
    setError(null);
    try {
      await setMemberRole(deps, { shopId, userId, roleId: roleId === '' ? null : roleId });
      await reload();
    } catch (err) {
      setError(reasonOf(err));
    }
  }

  async function take(action: () => Promise<void>) {
    setError(null);
    setSent(null);
    try {
      await action();
      await reload();
    } catch (err) {
      setError(reasonOf(err));
    } finally {
      setRemoving(null);
    }
  }

  async function submit(e: FormEvent) {
    e.preventDefault();
    if (!shopId) return;
    setBusy(true);
    setError(null);
    setSent(null);
    try {
      await inviteMember(deps, { shopId, email, role });
      setSent(email.trim().toLowerCase());
      setEmail('');
      await reload();
    } catch (err) {
      setError(reasonOf(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <section>
      <h1 className="text-[26px] font-[750] tracking-tight">Team</h1>
      <p className="mt-1 max-w-2xl text-ink-2">
        People who sign in to this back office. They are asked to join when they sign in or sign up with the invited email address. An invitation lasts seven days.
      </p>
      <fieldset disabled={readOnly} className="m-0 min-w-0 border-0 p-0">
      <form
        aria-label="Invite form"
        noValidate
        onSubmit={(e) => void submit(e)}
        className="mt-3 grid max-w-2xl grid-cols-[1fr_auto] items-end gap-3 rounded-2xl border border-line bg-surface p-4"
      >
        <Field label="Email to invite">
          <input className={inputClass} type="email" autoComplete="off" value={email} onChange={(e) => setEmail(e.target.value)} />
        </Field>
        <Field label="Role">
          <select className={inputClass} value={role} onChange={(e) => setRole(e.target.value as ShopRole)}>
            {myRole === 'owner' ? <option value="owner">Owner</option> : null}
            {limited ? null : <option value="manager">Manager</option>}
            <option value="staff">Staff</option>
          </select>
        </Field>
        <div className="col-span-2 flex items-center gap-2">
          <Button variant="primary" type="submit" disabled={busy} className="text-sm">
            Send invite
          </Button>
          <span className="text-sm text-ink-2">Owners and managers can use the back office; staff only use the tablet.</span>
        </div>
        {sent ? (
          <p role="status" className="col-span-2 text-sm text-live">
            Invited {sent}. They are asked to join the next time they sign in.
          </p>
        ) : null}
        {error ? (
          <p role="alert" className={`col-span-2 text-sm ${errorBoxClass}`}>
            {error}
          </p>
        ) : null}
      </form>
      </fieldset>

      <h2 className="mt-6 text-lg font-bold">Members</h2>
      {team ? (
        <ul aria-label="Members" className="mt-2 flex max-w-3xl flex-col gap-2">
          {team.members.map((m) => (
            <li key={m.userId} className="flex items-center justify-between rounded-2xl border border-line bg-surface p-4">
              <span className="font-medium">{m.email ?? m.userId}</span>
              <span className="flex items-center gap-2">
                {m.role === 'manager' && roles.length > 0 ? (
                  <select
                    aria-label={`Back-office permissions for ${m.email ?? m.userId}`}
                    className={`${inputClass} !min-h-0 py-1 text-sm`}
                    value={m.roleId ?? ''}
                    disabled={readOnly}
                    onChange={(e) => void changeOverride(m.userId, e.target.value)}
                  >
                    <option value="">Everything</option>
                    {roles.map((r) => (
                      <option key={r.id} value={r.id}>
                        {r.name}
                      </option>
                    ))}
                  </select>
                ) : null}
                <Badge tone={m.role === 'owner' ? 'live' : 'neutral'}>{ROLE_LABEL[m.role]}</Badge>
                {myRole !== 'owner' || !shopId ? null : removing === m.userId ? (
                  <>
                    <Button className="text-sm" onClick={() => void take(() => removeMember(deps, shopId, m.userId))}>
                      {`Yes, remove ${m.email ?? m.userId}`}
                    </Button>
                    <Button className="text-sm" onClick={() => setRemoving(null)}>
                      Keep
                    </Button>
                  </>
                ) : (
                  <Button className="text-sm" aria-label={`Remove ${m.email ?? m.userId}`} onClick={() => setRemoving(m.userId)}>
                    Remove
                  </Button>
                )}
              </span>
            </li>
          ))}
        </ul>
      ) : (
        <p className="mt-2 text-ink-2">Loading...</p>
      )}

      {team && team.invites.length > 0 ? (
        <>
          <h2 className="mt-6 text-lg font-bold">Waiting to join</h2>
          <ul aria-label="Pending invites" className="mt-2 flex max-w-3xl flex-col gap-2">
            {team.invites.map((i) => (
              <li key={i.email} className="flex items-center justify-between rounded-2xl border border-line bg-surface p-4">
                <span className="font-medium">{i.email}</span>
                <span className="flex items-center gap-2">
                  <Badge tone="warn">{ROLE_LABEL[i.role]} · invited</Badge>
                  {myRole === 'owner' && shopId ? (
                    <Button className="text-sm" aria-label={`Withdraw the invitation to ${i.email}`} onClick={() => void take(() => withdrawInvite(deps, shopId, i.email))}>
                      Withdraw
                    </Button>
                  ) : null}
                </span>
              </li>
            ))}
          </ul>
        </>
      ) : null}
    </section>
  );
}
