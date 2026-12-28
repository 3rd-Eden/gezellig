import { constants } from 'node:fs';
import { access, readFile, writeFile } from 'node:fs/promises';
import { lookup } from 'node:dns/promises';
import { HOSTNAME } from './constants.js';

export const HOSTS_BEGIN = '# >>> gezellig >>>';
const HOSTS_END = '# <<< gezellig <<<';
const HOSTS_PATH = '/etc/hosts';

/** Get the IPv4 and IPv6 hosts entries for manual installation. */
export function hostsBlock() {
  return `${HOSTS_BEGIN}\n127.0.0.1 ${HOSTNAME}\n::1 ${HOSTNAME}\n${HOSTS_END}\n`;
}

/** Look up every address for the gateway and check that all are local. */
export async function hostnameStatus(resolve = lookup) {
  let records;
  try {
    records = await resolve(HOSTNAME, { all: true });
  } catch (error) {
    if (error?.code === 'ENOTFOUND' || error?.code === 'ENODATA' || error?.code === 'EAI_AGAIN') {
      return { addresses: [], loopback: false, code: error.code };
    }
    throw error;
  }

  const addresses = [];
  for (const record of Array.isArray(records) ? records : [records]) {
    const address = typeof record === 'string' ? record : record.address;
    if (address) addresses.push(address);
  }

  return {
    addresses,
    loopback: addresses.length > 0 && addresses.every(address =>
      ['127.0.0.1', '::1', '0:0:0:0:0:0:0:1', '::ffff:127.0.0.1'].includes(address))
  };
}

/** Remove only the marked Gezellig entry from a hosts file. */
export async function removeHostsBlock(options = {}) {
  const hostsPath = options.hostsPath || HOSTS_PATH;
  let text = '';
  try {
    text = await (options.readFile || readFile)(hostsPath, 'utf8');
  } catch (error) {
    return { ok: false, removed: false, reason: 'unreadable', error };
  }

  const lines = text.match(/[^\n]*\n|[^\n]+$/g) || [];
  const content = lines.map(line => line.replace(/\r?\n$/, ''));
  const begin = content.indexOf(HOSTS_BEGIN);
  const end = content.indexOf(HOSTS_END);
  const expected = hostsBlock().trimEnd().split('\n');
  if (
    begin === -1 || end !== begin + expected.length - 1 ||
    content.lastIndexOf(HOSTS_BEGIN) !== begin || content.lastIndexOf(HOSTS_END) !== end ||
    !expected.every((line, index) => content[begin + index] === line)
  ) return { ok: true, removed: false };
  const next = [...lines.slice(0, begin), ...lines.slice(end + 1)].join('');

  try {
    await (options.access || access)(hostsPath, constants.W_OK);
    await (options.writeFile || writeFile)(hostsPath, next);
  } catch (error) {
    return { ok: false, removed: false, reason: 'not-writable', error };
  }

  return { ok: true, removed: true };
}
