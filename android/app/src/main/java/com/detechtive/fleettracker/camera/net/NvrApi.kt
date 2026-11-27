package com.detechtive.fleettracker.camera.net

import okhttp3.MediaType.Companion.toMediaType
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import org.json.JSONObject
import java.io.IOException

class PairingException(message: String) : Exception(message)

/** Pairs with the NVR using the one-time code; tries each advertised address. */
object NvrApi {
    private val JSON = "application/json".toMediaType()

    fun pair(payload: PairingPayload, deviceName: String, model: String): Pair<PairedNvr, StreamSettings> {
        val client = PinnedClient.build(payload.fingerprint)
        var lastError: Exception? = null
        for (url in payload.urls) {
            val body = JSONObject().put("code", payload.code).put("deviceName", deviceName.take(64)).put("model", model.take(128)).toString()
            val req = Request.Builder().url("$url/api/pair").post(body.toRequestBody(JSON)).build()
            try {
                client.newCall(req).execute().use { res ->
                    val text = res.body?.string().orEmpty()
                    val j = try { JSONObject(text) } catch (e: Exception) { JSONObject() }
                    if (!res.isSuccessful) throw PairingException(j.optString("message", "Pairing failed (HTTP ${res.code})."))
                    val s = j.getJSONObject("stream")
                    val ordered = listOf(url) + payload.urls.filter { it != url }
                    return PairedNvr(ordered, payload.fingerprint, j.getString("token"), j.getLong("deviceId"), j.getLong("cameraId"), j.getString("cameraName")) to
                        StreamSettings(s.optString("lens", "back"), s.optInt("width", 1280), s.optInt("height", 720), s.optInt("fps", 15), s.optInt("bitrateKbps", 2000))
                }
            } catch (e: PairingException) {
                throw e
            } catch (e: javax.net.ssl.SSLException) {
                lastError = PairingException("Secure connection to $url failed: the NVR certificate does not match this pairing code.")
            } catch (e: IOException) {
                lastError = e
            }
        }
        throw PairingException("Could not reach the NVR at ${payload.urls.joinToString()}: ${lastError?.message ?: "unknown error"}. Make sure the phone is on the same network (or VPN) and LAN access is enabled.")
    }
}
