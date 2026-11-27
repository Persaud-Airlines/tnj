package com.detechtive.fleettracker.camera.stream

import android.util.Log
import com.detechtive.fleettracker.camera.net.PairedNvr
import com.detechtive.fleettracker.camera.net.PinnedClient
import com.detechtive.fleettracker.camera.util.Backoff
import com.detechtive.fleettracker.camera.util.Protocol
import okhttp3.Request
import okhttp3.Response
import okhttp3.WebSocket
import okhttp3.WebSocketListener
import okio.ByteString
import okio.ByteString.Companion.toByteString
import org.json.JSONObject
import java.util.concurrent.Executors
import java.util.concurrent.ScheduledFuture
import java.util.concurrent.TimeUnit

interface StreamClientListener {
    fun onReady(cameraName: String)
    fun onDisconnected(reason: String, retryInMs: Long?)
    fun onKeyframeRequested()
    fun onServerState(recording: Boolean, note: String?)
    fun onRtt(ms: Long)
    fun onUnpaired(reason: String)
}

/**
 * Outbound WebSocket (wss://) to the NVR ingest endpoint with reconnect and
 * backpressure. If the socket's send queue grows (slow uplink), non-key
 * frames are dropped until the next keyframe rather than building latency.
 */
class StreamClient(private val pairing: PairedNvr, private val listener: StreamClientListener) {
    private val http = PinnedClient.build(pairing.fingerprint)
    private val scheduler = Executors.newSingleThreadScheduledExecutor()
    private val backoff = Backoff()
    @Volatile private var ws: WebSocket? = null
    @Volatile private var ready = false
    @Volatile private var stopped = false
    @Volatile private var dropping = false
    private var urlIndex = 0
    private var pingTask: ScheduledFuture<*>? = null
    private var hello: JSONObject = JSONObject()
    private var config: ByteArray? = null
    var currentUrl: String = pairing.urls.first()
        private set

    val queuedBytes: Long get() = ws?.queueSize() ?: 0

    fun start(helloMsg: JSONObject) {
        hello = helloMsg
        stopped = false
        connect()
    }

    fun updateHello(helloMsg: JSONObject) { hello = helloMsg }

    fun setConfig(cfg: ByteArray) {
        config = cfg
        if (ready) ws?.send(Protocol.frame(Protocol.FLAG_CONFIG, 0, cfg).toByteString())
    }

    /** Called on network change: reconnect now instead of waiting for the backoff timer. */
    fun reconnectNow() {
        if (stopped) return
        backoff.reset()
        ws?.cancel()
    }

    private fun connect() {
        if (stopped) return
        currentUrl = pairing.urls[urlIndex % pairing.urls.size]
        val wsUrl = currentUrl.replaceFirst("https://", "wss://") + "/api/ingest"
        val req = Request.Builder().url(wsUrl).header("Authorization", "Bearer ${pairing.token}").build()
        ready = false
        ws = http.newWebSocket(req, object : WebSocketListener() {
            override fun onOpen(webSocket: WebSocket, response: Response) {
                webSocket.send(hello.toString())
            }

            override fun onMessage(webSocket: WebSocket, text: String) {
                val m = try { JSONObject(text) } catch (e: Exception) { return }
                when (m.optString("type")) {
                    "ready" -> {
                        ready = true
                        dropping = false
                        backoff.reset()
                        config?.let { webSocket.send(Protocol.frame(Protocol.FLAG_CONFIG, 0, it).toByteString()) }
                        listener.onReady(m.optString("cameraName"))
                        startPings(webSocket)
                    }
                    "requestKeyframe" -> listener.onKeyframeRequested()
                    "pong" -> listener.onRtt(System.currentTimeMillis() - m.optLong("t"))
                    "state" -> listener.onServerState(m.optBoolean("recording"), m.optString("recordingBlockedReason").takeIf { it.isNotEmpty() && it != "null" })
                    "error" -> Log.w(TAG, "server: ${m.optString("message")}")
                }
            }

            override fun onMessage(webSocket: WebSocket, bytes: ByteString) = Unit

            override fun onClosing(webSocket: WebSocket, code: Int, reason: String) {
                webSocket.close(1000, null)
            }

            override fun onClosed(webSocket: WebSocket, code: Int, reason: String) = handleClose(webSocket, code, reason.ifEmpty { "closed ($code)" })

            override fun onFailure(webSocket: WebSocket, t: Throwable, response: Response?) {
                val code = response?.code
                if (code == 401) { stopped = true; listener.onUnpaired("This phone was removed from Fleet Tracker. Pair it again."); return }
                if (code == 409) { handleClose(webSocket, 4409, "The camera is disabled in Fleet Tracker."); return }
                // Rotate through the NVR's addresses (e.g. Wi-Fi vs. Ethernet IP) on connection failures.
                if (response == null) urlIndex++
                handleClose(webSocket, code ?: -1, t.message ?: "connection failed")
            }
        })
    }

    private fun handleClose(socket: WebSocket, code: Int, reason: String) {
        if (socket !== ws) return
        ready = false
        pingTask?.cancel(false)
        if (stopped) return
        if (code == 4401) { stopped = true; listener.onUnpaired("Access for this phone was revoked in Fleet Tracker."); return }
        val delay = backoff.next()
        listener.onDisconnected(reason, delay)
        scheduler.schedule({ connect() }, delay, TimeUnit.MILLISECONDS)
    }

    private fun startPings(socket: WebSocket) {
        pingTask?.cancel(false)
        pingTask = scheduler.scheduleWithFixedDelay({
            if (socket === ws && ready) socket.send(JSONObject().put("type", "ping").put("t", System.currentTimeMillis()).toString())
        }, 1, 5, TimeUnit.SECONDS)
    }

    /** Returns true if the frame was queued. */
    fun sendFrame(data: ByteArray, key: Boolean, ptsUs: Long): Boolean {
        val socket = ws ?: return false
        if (!ready) return false
        if (dropping && !key) return false
        if (socket.queueSize() > MAX_QUEUE_BYTES) {
            if (!dropping) { dropping = true; listener.onKeyframeRequested() }
            return false
        }
        dropping = false
        return socket.send(Protocol.frame(if (key) Protocol.FLAG_KEY else 0, ptsUs, data).toByteString())
    }

    fun stop() {
        stopped = true
        pingTask?.cancel(false)
        ws?.close(1000, "stopped by user")
        scheduler.shutdownNow()
        http.dispatcher.executorService.shutdown()
    }

    companion object {
        private const val TAG = "StreamClient"
        const val MAX_QUEUE_BYTES = 2L * 1024 * 1024
    }
}
