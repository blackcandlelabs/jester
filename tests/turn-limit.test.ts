import assert from 'node:assert/strict';
import test from 'node:test';
import { turnLimitMinutes } from '../src/server/config.ts';

test('turn limit defaults to 30 minutes when unset or invalid', () => {
  assert.equal(turnLimitMinutes(''), 30);
  assert.equal(turnLimitMinutes('soon'), 30);
  assert.equal(turnLimitMinutes('-5'), 30);
});

test('turn limit accepts a configured value and clamps it', () => {
  assert.equal(turnLimitMinutes('120'), 120);
  assert.equal(turnLimitMinutes('2.6'), 3);
  assert.equal(turnLimitMinutes('99999'), 1440);
});

test('turn limit reads NOD_TURN_MAX_MINUTES', () => {
  const previous = process.env.NOD_TURN_MAX_MINUTES;
  process.env.NOD_TURN_MAX_MINUTES = '90';
  try {
    assert.equal(turnLimitMinutes(), 90);
  } finally {
    if (previous === undefined) delete process.env.NOD_TURN_MAX_MINUTES;
    else process.env.NOD_TURN_MAX_MINUTES = previous;
  }
});
