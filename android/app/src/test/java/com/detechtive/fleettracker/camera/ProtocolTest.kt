package com.detechtive.fleettracker.camera

import com.detechtive.fleettracker.camera.net.PairingParser
import com.detechtive.fleettracker.camera.net.PinnedTrustManager
import com.detechtive.fleettracker.camera.util.Backoff
import com.detechtive.fleettracker.camera.util.LinkQuality
import com.detechtive.fleettracker.camera.util.Protocol
import com.detechtive.fleettracker.camera.util.linkQuality
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Test

class ProtocolTest {
    @Test fun framesMatchServerFormat() {
        val payload = byteArrayOf(0, 0, 0, 1, 0x65, 1, 2, 3)
        val f = Protocol.frame(Protocol.FLAG_KEY, 1_234_567L, payload)
        assertEquals(Protocol.HEADER + payload.size, f.size)
        assertEquals(1, Protocol.flags(f))
        assertEquals(1_234_567L, Protocol.pts(f))
        assertArrayEquals(payload, f.copyOfRange(Protocol.HEADER, f.size))
        // big-endian pts as read by Node's readBigInt64BE
        assertEquals(0x12.toByte(), Protocol.frame(0, 0x12L shl 56, ByteArray(0))[1])
    }

    @Test fun backoffGrowsAndCaps() {
        val b = Backoff(1000, 30_000) { 0.5 }
        assertEquals(1000, b.next())
        assertEquals(2000, b.next())
        assertEquals(4000, b.next())
        repeat(10) { b.next() }
        assertEquals(30_000, b.next())
        b.reset()
        assertEquals(1000, b.next())
    }

    @Test fun linkQualityClassification() {
        assertEquals(LinkQuality.UNKNOWN, linkQuality(null, 0, 2000))
        assertEquals(LinkQuality.GOOD, linkQuality(40, 10_000, 2000))
        assertEquals(LinkQuality.FAIR, linkQuality(400, 0, 2000))
        assertEquals(LinkQuality.POOR, linkQuality(50, 1_000_000, 2000)) // 4 s of video queued
    }
}

class PairingParserTest {
    private val fp = "ab".repeat(32)

    @Test fun parsesQrPayloadFromNvr() {
        val qr = """{"v":1,"app":"detechtive-fleet-tracker","urls":["https://192.168.1.10:7443","http://bad"],"code":"ABCD-EF23","fp":"$fp","camera":"Porch"}"""
        val p = PairingParser.parseQr(qr)
        assertEquals(listOf("https://192.168.1.10:7443"), p.urls)
        assertEquals("ABCD-EF23", p.code)
        assertEquals(fp, p.fingerprint)
        assertEquals("Porch", p.cameraName)
    }

    @Test fun rejectsForeignQrCodes() {
        assertThrows(IllegalArgumentException::class.java) { PairingParser.parseQr("https://example.com") }
        assertThrows(IllegalArgumentException::class.java) { PairingParser.parseQr("""{"v":1,"app":"other","urls":["https://x"],"code":"ABCDEFGH","fp":"$fp"}""") }
    }

    @Test fun normalizesManualEntry() {
        assertEquals("ABCD-EFGH", PairingParser.normalizeCode("abcd efgh"))
        assertEquals(fp, PairingParser.normalizeFingerprint(fp.chunked(4).joinToString(" ").uppercase()))
        assertEquals("https://10.0.0.2:7443", PairingParser.normalizeUrl("10.0.0.2:7443/"))
        assertThrows(IllegalArgumentException::class.java) { PairingParser.normalizeUrl("http://10.0.0.2") }
        assertThrows(IllegalArgumentException::class.java) { PairingParser.normalizeFingerprint("1234") }
    }

    @Test fun sha256HexMatchesKnownVector() {
        assertTrue(PinnedTrustManager.sha256Hex("abc".toByteArray()) == "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad")
    }
}
