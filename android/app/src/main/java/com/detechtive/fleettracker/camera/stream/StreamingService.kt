package com.detechtive.fleettracker.camera.stream

import android.Manifest
import android.annotation.SuppressLint
import android.app.ForegroundServiceStartNotAllowedException
import android.app.NotificationManager
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.content.pm.ServiceInfo
import android.graphics.SurfaceTexture
import android.net.ConnectivityManager
import android.net.Network
import android.net.wifi.WifiManager
import android.os.BatteryManager
import android.os.Build
import android.os.Handler
import android.os.HandlerThread
import android.os.IBinder
import android.os.PowerManager
import android.os.SystemClock
import android.util.Log
import android.util.Size
import com.detechtive.fleettracker.camera.net.PairedNvr
import com.detechtive.fleettracker.camera.net.SecureStore
import com.detechtive.fleettracker.camera.net.StreamSettings
import com.detechtive.fleettracker.camera.util.linkQuality
import org.json.JSONObject
import java.lang.ref.WeakReference

/**
 * Foreground service that owns the camera, encoder and network stream so
 * streaming continues with the screen off or the app in the background.
 *
 * Android limits honored here:
 *  - The camera foreground service must be started while the app is visible
 *    (Android 11+ "while-in-use" rule; Android 14 FGS type "camera"). If the
 *    system later recreates the service from the background and refuses
 *    camera access, we post a "tap to resume" notification instead.
 *  - Force-stop, reboot, permission revocation or vendor battery killers end
 *    streaming; nothing here tries to circumvent them.
 */
class StreamingService : Service() {
    private lateinit var store: SecureStore
    private lateinit var thread: HandlerThread
    private lateinit var handler: Handler
    private var camera: CameraController? = null
    private var encoder: H264Encoder? = null
    private var client: StreamClient? = null
    private var wakeLock: PowerManager.WakeLock? = null
    private var wifiLock: WifiManager.WifiLock? = null
    private var netCallback: ConnectivityManager.NetworkCallback? = null
    private var pairing: PairedNvr? = null
    private var settings = StreamSettings()
    private var targetKbps = 2000
    private var lastQueueOk = 0L
    private var running = false
    private var previewSize = Size(1280, 720)

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onCreate() {
        super.onCreate()
        store = SecureStore(this)
        thread = HandlerThread("fleettracker-stream").apply { start() }
        handler = Handler(thread.looper)
        Notifications.ensureChannels(this)
        current = WeakReference(this)
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        when (intent?.action) {
            ACTION_STOP -> {
                store.shouldStream = false
                stopStreaming("Stopped")
                stopSelf()
                return START_NOT_STICKY
            }
            ACTION_TORCH -> {
                val on = !StreamState.status.value.torch
                camera?.setTorch(on)
                StreamState.update { it.copy(torch = on) }
                return START_STICKY
            }
            ACTION_RESTART -> {
                if (running) handler.post { restartPipeline() }
                return START_STICKY
            }
        }
        // ACTION_START, or a null intent when the system re-creates a sticky service.
        val fromSystemRestart = intent == null
        if (fromSystemRestart && !store.shouldStream) { stopSelf(); return START_NOT_STICKY }
        if (!goForeground(fromSystemRestart)) return START_NOT_STICKY
        if (!running) startStreaming()
        return START_STICKY
    }

