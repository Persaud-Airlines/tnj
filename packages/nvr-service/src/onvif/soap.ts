import crypto from 'node:crypto';
import { XMLParser } from 'fast-xml-parser';

export const xml = new XMLParser({ ignoreAttributes: false, attributeNamePrefix: '@', removeNSPrefix: true, parseTagValue: false, trimValues: true });

export class OnvifError extends Error {
  constructor(message: string, public readonly kind: 'auth' | 'network' | 'fault' | 'parse', public readonly status?: number) {
    super(message);
  }
}

function escapeXml(s: string): string {
  return s.replace(/[<>&'"]/g, (c) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', "'": '&apos;', '"': '&quot;' })[c]!);
}

/** WS-Security UsernameToken with PasswordDigest (ONVIF Core spec §5.12). */
export function wsSecurityHeader(username: string, password: string, clockOffsetMs = 0): string {
  const nonce = crypto.randomBytes(16);
  const created = new Date(Date.now() + clockOffsetMs).toISOString().replace(/\.\d{3}Z$/, 'Z');
  const digest = crypto.createHash('sha1').update(Buffer.concat([nonce, Buffer.from(created), Buffer.from(password)])).digest('base64');
  return `<wsse:Security s:mustUnderstand="1" xmlns:wsse="http://docs.oasis-open.org/wss/2004/01/oasis-200401-wss-wssecurity-secext-1.0.xsd" xmlns:wsu="http://docs.oasis-open.org/wss/2004/01/oasis-200401-wss-wssecurity-utility-1.0.xsd">
<wsse:UsernameToken><wsse:Username>${escapeXml(username)}</wsse:Username>
<wsse:Password Type="http://docs.oasis-open.org/wss/2004/01/oasis-200401-wss-username-token-profile-1.0#PasswordDigest">${digest}</wsse:Password>
<wsse:Nonce EncodingType="http://docs.oasis-open.org/wss/2004/01/oasis-200401-wss-soap-message-security-1.0#Base64Binary">${nonce.toString('base64')}</wsse:Nonce>
<wsu:Created>${created}</wsu:Created></wsse:UsernameToken></wsse:Security>`;
}

export function envelope(body: string, header = ''): string {
  return `<?xml version="1.0" encoding="UTF-8"?>
<s:Envelope xmlns:s="http://www.w3.org/2003/05/soap-envelope" xmlns:tds="http://www.onvif.org/ver10/device/wsdl" xmlns:trt="http://www.onvif.org/ver10/media/wsdl" xmlns:tt="http://www.onvif.org/ver10/schema">
<s:Header>${header}</s:Header><s:Body>${body}</s:Body></s:Envelope>`;
}

export interface SoapAuth { username: string; password: string; clockOffsetMs?: number }

export async function soapCall(url: string, body: string, auth: SoapAuth | null, timeoutMs = 8000): Promise<Record<string, unknown>> {
  const header = auth?.username ? wsSecurityHeader(auth.username, auth.password, auth.clockOffsetMs) : '';
  let res: Response;
  try {
    res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/soap+xml; charset=utf-8' },
      body: envelope(body, header),
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (e) {
    throw new OnvifError(`Could not reach ONVIF service at ${new URL(url).host}: ${(e as Error).message}`, 'network');
  }
  const text = await res.text();
  let parsed: Record<string, unknown>;
  try {
    parsed = xml.parse(text) as Record<string, unknown>;
  } catch {
    throw new OnvifError('The device returned an invalid ONVIF response.', 'parse', res.status);
  }
  const env = parsed.Envelope as Record<string, unknown> | undefined;
  const b = env?.Body as Record<string, unknown> | undefined;
  if (!b) throw new OnvifError('The device returned a response without a SOAP body.', 'parse', res.status);
  if (b.Fault) {
    const faultText = JSON.stringify(b.Fault);
    const isAuth = res.status === 401 || /NotAuthorized|Sender not Authorized|authority failure|FailedAuthentication/i.test(faultText);
    throw new OnvifError(isAuth ? 'The device rejected the ONVIF username or password.' : `ONVIF fault: ${faultText.slice(0, 300)}`, isAuth ? 'auth' : 'fault', res.status);
  }
  if (res.status === 401) throw new OnvifError('The device rejected the ONVIF username or password.', 'auth', 401);
  if (!res.ok) throw new OnvifError(`ONVIF HTTP ${res.status}`, 'fault', res.status);
  return b;
}

export function txt(v: unknown): string {
  if (v === undefined || v === null) return '';
  if (typeof v === 'object') return txt((v as Record<string, unknown>)['#text']);
  return String(v);
}

export function arr<T>(v: T | T[] | undefined): T[] {
  return v === undefined ? [] : Array.isArray(v) ? v : [v];
}
