import Container from '../models/Container.js';
import BillOfLading from '../models/BillOfLading.js';

/*
 * A BL follows its containers:
 *   RFS (Received for Shipment) needs every container on the BL ported in (Container Port IN);
 *   SOB (Shipped on Board) needs every container ported in and sailed (Vessel Sailing).
 * No one can skip this, Admin included. And while a BL is RFS or SOB, Port IN and Sailing of its containers
 * cannot be undone: the BL must go back to DRAFT first.
 */

const list = (rows) => rows.map((c) => c.containerNo).join(', ');

/** The message to show when the BL's containers have not reached `type` yet, or '' when they have. */
export async function blNotReady(bl, type) {
  if (type !== 'RFS' && type !== 'SOB') return '';
  const ids = (bl.containers || []).map((c) => c.container);
  if (!ids.length) return `BL ${bl.blNo} cannot be made ${type}: it has no containers.`;
  const boxes = await Container.find({ _id: { $in: ids } }).select('containerNo portInDate sailDate').lean();
  const total = ids.length;
  const notIn = boxes.filter((c) => !c.portInDate);
  const missing = total - boxes.length;
  if (notIn.length || missing) {
    const n = notIn.length + missing;
    return `BL ${bl.blNo} cannot be made ${type}: ${n} of ${total} container${total === 1 ? '' : 's'} not ported in yet` +
      `${notIn.length ? ` (${list(notIn)})` : ''}. Do Container Port IN first.`;
  }
  if (type === 'SOB') {
    const notSailed = boxes.filter((c) => !c.sailDate);
    if (notSailed.length) {
      return `BL ${bl.blNo} cannot be made SOB: ${notSailed.length} of ${total} container${total === 1 ? '' : 's'} not sailed yet` +
        ` (${list(notSailed)}). Do Vessel Sailing first, or make it RFS.`;
    }
  }
  return '';
}

/**
 * Before undoing Port IN or Sailing: the RFS / SOB BLs holding any of these containers, as
 * "BL FVM/... (SOB): CONT1, CONT2". Empty when none.
 */
export async function finalBlsHolding(containerIds) {
  const ids = containerIds.map(String);
  const bls = await BillOfLading.find({ 'containers.container': { $in: containerIds }, blType: { $in: ['RFS', 'SOB'] } })
    .select('blNo blType containers.container containers.containerNo')
    .lean();
  return bls.map((b) => {
    const nos = b.containers.filter((c) => ids.includes(String(c.container))).map((c) => c.containerNo);
    return `BL ${b.blNo} (${b.blType}): ${nos.join(', ')}`;
  });
}
