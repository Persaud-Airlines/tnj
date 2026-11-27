// Completes first-run setup on a fresh harness, creates an Android camera and prints its pairing QR payload.
const [base, token, work] = process.argv.slice(2);
const j = async (r) => { const t = await r.text(); if (!r.ok) throw new Error(`${r.status} ${t}`); return t ? JSON.parse(t) : {}; };
const login = { username: 'e2eadmin', password: 'violet-harbor-5521' };
await j(await fetch(`${base}/api/setup`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ token, ...login, timezone: 'UTC', storageRoot: `${work}/footage`, lanEnabled: true }) }));
const r = await fetch(`${base}/api/auth/login`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(login) });
const cookie = r.headers.get('set-cookie').split(';')[0];
const { csrf } = await j(r);
const h = { cookie, 'x-ft-csrf': csrf, 'content-type': 'application/json' };
const cam = await j(await fetch(`${base}/api/cameras`, { method: 'POST', headers: h, body: JSON.stringify({ name: 'Phone E2E', kind: 'android', source: { width: 640, height: 360, fps: 15 }, segmentSeconds: 60 }) }));
const pair = await j(await fetch(`${base}/api/cameras/${cam.id}/pairing`, { method: 'POST', headers: h, body: '{}' }));
const qr = JSON.parse(pair.qrPayload);
qr.urls = [base.replace('http://', 'https://').replace(/:\d+$/, `:${process.env.FT_HTTPS_PORT}`)];
await (await import('node:fs')).promises.writeFile(`${work}/session.json`, JSON.stringify({ cookie, csrf, cameraId: cam.id }));
process.stdout.write(JSON.stringify(qr));