    private fun goForeground(fromSystemRestart: Boolean): Boolean {
        val n = Notifications.streaming(this, "Camera active", "Starting stream to DE-TECH-TIVE Fleet Tracker…")
        return try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) startForeground(Notifications.ID_STREAM, n, ServiceInfo.FOREGROUND_SERVICE_TYPE_CAMERA)
            else startForeground(Notifications.ID_STREAM, n)
            true
        } catch (e: Exception) {
            val notAllowed = e is SecurityException || (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S && e is ForegroundServiceStartNotAllowedException)
            Log.w(TAG, "startForeground refused (restart=$fromSystemRestart)", e)
            if (notAllowed) Notifications.resume(this, "Android stopped the camera stream and does not allow restarting the camera in the background. Tap to open the app and resume.")
            StreamState.update { it.copy(phase = Phase.ERROR, message = "Android did not allow the camera to start in the background. Open the app to resume.") }
            stopSelf()
            false
        }
    }

    private fun hasCameraPermission() = checkSelfPermission(Manifest.permission.CAMERA) == PackageManager.PERMISSION_GRANTED

    private fun startStreaming() {
        val p = store.loadPairing()
        if (p == null) { fail("This phone is not paired with an NVR."); return }
        if (!hasCameraPermission()) { fail("Camera permission is required."); return }
        pairing = p
        settings = store.loadSettings()
        targetKbps = settings.bitrateKbps
        running = true
        acquireLocks()
        StreamState.update { it.copy(phase = Phase.STARTING, message = null, cameraName = p.cameraName, nvrUrl = p.urls.first(), lens = settings.lens) }
        handler.post { openPipeline() }
        client = StreamClient(p, clientListener).also { it.start(hello()) }
        registerNetworkCallback()
        handler.postDelayed(statsTick, 5000)
    }

    private fun hello(): JSONObject {
        val enc = encoder
        val battery = (getSystemService(Context.BATTERY_SERVICE) as BatteryManager).getIntProperty(BatteryManager.BATTERY_PROPERTY_CAPACITY)
        return JSONObject().put("type", "hello").put("width", enc?.width ?: settings.width).put("height", enc?.height ?: settings.height)
            .put("fps", settings.fps).put("bitrateKbps", targetKbps).put("lens", settings.lens).put("app", "android-0.1.0")
            .apply { if (battery in 0..100) put("battery", battery) }
    }

    private fun openPipeline() {
        val cam = CameraController(this, handler) { msg -> fail(msg) }
        val lenses = try { cam.lenses() } catch (e: Exception) { emptyList() }
        val lens = lenses.firstOrNull { it.facing == settings.lens } ?: lenses.firstOrNull()
        if (lens == null) { fail("No usable camera found on this device."); return }
        val size = cam.chooseSize(lens, settings.width, settings.height)
        previewSize = size
        val enc = H264Encoder(size.width, size.height, settings.fps, targetKbps, handler,
            onConfig = { cfg -> client?.setConfig(cfg) },
            onFrame = { data, key, pts -> onEncodedFrame(data, key, pts) },
            onError = { e -> fail("Video encoder error: ${e.message}") })
        try { enc.start() } catch (e: Exception) { fail("This phone's video encoder rejected ${size.width}×${size.height}: ${e.message}"); return }
        encoder = enc
        camera = cam
        client?.updateHello(hello())
        cam.open(lens, enc.inputSurface, settings.fps) {
            StreamState.update { it.copy(width = size.width, height = size.height, fps = settings.fps, bitrateKbps = targetKbps, lens = lens.facing, torchAvailable = lens.hasFlash) }
            pendingPreview?.let { cam.attachPreview(it, size) }
        }
    }

    /** Lens/resolution change: rebuild camera+encoder and reconnect so the NVR starts a clean recording segment. */
    private fun restartPipeline() {
        closePipeline()
        settings = store.loadSettings()
        targetKbps = settings.bitrateKbps
        openPipeline()
        client?.reconnectNow()
    }

    private fun closePipeline() {
        camera?.close(); camera = null
        encoder?.stop(); encoder = null
    }

    private fun onEncodedFrame(data: ByteArray, key: Boolean, ptsUs: Long) {
        val c = client ?: return
        if (c.sendFrame(data, key, ptsUs)) {
            StreamState.update { it.copy(framesSent = it.framesSent + 1, bytesSent = it.bytesSent + data.size) }
        }
    }

    private val clientListener = object : StreamClientListener {
        override fun onReady(cameraName: String) {
            encoder?.requestKeyframe()
            StreamState.update { it.copy(phase = Phase.STREAMING, message = null, cameraName = cameraName.ifEmpty { it.cameraName }, nvrUrl = client?.currentUrl ?: it.nvrUrl, streamingSince = it.streamingSince ?: System.currentTimeMillis(), reconnectInMs = null) }
            updateNotification()
        }
        override fun onDisconnected(reason: String, retryInMs: Long?) {
            StreamState.update { it.copy(phase = Phase.RECONNECTING, message = "Connection lost: $reason", reconnectInMs = retryInMs, streamingSince = null, rttMs = null) }
            updateNotification()
        }
        override fun onKeyframeRequested() { encoder?.requestKeyframe() }
        override fun onServerState(recording: Boolean, note: String?) { StreamState.update { it.copy(nvrRecording = recording, nvrNote = note) } }
        override fun onRtt(ms: Long) { StreamState.update { it.copy(rttMs = ms) } }
        override fun onUnpaired(reason: String) {
            store.clearPairing()
            fail(reason)
        }
    }

    /** Adaptive bitrate + status refresh every 5 s. */
    private val statsTick = object : Runnable {
        override fun run() {
            val c = client
            val enc = encoder
            if (c != null && enc != null) {
                val queued = c.queuedBytes
                val now = SystemClock.elapsedRealtime()
                var kbps = enc.currentBitrateKbps
                if (queued > 512 * 1024) {
                    kbps = (kbps * 0.75).toInt().coerceAtLeast(300)
                    enc.setBitrate(kbps)
                    lastQueueOk = now
                } else if (queued < 64 * 1024 && kbps < targetKbps && now - lastQueueOk > 30_000) {
                    kbps = (kbps * 1.1).toInt().coerceAtMost(targetKbps)
                    enc.setBitrate(kbps)
                    lastQueueOk = now
                }
                StreamState.update { it.copy(bitrateKbps = kbps, quality = linkQuality(it.rttMs, queued, kbps)) }
            }
            if (running) handler.postDelayed(this, 5000)
        }
    }

    private fun updateNotification() {
        val s = StreamState.status.value
        val text = when (s.phase) {
            Phase.STREAMING -> "Streaming ${s.width}×${s.height} to ${s.cameraName}" + if (s.nvrRecording) " · NVR recording" else ""
            Phase.RECONNECTING -> "Reconnecting to the NVR… camera stays on"
            else -> s.message ?: "Starting…"
        }
        getSystemService(NotificationManager::class.java).notify(Notifications.ID_STREAM, Notifications.streaming(this, "Camera active — DE-TECH-TIVE Fleet Tracker", text))
    }

    @SuppressLint("WakelockTimeout") // held for exactly as long as the user keeps streaming on
    private fun acquireLocks() {
        val pm = getSystemService(Context.POWER_SERVICE) as PowerManager
        wakeLock = pm.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "FleetTracker:stream").apply { setReferenceCounted(false); acquire() }
        val wm = applicationContext.getSystemService(Context.WIFI_SERVICE) as WifiManager
        @Suppress("DEPRECATION") // HIGH_PERF still helps on Android < 14; ignored on newer versions
        wifiLock = wm.createWifiLock(WifiManager.WIFI_MODE_FULL_HIGH_PERF, "FleetTracker:stream").apply { setReferenceCounted(false); acquire() }
    }

    private fun registerNetworkCallback() {
        val cm = getSystemService(ConnectivityManager::class.java)
        val cb = object : ConnectivityManager.NetworkCallback() {
            override fun onAvailable(network: Network) { client?.reconnectNow() }
            override fun onLost(network: Network) {
                StreamState.update { it.copy(phase = Phase.RECONNECTING, message = "Network lost — waiting for Wi-Fi/mobile data") }
            }
        }
        cm.registerDefaultNetworkCallback(cb)
        netCallback = cb
    }

    private fun fail(msg: String) {
        Log.w(TAG, msg)
        StreamState.update { it.copy(phase = Phase.ERROR, message = msg) }
        Notifications.resume(this, msg)
        store.shouldStream = false
        stopStreaming(msg)
        stopSelf()
    }

    private fun stopStreaming(reason: String) {
        if (!running && client == null) return
        running = false
        handler.removeCallbacks(statsTick)
        client?.stop(); client = null
        handler.post { closePipeline() }
        netCallback?.let { runCatching { getSystemService(ConnectivityManager::class.java).unregisterNetworkCallback(it) } }
        netCallback = null
        wakeLock?.let { if (it.isHeld) it.release() }
        wifiLock?.let { if (it.isHeld) it.release() }
        val keepError = StreamState.status.value.phase == Phase.ERROR
        StreamState.update { StreamStatus(phase = if (keepError) Phase.ERROR else Phase.IDLE, message = if (keepError) it.message else reason, cameraName = it.cameraName) }
        stopForeground(STOP_FOREGROUND_REMOVE)
    }

    override fun onDestroy() {
        stopStreaming("Stopped")
        thread.quitSafely()
        if (current?.get() === this) current = null
        super.onDestroy()
    }

    companion object {
        private const val TAG = "StreamingService"
        const val ACTION_START = "com.detechtive.fleettracker.camera.START"
        const val ACTION_STOP = "com.detechtive.fleettracker.camera.STOP"
        const val ACTION_TORCH = "com.detechtive.fleettracker.camera.TORCH"
        const val ACTION_RESTART = "com.detechtive.fleettracker.camera.RESTART"

        private var current: WeakReference<StreamingService>? = null
        private var pendingPreview: SurfaceTexture? = null

        fun send(ctx: Context, action: String) {
            val i = Intent(ctx, StreamingService::class.java).setAction(action)
            if (action == ACTION_START) ctx.startForegroundService(i) else ctx.startService(i)
        }

        /** The activity's TextureView, or null when it is hidden. */
        fun attachPreview(texture: SurfaceTexture?) {
            pendingPreview = texture
            current?.get()?.let { svc -> svc.camera?.attachPreview(texture, svc.previewSize) }
        }
    }
}
