import '@testing-library/jest-dom/vitest';
import { configure } from '@testing-library/react';
// liveQuery (dexie-react-hooks) needs a global indexedDB even when the db is given explicit fake-indexeddb options.
import 'fake-indexeddb/auto';

// findBy*/waitFor default to 1 s, which PBKDF2 PIN checks under a loaded full run can exceed.
configure({ asyncUtilTimeout: 5000 });
