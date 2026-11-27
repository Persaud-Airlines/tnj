package com.detechtive.fleettracker.camera.net

import android.annotation.SuppressLint
import okhttp3.OkHttpClient
import java.security.MessageDigest
import java.security.SecureRandom
import java.security.cert.CertificateException
import java.security.cert.X509Certificate
import java.util.concurrent.TimeUnit
import javax.net.ssl.SSLContext
import javax.net.ssl.X509TrustManager

/**
 * Trusts exactly one server certificate: the one whose SHA-256 (of the DER
 * encoding) matches the fingerprint received during pairing (QR code or
 * typed by the user). This lets phones talk to an NVR with a self-signed
 * certificate on a LAN IP without trusting any other certificate — and it
 * also rejects a different, CA-valid certificate (pinning).
 */
@SuppressLint("CustomX509TrustManager") // Intentional: strict certificate pinning, stricter than the system trust store.
class PinnedTrustManager(private val fingerprintHex: String) : X509TrustManager {
    override fun checkClientTrusted(chain: Array<out X509Certificate>?, authType: String?) = throw CertificateException("Client certificates not supported")

    override fun checkServerTrusted(chain: Array<out X509Certificate>?, authType: String?) {
        val leaf = chain?.firstOrNull() ?: throw CertificateException("No server certificate")
        val actual = sha256Hex(leaf.encoded)
        if (!MessageDigest.isEqual(actual.toByteArray(), fingerprintHex.toByteArray())) {
            throw CertificateException("Server certificate does not match the paired Fleet Tracker NVR (fingerprint mismatch).")
        }
        leaf.checkValidity()
    }

    override fun getAcceptedIssuers(): Array<X509Certificate> = emptyArray()

    companion object {
        fun sha256Hex(bytes: ByteArray): String = MessageDigest.getInstance("SHA-256").digest(bytes).joinToString("") { "%02x".format(it) }
    }
}

object PinnedClient {
    fun build(fingerprintHex: String): OkHttpClient {
        val tm = PinnedTrustManager(fingerprintHex)
        val ctx = SSLContext.getInstance("TLS").apply { init(null, arrayOf(tm), SecureRandom()) }
        return OkHttpClient.Builder()
            .sslSocketFactory(ctx.socketFactory, tm)
            // Hostname checks are replaced by the certificate pin (NVRs are usually reached by LAN IP).
            .hostnameVerifier { _, _ -> true }
            .connectTimeout(10, TimeUnit.SECONDS)
            .readTimeout(30, TimeUnit.SECONDS)
            .writeTimeout(15, TimeUnit.SECONDS)
            .pingInterval(15, TimeUnit.SECONDS)
            .retryOnConnectionFailure(false)
            .build()
    }
}
