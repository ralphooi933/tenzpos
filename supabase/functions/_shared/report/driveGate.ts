// The Drive secrets belong to the whole server. On a hosted server that would put every shop's sales report in one
// person's Drive, so the Drive export exists only for a self-hosted server. Anything unsure means off (email stays).
export async function driveEnabled(
  cfg: { url: string; token: string; envBillingMode: string },
  /** public.deployment_billing_mode(), or null when it could not be read. */
  billingMode: () => Promise<string | null>,
): Promise<boolean> {
  if (cfg.url === '' || cfg.token === '' || cfg.envBillingMode === 'hosted') return false;
  try {
    return (await billingMode()) === 'selfhost';
  } catch {
    return false;
  }
}
