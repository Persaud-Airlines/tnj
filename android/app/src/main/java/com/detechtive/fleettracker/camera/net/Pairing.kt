package com.detechtive.fleettracker.camera.net

import org.json.JSONObject

/** Contents of the QR code shown by Fleet Tracker's "Pair a phone" dialog. */
data class PairingPayload(val urls: List<String>, val code: String, val fingerprint: String, val cameraName: String)

object PairingParser {
    private val FP = Regex("^[0-9a-f]{64}$")

    fun parseQr(text: String): PairingPayload {
        val j = try { JSONObject(text) } catch (e: Exception) { throw IllegalArgumentException("This QR code is not a Fleet Tracker pairing code.") }
        require(j.optString("app") == "detechtive-fleet-tracker" && j.optInt("v") == 1) { "This QR code is not a Fleet Tracker pairing code." }
        val urlsJson = j.optJSONArray("urls")
        val urls = (0 until (urlsJson?.length() ?: 0)).map { urlsJson!!.getString(it) }.filter { it.startsWith("https://") }
        require(urls.isNotEmpty()) { "The pairing code has no HTTPS address. Enable LAN access in Fleet Tracker settings." }
        return PairingPayload(urls, normalizeCode(j.getString("code")), normalizeFingerprint(j.getString("fp")), j.optString("camera"))
    }

    fun normalizeCode(code: String): String {
        val s = code.uppercase().filter { it.isLetterOrDigit() }
        require(s.length == 8) { "The pairing code has 8 characters (e.g. ABCD-EFGH)." }
        return s.substring(0, 4) + "-" + s.substring(4)
    }

    fun normalizeFingerprint(fp: String): String {
        val s = fp.lowercase().filter { it in '0'..'9' || it in 'a'..'f' }
        require(FP.matches(s)) { "The certificate fingerprint must be 64 hexadecimal characters." }
        return s
    }

    fun normalizeUrl(input: String): String {
        var s = input.trim().trimEnd('/')
        if (!s.contains("://")) s = "https://$s"
        require(s.startsWith("https://")) { "Use the https:// address of the NVR." }
        return s
    }
}
