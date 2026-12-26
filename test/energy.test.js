'use strict';

const test = require('node:test');
const assert = require('node:assert');
const Module = require('node:module');

// The `homey` module only exists on a Homey, so give device.js a minimal stand-in.
const load = Module._load;
Module._load = function patched(request, ...rest) {
  return request === 'homey' ? { Device: class {} } : load.call(this, request, ...rest);
};
const KamstrupDevice = require('../drivers/kamstrup/device');
const { EnergyFilter, CONFIRMATIONS_FIRST, CONFIRMATIONS_CONFLICT } = require('../lib/EnergyFilter');

const STEP_MS = 10000;

function createDevice(t, imported, exported) {
  t.mock.timers.enable({ apis: ['Date'], now: 1e12 });
  const device = new KamstrupDevice();
  const values = { 'meter_power.imported': imported, 'meter_power.exported': exported };
  let watts = 7200;
  let energy = [0, 0];
  Object.assign(device, {
    values,
    warning: null,
    log() {},
    error(err) { throw err; },
    homey: { __: (key) => key },
    getCapabilityValue: (key) => (key in values ? values[key] : null),
    setCapabilityValue: async (key, value) => { values[key] = value; },
    setWarning: async (text) => { device.warning = text; },
    unsetWarning: async () => { device.warning = null; },
    stats: { ok: 0, failed: 0 },
    lastChangeAt: Date.now(),
    activeWarning: null,
    energyFilter: new EnergyFilter(),
    uncountedKwh: 0,
    lastPowerAt: null,
    client: {
      readHoldingRegisters: async (start, count) => {
        const buf = Buffer.alloc(count * 2);
        if (count === 2) buf.writeInt32BE(watts, 0);
        else energy.forEach((kwh, i) => buf.writeUInt32BE(Math.round(kwh * 1000), i * 4));
        return buf;
      },
    },
  });
  device.read = async (imp, exp, power = 7200) => {
    t.mock.timers.tick(STEP_MS);
    watts = power;
    energy = [imp, exp];
    await device.readStep('power');
    await device.readStep('energy');
    device.stats.ok = 1;
    device.logStatus();
  };
  return device;
}

test('normal increases are published at once', async (t) => {
  const device = createDevice(t, 103087, 700.38);
  await device.read(103087.02, 700.38);
  assert.equal(device.values['meter_power.imported'], 103087.02);
});

test('the corrupt reading from the field is ignored and the counter keeps running', async (t) => {
  const device = createDevice(t, 103087, 700.38);
  await device.read(3127377.92, 700.38);
  assert.equal(device.values['meter_power.imported'], 103087);
  await device.read(103087.04, 700.38);
  assert.equal(device.values['meter_power.imported'], 103087.04);
});

test('a device stuck on a too high value recovers', async (t) => {
  const device = createDevice(t, 3127377.92, 700.38);
  for (let i = 1; i < CONFIRMATIONS_CONFLICT; i++) await device.read(107765 + i * 0.02, 700.9);
  assert.equal(device.values['meter_power.imported'], 3127377.92);
  await device.read(107766, 700.9);
  assert.equal(device.values['meter_power.imported'], 107766);
  assert.equal(device.values['meter_power.exported'], 700.9);
});

test('catching up after an outage is accepted once confirmed', async (t) => {
  const device = createDevice(t, 1000, 10);
  for (let i = 0; i < CONFIRMATIONS_CONFLICT; i++) await device.read(1300, 10);
  assert.equal(device.values['meter_power.imported'], 1300);
});

test('disagreeing bad readings are never confirmed', async (t) => {
  const device = createDevice(t, 1000, 10);
  for (let i = 0; i < 200; i++) await device.read(i % 2 ? 500 : 900000, 10);
  assert.equal(device.values['meter_power.imported'], 1000);
});

test('empty counters never replace a known reading', async (t) => {
  const device = createDevice(t, 1000, 10);
  for (let i = 0; i < 200; i++) await device.read(0, 0);
  assert.equal(device.values['meter_power.imported'], 1000);
});

test('the first reading must be confirmed', async (t) => {
  const device = createDevice(t, null, null);
  await device.read(3127377.92, 10);
  for (let i = 1; i < CONFIRMATIONS_FIRST; i++) await device.read(1000, 10);
  assert.equal(device.values['meter_power.imported'], null);
  await device.read(1000, 10);
  assert.equal(device.values['meter_power.imported'], 1000);
});

test('frozen counters give a warning while power is live, and it clears again', async (t) => {
  const device = createDevice(t, 1000, 10);
  for (let i = 0; i < 90; i++) await device.read(1000, 10, 7200 + i);
  assert.equal(device.warning, null);
  for (let i = 0; i < 20; i++) await device.read(1000, 10, 7200 + i);
  assert.equal(device.warning, 'warnings.stale_energy');
  await device.read(1000.02, 10);
  assert.equal(device.warning, null);
});

test('completely frozen values still give the general warning', async (t) => {
  const device = createDevice(t, 1000, 10);
  for (let i = 0; i < 25; i++) await device.read(1000, 10);
  assert.equal(device.warning, 'warnings.stale');
  await device.read(1000, 10, 7300);
  assert.equal(device.warning, null);
});
