package com.detechtive.fleettracker.camera.util

import java.nio.ByteBuffer
import java.nio.ByteOrder

/**
 * Wire format shared with the NVR ingest endpoint (packages/nvr-service/src/api/routes/ingest.ts):
 *   [flags:u8][ptsMicros:i64 big-endian][H.264 Annex-B access unit]
 * flags bit0 = keyframe, bit1 = codec config (SPS/PPS).
 */
object Protocol {
    const val HEADER = 9
    const val FLAG_KEY = 1
    const val FLAG_CONFIG = 2

    fun frame(flags: Int, ptsUs: Long, data: ByteArray, offset: Int = 0, length: Int = data.size): ByteArray {
        val out = ByteArray(HEADER + length)
        val bb = ByteBuffer.wrap(out).order(ByteOrder.BIG_ENDIAN)
        bb.put(flags.toByte())
        bb.putLong(ptsUs)
        System.arraycopy(data, offset, out, HEADER, length)
        return out
    }

    fun flags(frame: ByteArray): Int = frame[0].toInt() and 0xff
    fun pts(frame: ByteArray): Long = ByteBuffer.wrap(frame, 1, 8).order(ByteOrder.BIG_ENDIAN).long
}

/** Exponential backoff with jitter for reconnects. */
class Backoff(private val initialMs: Long = 1000, private val maxMs: Long = 30_000, private val random: () -> Double = { Math.random() }) {
    private var attempt = 0
    fun next(): Long {
        val base = (initialMs * (1L shl attempt.coerceAtMost(16))).coerceAtMost(maxMs)
        attempt++
        // +/- 20% jitter so many phones don't reconnect in lockstep
        return (base * (0.8 + 0.4 * random())).toLong().coerceIn(initialMs / 2, maxMs)
    }
    fun reset() { attempt = 0 }
    val attempts: Int get() = attempt
}

/** Link quality from RTT and send-queue backlog. */
enum class LinkQuality { GOOD, FAIR, POOR, UNKNOWN }

fun linkQuality(rttMs: Long?, queuedBytes: Long, bitrateKbps: Int): LinkQuality {
    if (rttMs == null) return LinkQuality.UNKNOWN
    val queueSeconds = queuedBytes * 8.0 / (bitrateKbps.coerceAtLeast(100) * 1000.0)
    return when {
        rttMs > 800 || queueSeconds > 2.0 -> LinkQuality.POOR
        rttMs > 250 || queueSeconds > 0.5 -> LinkQuality.FAIR
        else -> LinkQuality.GOOD
    }
}
