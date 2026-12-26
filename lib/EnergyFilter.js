'use strict';

const MAX_POWER_KW = 100; // far above what a directly connected meter can carry
const MARGIN_KWH = 1; // allows for the module updating its counters in steps
const CONFIRMATIONS_FIRST = 3; // nothing to compare with yet
const CONFIRMATIONS_CONFLICT = 30; // about 5 minutes at the default request interval

/** True when `next` can follow `prev` after `elapsedMs`: no decrease and no impossible jump. */
function canFollow(prev, next, elapsedMs) {
  const limit = MARGIN_KWH + MAX_POWER_KW * (elapsedMs / 3600000);
  return ['imported', 'exported'].every((key) => {
    const delta = next[key] - prev[key];
    return delta >= 0 && delta <= limit;
  });
}

/**
 * Decides which meter readings to publish. The module occasionally returns a corrupt
 * counter. A reading that does not fit the published one is held back until a series of
 * consecutive readings agrees on it. That stops single bad reads, and it also lets the
 * device recover if a wrong value was published after all.
 */
class EnergyFilter {

  constructor(now = Date.now()) {
    this.lastFitAt = now;
    this.candidate = null;
    this.zeroSeen = false;
  }

  /**
   * `published` is the reading Homey shows now, with null for values never set.
   * Returns { accept, note }, where note is a line for the log or null.
   */
  check(published, reading, now = Date.now()) {
    const known = published.imported !== null && published.exported !== null;

    if (known && canFollow(published, reading, now - this.lastFitAt)) {
      return this.accept(now, null);
    }

    if (known && reading.imported === 0) {
      // Never confirm an empty counter: it means the module has no meter data.
      const note = this.zeroSeen ? null : 'Ignoring empty meter reading';
      this.zeroSeen = true;
      this.candidate = null;
      return { accept: false, note };
    }
    this.zeroSeen = false;

    const text = `import ${reading.imported}, export ${reading.exported}`;
    const previous = this.candidate;
    const agrees = previous !== null && canFollow(previous.reading, reading, now - previous.at);
    const count = agrees ? previous.count + 1 : 1;

    if (count >= (known ? CONFIRMATIONS_CONFLICT : CONFIRMATIONS_FIRST)) {
      return this.accept(now, `Meter reading confirmed by ${count} readings in a row (${text})`);
    }
    this.candidate = { reading, count, at: now };
    return {
      accept: false,
      note: known && !agrees ? `Holding back implausible meter reading (${text})` : null,
    };
  }

  accept(now, note) {
    this.lastFitAt = now;
    this.candidate = null;
    this.zeroSeen = false;
    return { accept: true, note };
  }

}

module.exports = { EnergyFilter, CONFIRMATIONS_FIRST, CONFIRMATIONS_CONFLICT };
