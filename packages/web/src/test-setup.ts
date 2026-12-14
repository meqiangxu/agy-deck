import * as matchersNs from '@testing-library/jest-dom/matchers';
import { expect } from 'vitest';

const matchersRecord = matchersNs as unknown as {
  readonly default?: Parameters<typeof expect.extend>[0];
};
expect.extend(
  matchersRecord.default ??
    (matchersNs as unknown as Parameters<typeof expect.extend>[0]),
);
