/* eslint-disable @typescript-eslint/no-explicit-any -- parsed SOAP/XML trees are untyped; values are read defensively via txt()/arr(). */
import { arr, OnvifError, soapCall, txt, type SoapAuth } from './soap.js';

export interface OnvifDeviceInfo { manufacturer: string; model: string; firmware: string; serial: string; hardwareId: string }
export interface OnvifProfile {
  token: string; name: string; encoding: string; width: number; height: number; fps: number | null; bitrateKbps: number | null;
}

function isPrivateHost(h: string): boolean {
  return /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|169\.254\.)/.test(h);
}

/**
 * Minimal ONVIF Profile S client: device information, media profiles and RTSP
 * stream URIs. Deliberately small (Device + Media ver10 services) — this is
 * the portion of ONVIF virtually all IP cameras and DVR/NVRs implement.
 */
export class OnvifClient {
  private clockOffsetMs = 0;
  private mediaXaddr: string | null = null;

  constructor(public readonly xaddr: string, private readonly creds: { username: string; password: string } | null) {}

  private auth(): SoapAuth | null {
    return this.creds?.username ? { ...this.creds, clockOffsetMs: this.clockOffsetMs } : null;
  }

  /** Learn the device's clock offset so WS-Security timestamps are accepted. */
  async syncClock(): Promise<void> {
    try {
      const b = await soapCall(this.xaddr, '<tds:GetSystemDateAndTime/>', null);
      const r = b.GetSystemDateAndTimeResponse as Record<string, any> | undefined;
      const utc = r?.SystemDateAndTime?.UTCDateTime;
      if (utc) {
        const d = utc.Date;
        const t = utc.Time;
        const dev = Date.UTC(Number(txt(d.Year)), Number(txt(d.Month)) - 1, Number(txt(d.Day)), Number(txt(t.Hour)), Number(txt(t.Minute)), Number(txt(t.Second)));
        if (Number.isFinite(dev)) this.clockOffsetMs = dev - Date.now();
      }
    } catch {
      /* some devices require auth even for this; ignore */
    }
  }

  get clockOffset(): number { return this.clockOffsetMs; }

  async deviceInfo(): Promise<OnvifDeviceInfo> {
    const b = await soapCall(this.xaddr, '<tds:GetDeviceInformation/>', this.auth());
    const r = (b.GetDeviceInformationResponse ?? {}) as Record<string, unknown>;
    return {
      manufacturer: txt(r.Manufacturer), model: txt(r.Model), firmware: txt(r.FirmwareVersion), serial: txt(r.SerialNumber), hardwareId: txt(r.HardwareId),
    };
  }

  async media(): Promise<string> {
    if (this.mediaXaddr) return this.mediaXaddr;
    try {
      const b = await soapCall(this.xaddr, '<tds:GetCapabilities><tds:Category>Media</tds:Category></tds:GetCapabilities>', this.auth());
      const caps = (b.GetCapabilitiesResponse as Record<string, any> | undefined)?.Capabilities;
      const x = txt(caps?.Media?.XAddr);
      this.mediaXaddr = x ? this.fixHost(x) : this.xaddr;
    } catch (e) {
      if (e instanceof OnvifError && e.kind === 'auth') throw e;
      this.mediaXaddr = this.xaddr;
    }
    return this.mediaXaddr;
  }

  async profiles(): Promise<OnvifProfile[]> {
    const b = await soapCall(await this.media(), '<trt:GetProfiles/>', this.auth());
    const r = (b.GetProfilesResponse ?? {}) as Record<string, unknown>;
    return arr(r.Profiles as Record<string, any> | Record<string, any>[]).map((p) => {
      const v = p.VideoEncoderConfiguration ?? {};
      const fps = Number(txt(v.RateControl?.FrameRateLimit));
      const br = Number(txt(v.RateControl?.BitrateLimit));
      return {
        token: String(p['@token'] ?? ''), name: txt(p.Name), encoding: txt(v.Encoding),
        width: Number(txt(v.Resolution?.Width)) || 0, height: Number(txt(v.Resolution?.Height)) || 0,
        fps: Number.isFinite(fps) && fps > 0 ? fps : null, bitrateKbps: Number.isFinite(br) && br > 0 ? br : null,
      };
    }).filter((p) => p.token);
  }

  async streamUri(profileToken: string): Promise<string> {
    const body = `<trt:GetStreamUri><trt:StreamSetup><tt:Stream>RTP-Unicast</tt:Stream><tt:Transport><tt:Protocol>RTSP</tt:Protocol></tt:Transport></trt:StreamSetup><trt:ProfileToken>${profileToken.replace(/[<>&]/g, '')}</trt:ProfileToken></trt:GetStreamUri>`;
    const b = await soapCall(await this.media(), body, this.auth());
    const uri = txt((b.GetStreamUriResponse as Record<string, any> | undefined)?.MediaUri?.Uri);
    if (!uri) throw new OnvifError('The device did not return a stream URI for this profile.', 'fault');
    return this.fixHost(uri);
  }

  /**
   * Devices behind NAT or with multiple interfaces often advertise a private
   * address we cannot reach. If the advertised host is private and differs
   * from the one we contacted, use the contacted host (keeping port/path).
   */
  private fixHost(uri: string): string {
    try {
      const u = new URL(uri);
      const ours = new URL(this.xaddr);
      if (u.hostname !== ours.hostname && isPrivateHost(u.hostname)) u.hostname = ours.hostname;
      u.username = '';
      u.password = '';
      return u.toString();
    } catch {
      return uri;
    }
  }
}

export function onvifXaddrFor(host: string, port = 80): string {
  const h = host.includes(':') && !host.startsWith('[') ? `[${host}]` : host;
  return `http://${h}${port === 80 ? '' : `:${port}`}/onvif/device_service`;
}
