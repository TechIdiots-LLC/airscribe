import { EventEmitter } from 'node:events';

/**
 * The radios' links as one: a call for an SDR goes to src/sdr/, anything else to the Bluetooth sidecar, and both
 * one's events come out here, so the Manager needn't know which it's talking to.
 */
export class Links extends EventEmitter {
  /**
   * @param {{sidecar: object, sdr: object, isSdr: (mac: string) => boolean}} o - The two, and which radios are SDRs.
   */
  constructor({ sidecar, sdr, isSdr }) {
    super();
    Object.assign(this, { sidecar, sdr, isSdr });
    sidecar.on('event', (e) => this.emit('event', e));
    sidecar.on('restart', () => this.emit('restart'));
    sdr.on('event', (e) => this.emit('event', e));
  }

  /** @returns {Promise<object>} The answer, from whichever link the radio is on. */
  call(method, args = {}) {
    return (args.mac && this.isSdr(args.mac) ? this.sdr : this.sidecar).call(method, args);
  }
}
