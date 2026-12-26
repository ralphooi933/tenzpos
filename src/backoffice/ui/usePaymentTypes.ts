import { useEffect, useMemo, useState } from 'react';
import type { PaymentType } from '../../domain/paymentTypes';
import { loadPaymentTypes, paymentNamer } from '../services/paymentTypes';
import { useBoDeps } from './BoDepsContext';

/** The shop's payment types (sort order) and a function naming any payment id. Empty until loaded. */
export function usePaymentTypes(): { types: PaymentType[]; nameOf: (id: string) => string } {
  const deps = useBoDeps();
  const [types, setTypes] = useState<PaymentType[]>([]);
  useEffect(() => {
    let live = true;
    loadPaymentTypes(deps).then(
      (t) => live && setTypes(t),
      () => undefined,
    );
    return () => {
      live = false;
    };
  }, [deps]);
  const nameOf = useMemo(() => paymentNamer(types), [types]);
  return { types, nameOf };
}
