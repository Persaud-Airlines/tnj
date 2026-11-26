/* eslint-disable @typescript-eslint/no-explicit-any -- parsed SOAP/XML trees are untyped; values are read defensively via txt()/arr(). */
import crypto from 'node:crypto';
import dgram from 'node:dgram';
import { arr, txt, xml } from './soap.js';

export interface DiscoveredDevice {
  xaddrs: string[];
  address: string;
  name: string;
  hardware: string;
  scopes: string[];
  types: string;
}

const MULTICAST = '239.255.255.250';
const PORT = 3702;

export function probeMessage(id = crypto.randomUUID()): string {
  return `<?xml version="1.0" encoding="UTF-8"?>
<e:Envelope xmlns:e="http://www.w3.org/2003/05/soap-envelope" xmlns:w="http://schemas.xmlsoap.org/ws/2004/08/addressing" xmlns:d="http://schemas.xmlsoap.org/ws/2005/04/discovery" xmlns:dn="http://www.onvif.org/ver10/network/wsdl">
<e:Header><w:MessageID>uuid:${id}</w:MessageID><w:To e:mustUnderstand="true">urn:schemas-xmlsoap-org:ws:2005:04:discovery</w:To>
<w:Action e:mustUnderstand="true">http://schemas.xmlsoap.org/ws/2005/04/discovery/Probe</w:Action></e:Header>
<e:Body><d:Probe><d:Types>dn:NetworkVideoTransmitter</d:Types></d:Probe></e:Body></e:Envelope>`;
}

export function parseProbeMatch(text: string, from: string): DiscoveredDevice | null {
  try {
    const p = xml.parse(text) as Record<string, any>;
    const matches = arr(p.Envelope?.Body?.ProbeMatches?.ProbeMatch);
    const m = matches[0];
    if (!m) return null;
    const xaddrs = txt(m.XAddrs).split(/\s+/).filter(Boolean);
    const scopes = txt(m.Scopes).split(/\s+/).filter(Boolean);
    const scope = (k: string) => decodeURIComponent(scopes.find((s) => s.includes(`/${k}/`))?.split(`/${k}/`)[1] ?? '');
    return { xaddrs, address: from, name: scope('name'), hardware: scope('hardware'), scopes, types: txt(m.Types) };
  } catch {
    return null;
  }
}

/**
 * WS-Discovery multicast probe for ONVIF devices on the local network
 * segment. Multicast does not cross routers/VLANs; devices elsewhere must be
 * added by IP address.
 */
export function discover(timeoutMs = 3000, target = MULTICAST, port = PORT): Promise<DiscoveredDevice[]> {
  return new Promise((resolve) => {
    const found = new Map<string, DiscoveredDevice>();
    const sock = dgram.createSocket({ type: 'udp4', reuseAddr: true });
    const finish = () => {
      try { sock.close(); } catch { /* closed */ }
      resolve([...found.values()]);
    };
    sock.on('message', (msg, rinfo) => {
      const d = parseProbeMatch(msg.toString('utf8'), rinfo.address);
      if (d) found.set(d.xaddrs[0] ?? rinfo.address, d);
    });
    sock.on('error', finish);
    sock.bind(0, () => {
      const m = Buffer.from(probeMessage());
      try { if (target === MULTICAST) sock.setMulticastTTL(2); } catch { /* ignore */ }
      sock.send(m, port, target);
      setTimeout(() => sock.send(m, port, target), 300);
      setTimeout(finish, timeoutMs);
    });
  });
}
