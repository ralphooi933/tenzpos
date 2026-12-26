// Edge Function entry. Excluded from tsc (Deno global, npm: specifiers); logic lives in _shared/billing.
import { createPortalHandler } from '../_shared/billing/handlers.ts';
import { ownerDeps } from '../_shared/billing/wire.ts';

Deno.serve(createPortalHandler(ownerDeps()));
