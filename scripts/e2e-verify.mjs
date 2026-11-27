// Verifies the NVR received and recorded the phone stream (finalized segment exists).
import fs from 'node:fs';
const [base, work] = process.argv.slice(2);
const { cookie, cameraId } = JSON.parse(fs.readFileSync(`${work}/session.json`, 'utf8'));
for (let i = 0; i < 60; i++) {
  const r = await (await fetch(`${base}/api/recordings?cameraId=${cameraId}&from=${Date.now() - 3600_000}&to=${Date.now() + 60_000}`, { headers: { cookie } })).json();
  if (r.segments?.length) {
    const s = r.segments[0];
    console.log(`OK: NVR recorded the phone stream: ${r.segments.length} segment(s), first ${s.codec} ${s.width}x${s.height}, ${((s.endMs - s.startMs) / 1000).toFixed(1)} s`);
    process.exit(0);
  }
  await new Promise((res) => setTimeout(res, 500));
}
console.error('FAIL: no recording from the phone stream');
process.exit(1);
