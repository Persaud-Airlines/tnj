package com.detechtive.fleettracker.camera.net

import android.content.Context
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import android.util.Base64
import org.json.JSONArray
import org.json.JSONObject
import java.security.KeyStore
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec

data class PairedNvr(
    val urls: List<String>,
    val fingerprint: String,
    val token: String,
    val deviceId: Long,
    val cameraId: Long,
    val cameraName: String,
)

data class StreamSettings(
    val lens: String = "back",
    val width: Int = 1280,
    val height: Int = 720,
    val fps: Int = 15,
    val bitrateKbps: Int = 2000,
)

/**
 * Stores the pairing (including the device token) encrypted with an AES-GCM
 * key held in the Android Keystore; the key never leaves secure hardware
 * where available. Backups are disabled in the manifest.
 */
class SecureStore(context: Context) {
    private val prefs = context.getSharedPreferences("fleettracker", Context.MODE_PRIVATE)

    private fun key(): SecretKey {
        val ks = KeyStore.getInstance("AndroidKeyStore").apply { load(null) }
        (ks.getEntry(ALIAS, null) as? KeyStore.SecretKeyEntry)?.let { return it.secretKey }
        val gen = KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, "AndroidKeyStore")
        gen.init(
            KeyGenParameterSpec.Builder(ALIAS, KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT)
                .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
                .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
                .setKeySize(256)
                .build(),
        )
        return gen.generateKey()
    }

    private fun encrypt(plain: String): String {
        val c = Cipher.getInstance("AES/GCM/NoPadding")
        c.init(Cipher.ENCRYPT_MODE, key())
        val ct = c.doFinal(plain.toByteArray())
        return Base64.encodeToString(c.iv, Base64.NO_WRAP) + ":" + Base64.encodeToString(ct, Base64.NO_WRAP)
    }

    private fun decrypt(blob: String): String {
        val (iv, ct) = blob.split(":").let { it[0] to it[1] }
        val c = Cipher.getInstance("AES/GCM/NoPadding")
        c.init(Cipher.DECRYPT_MODE, key(), GCMParameterSpec(128, Base64.decode(iv, Base64.NO_WRAP)))
        return String(c.doFinal(Base64.decode(ct, Base64.NO_WRAP)))
    }

    fun savePairing(p: PairedNvr) {
        val j = JSONObject()
            .put("urls", JSONArray(p.urls)).put("fp", p.fingerprint).put("token", p.token)
            .put("deviceId", p.deviceId).put("cameraId", p.cameraId).put("cameraName", p.cameraName)
        prefs.edit().putString(K_PAIRING, encrypt(j.toString())).apply()
    }

    fun loadPairing(): PairedNvr? {
        val blob = prefs.getString(K_PAIRING, null) ?: return null
        return try {
            val j = JSONObject(decrypt(blob))
            val urls = j.getJSONArray("urls").let { a -> (0 until a.length()).map { a.getString(it) } }
            PairedNvr(urls, j.getString("fp"), j.getString("token"), j.getLong("deviceId"), j.getLong("cameraId"), j.getString("cameraName"))
        } catch (e: Exception) {
            null // key invalidated (e.g. device restore) — pairing must be redone
        }
    }

    fun clearPairing() { prefs.edit().remove(K_PAIRING).putBoolean(K_SHOULD_STREAM, false).apply() }

    fun saveSettings(s: StreamSettings) {
        prefs.edit().putString("lens", s.lens).putInt("w", s.width).putInt("h", s.height).putInt("fps", s.fps).putInt("kbps", s.bitrateKbps).apply()
    }

    fun loadSettings(): StreamSettings = StreamSettings(
        prefs.getString("lens", "back") ?: "back", prefs.getInt("w", 1280), prefs.getInt("h", 720), prefs.getInt("fps", 15), prefs.getInt("kbps", 2000),
    )

    /** Whether the user intends the stream to be running (used after process death / reboot). */
    var shouldStream: Boolean
        get() = prefs.getBoolean(K_SHOULD_STREAM, false)
        set(v) { prefs.edit().putBoolean(K_SHOULD_STREAM, v).apply() }

    companion object {
        private const val ALIAS = "fleettracker-pairing"
        private const val K_PAIRING = "pairing"
        private const val K_SHOULD_STREAM = "shouldStream"
    }
}
