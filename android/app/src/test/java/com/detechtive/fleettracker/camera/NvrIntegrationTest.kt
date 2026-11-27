package com.detechtive.fleettracker.camera

import com.detechtive.fleettracker.camera.net.NvrApi
import com.detechtive.fleettracker.camera.net.PairingException
import com.detechtive.fleettracker.camera.net.PairingParser
import com.detechtive.fleettracker.camera.stream.StreamClient
import com.detechtive.fleettracker.camera.stream.StreamClientListener
import org.json.JSONObject
import org.junit.Assert.assertTrue
import org.junit.Assume.assumeTrue
import org.junit.Test
import java.io.File
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicInteger

/**
 * Runs the app's real pairing, certificate pinning and streaming code on the
 * JVM against a running NVR service (HTTPS, self-signed certificate).
 * Skipped unless FT_E2E_PAIRING (the QR JSON) and FT_E2E_H264 (Annex-B file) are set.
 * See scripts/android-e2e.sh.
 */
class NvrIntegrationTest {
    @Test fun pairsPinsAndStreams() {
        val qr = System.getenv("FT_E2E_PAIRING")
        val h264 = System.getenv("FT_E2E_H264")
        assumeTrue("FT_E2E_PAIRING not set", !qr.isNullOrEmpty() && !h264.isNullOrEmpty())
        val payload = PairingParser.parseQr(qr!!)

        // 1. A wrong fingerprint must be rejected before any request is sent.
        val wrong = payload.copy(fingerprint = "00".repeat(32))
        var rejected = false
        try { NvrApi.pair(wrong, "Impostor", "junit") } catch (e: PairingException) { rejected = e.message!!.contains("certificate") }
        assertTrue("connection with wrong certificate fingerprint must fail", rejected)

        // 2. Pair with the real code.
        val (paired, settings) = NvrApi.pair(payload, "JVM integration test", "junit")
        assertTrue(paired.token.length >= 40)

        // 3. Stream real H.264 access units the way the encoder callback delivers them.
        val ready = CountDownLatch(1)
        val keyRequests = AtomicInteger()
        val serverStates = AtomicInteger()
        val unpaired = AtomicBoolean(false)
        val client = StreamClient(paired, object : StreamClientListener {
            override fun onReady(cameraName: String) { ready.countDown() }
            override fun onDisconnected(reason: String, retryInMs: Long?) { println("disconnected: $reason") }
            override fun onKeyframeRequested() { keyRequests.incrementAndGet() }
            override fun onServerState(recording: Boolean, note: String?) { serverStates.incrementAndGet() }
            override fun onRtt(ms: Long) = Unit
            override fun onUnpaired(reason: String) { unpaired.set(true) }
        })
        val (config, frames) = splitAnnexB(File(h264!!).readBytes())
        client.setConfig(config)
        client.start(JSONObject().put("type", "hello").put("width", settings.width).put("height", settings.height).put("fps", 15).put("bitrateKbps", 1000).put("lens", "back").put("app", "junit"))
        assertTrue("NVR did not become ready", ready.await(20, TimeUnit.SECONDS))
        var sent = 0
        val t0 = System.nanoTime()
        frames.take(150).forEachIndexed { i, (data, key) ->
            if (client.sendFrame(data, key, i * 66_666L)) sent++
            val due = t0 + i * 66_666_000L
            val wait = (due - System.nanoTime()) / 1_000_000
            if (wait > 0) Thread.sleep(wait)
        }
        Thread.sleep(6000) // let the NVR emit state messages
        client.stop()
        println("sent=$sent keyRequests=${keyRequests.get()} serverStates=${serverStates.get()}")
        assertTrue("frames sent: $sent", sent >= 140)
        assertTrue("server asked for a keyframe on connect", keyRequests.get() >= 1)
        assertTrue("received NVR state updates", serverStates.get() >= 1)
        assertTrue(!unpaired.get())
    }

    /** Split Annex-B into (SPS+PPS, list of (access unit, isKey)). */
    private fun splitAnnexB(b: ByteArray): Pair<ByteArray, List<Pair<ByteArray, Boolean>>> {
        val starts = mutableListOf<Int>()
        var i = 0
        while (i + 3 < b.size) {
            if (b[i] == 0.toByte() && b[i + 1] == 0.toByte() && b[i + 2] == 1.toByte()) {
                starts.add(if (i > 0 && b[i - 1] == 0.toByte()) i - 1 else i); i += 3
            } else i++
        }
        val nals = starts.mapIndexed { k, s -> b.copyOfRange(s, if (k + 1 < starts.size) starts[k + 1] else b.size) }
        fun type(n: ByteArray) = n[if (n[2] == 1.toByte()) 3 else 4].toInt() and 0x1f
        var config = ByteArray(0)
        val frames = mutableListOf<Pair<ByteArray, Boolean>>()
        var pending = ByteArray(0)
        for (n in nals) {
            when (type(n)) {
                7, 8 -> if (frames.isEmpty()) config += n
                1, 5 -> { frames.add((pending + n) to (type(n) == 5)); pending = ByteArray(0) }
                else -> pending += n
            }
        }
        return config to frames
    }
}
