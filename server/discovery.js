/**
 * discovery.js — how phones find the server on the LAN.
 *
 * Layer: Network/Link. Grading item: "all clients successfully connect to the server".
 *  1. The server binds 0.0.0.0 (every interface), so it is reachable on the Wi-Fi address.
 *  2. We list this machine's private IPv4 addresses (Wi-Fi first) and print the client URL.
 *  3. A QR code of that URL is printed in the terminal → phones scan it, no typing.
 *  4. mDNS/Bonjour (multicast DNS on 224.0.0.251:5353) advertises
 *     `csen503-chat.local` + an `_http._tcp` service, so devices that support .local names
 *     can use a stable URL even if DHCP gives the laptop a new IP.
 *  5. OS-specific firewall hints, because a blocked inbound port is the #1 demo failure.
 */

import os from 'node:os';

/**
 * Non-internal IPv4 addresses, most likely Wi-Fi first.
 * @returns {{iface: string, address: string}[]}
 */
export function lanAddresses() {
  const out = [];
  for (const [iface, addrs] of Object.entries(os.networkInterfaces())) {
    for (const a of addrs ?? []) {
      if (a.family === 'IPv4' && !a.internal) out.push({ iface, address: a.address });
    }
  }
  // Prefer typical Wi-Fi/Ethernet interface names and private ranges; push VPN/virtual last.
  const score = ({ iface, address }) =>
    (/^(en0|wlan|wl|wi-?fi|eth0|en1)/i.test(iface) ? 0 : 2) +
    (/^(192\.168\.|10\.|172\.(1[6-9]|2\d|3[01])\.)/.test(address) ? 0 : 1) +
    (/(utun|tun|tap|vbox|vmnet|docker|br-|bridge|awdl|llw)/i.test(iface) ? 4 : 0);
  return out.sort((a, b) => score(a) - score(b));
}

/** Print a QR code of `url` to the terminal (scan with the phone camera). */
export async function printQr(url) {
  try {
    const { default: qrcode } = await import('qrcode-terminal');
    await new Promise((resolve) =>
      qrcode.generate(url, { small: true }, (qr) => {
        console.log(qr);
        resolve();
      }),
    );
  } catch {
    console.log('(QR code unavailable — install qrcode-terminal)');
  }
}

/**
 * Advertise the service with mDNS/Bonjour.
 * @returns {Promise<() => void>} stop function
 */
export async function startMdns({ name, httpPort, tcpPort, log }) {
  try {
    const { Bonjour } = await import('bonjour-service');
    const bonjour = new Bonjour(undefined, (err) => log.debug(`[mdns] ${err.message}`));
    const host = `${name}.local`;
    bonjour.publish({
      name: 'CSEN503 Chat',
      type: 'http',
      port: httpPort,
      host,
      txt: { path: '/', tcp: String(tcpPort) },
    });
    bonjour.publish({
      name: 'CSEN503 Chat LMP',
      type: 'lmp',
      protocol: 'tcp',
      port: tcpPort,
      host,
    });
    return () => {
      try {
        bonjour.unpublishAll(() => bonjour.destroy());
      } catch {}
    };
  } catch (err) {
    log.info(`[mdns] disabled: ${err.message}`);
    return () => {};
  }
}

/** Per-OS instructions to let phones reach the ports. */
export function firewallHints(httpPort, tcpPort) {
  switch (process.platform) {
    case 'darwin':
      return [
        'macOS: System Settings → Network → Firewall → Options… → allow incoming connections for "node"',
        '       (or accept the "allow incoming network connections" prompt on first start).',
      ];
    case 'win32':
      return [
        'Windows: allow Node.js on *Private* networks when prompted, or run (admin PowerShell):',
        `  netsh advfirewall firewall add rule name="CSEN503 chat" dir=in action=allow protocol=TCP localport=${httpPort},${tcpPort}`,
        '  and set the Wi-Fi network profile to "Private".',
      ];
    default:
      return [
        `Linux: sudo ufw allow ${httpPort}/tcp && sudo ufw allow ${tcpPort}/tcp   (if ufw is enabled)`,
      ];
  }
}
