import assert from 'node:assert/strict';
import { test } from 'node:test';
import { formatPkr, parsePkr, validatePaisa } from '../src/money.js';

test('PKR conversion uses exact integer paisa, including amounts beyond JavaScript safe integers', () => {
  assert.equal(parsePkr('1000'), '100000');
  assert.equal(parsePkr('0.01'), '1');
  assert.equal(parsePkr('12.3'), '1230');
  assert.equal(parsePkr('90071992547409.93'), '9007199254740993');
  assert.equal(formatPkr('9007199254740993'), '90071992547409.93');
  assert.equal(formatPkr('-1'), '-0.01');
  assert.equal(formatPkr('0'), '0.00');
});

test('malformed, nonpositive, fractional paisa and overflowing amounts are rejected', () => {
  for (const amount of ['0', '-1', '1.001', 'NaN', 'Infinity', '1e3', '1,000', ' 12', '', '.5']) {
    assert.throws(() => parsePkr(amount), Error, amount);
  }
  for (const amount of ['0', '-1', '1.1', '01', '9223372036854775808', '1e2']) {
    assert.throws(() => validatePaisa(amount), Error, amount);
  }
  assert.throws(() => validatePaisa(100 as unknown as string));
  assert.equal(validatePaisa('9223372036854775807'), '9223372036854775807');
});
