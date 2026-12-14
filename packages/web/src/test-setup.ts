import * as matchers from '@testing-library/jest-dom/matchers';
import { cleanup } from '@testing-library/react';
import { afterEach, expect } from 'vitest';

const matchersRecord = matchers as { default?: unknown };
const resolvedMatchers = (matchersRecord.default ?? matchers) as Parameters<
  typeof expect.extend
>[0];

expect.extend(resolvedMatchers);

afterEach(() => {
  cleanup();
});
