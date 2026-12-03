import { afterEach } from 'vitest';
import { resetSharedReads } from '../utils/sharedReads';
import { resetSupervisedInputAvailability } from '../utils/supervisedRawInputApi';

// What the app shares between reads must not carry over from one test to the next.
afterEach(() => {
  resetSharedReads();
  resetSupervisedInputAvailability();
});
