package com.detechtive.fleettracker.camera.stream

import android.annotation.SuppressLint
import android.content.Context
import android.graphics.SurfaceTexture
import android.hardware.camera2.CameraAccessException
import android.hardware.camera2.CameraCaptureSession
import android.hardware.camera2.CameraCharacteristics
import android.hardware.camera2.CameraDevice
import android.hardware.camera2.CameraManager
import android.hardware.camera2.CaptureRequest
import android.media.MediaCodec
import android.os.Handler
import android.util.Range
import android.util.Size
import android.view.Surface

data class LensInfo(val id: String, val facing: String, val hasFlash: Boolean, val sizes: List<Size>, val fpsRanges: List<Range<Int>>)

/**
 * Camera2 capture into the encoder surface, plus an optional on-screen
 * preview surface. Attaching/detaching the preview recreates the capture
 * session (a brief hiccup) but the stream keeps running in the background.
 */
class CameraController(private val context: Context, private val handler: Handler, private val onError: (String) -> Unit) {
    private val manager = context.getSystemService(Context.CAMERA_SERVICE) as CameraManager
    private var device: CameraDevice? = null
    private var session: CameraCaptureSession? = null
    private var encoderSurface: Surface? = null
    private var previewSurface: Surface? = null
    private var previewTexture: SurfaceTexture? = null
    private var fpsRange: Range<Int>? = null
    private var torch = false
    var lens: LensInfo? = null
        private set

    fun lenses(): List<LensInfo> = manager.cameraIdList.mapNotNull { id ->
        val ch = manager.getCameraCharacteristics(id)
        val facing = when (ch.get(CameraCharacteristics.LENS_FACING)) {
            CameraCharacteristics.LENS_FACING_BACK -> "back"
            CameraCharacteristics.LENS_FACING_FRONT -> "front"
            else -> return@mapNotNull null
        }
        val map = ch.get(CameraCharacteristics.SCALER_STREAM_CONFIGURATION_MAP) ?: return@mapNotNull null
        val sizes = map.getOutputSizes(MediaCodec::class.java)?.toList().orEmpty()
        val fps = ch.get(CameraCharacteristics.CONTROL_AE_AVAILABLE_TARGET_FPS_RANGES)?.toList().orEmpty()
        LensInfo(id, facing, ch.get(CameraCharacteristics.FLASH_INFO_AVAILABLE) == true, sizes, fps)
    }.distinctBy { it.facing }

    /** Largest supported size not exceeding the request, preferring the same aspect ratio. */
    fun chooseSize(info: LensInfo, w: Int, h: Int): Size {
        val target = w.toDouble() / h
        val fits = info.sizes.filter { it.width <= w && it.height <= h && it.width % 16 == 0 }
        val sameAspect = fits.filter { kotlin.math.abs(it.width.toDouble() / it.height - target) < 0.02 }
        return (sameAspect.ifEmpty { fits }).maxByOrNull { it.width * it.height }
            ?: info.sizes.minByOrNull { it.width * it.height } ?: Size(640, 480)
    }

    fun chooseFps(info: LensInfo, fps: Int): Range<Int>? =
        info.fpsRanges.filter { it.upper == fps }.maxByOrNull { it.lower } ?: info.fpsRanges.filter { it.upper >= fps }.minByOrNull { it.upper }

    @SuppressLint("MissingPermission") // checked by the caller before starting the service
    fun open(info: LensInfo, encoder: Surface, fps: Int, onOpened: () -> Unit) {
        lens = info
        encoderSurface = encoder
        fpsRange = chooseFps(info, fps)
        try {
            manager.openCamera(info.id, object : CameraDevice.StateCallback() {
                override fun onOpened(camera: CameraDevice) { device = camera; createSession(); onOpened() }
                override fun onDisconnected(camera: CameraDevice) { camera.close(); device = null; onError("The camera was taken by another app or the system.") }
                override fun onError(camera: CameraDevice, error: Int) { camera.close(); device = null; onError("Camera error ($error).") }
            }, handler)
        } catch (e: CameraAccessException) {
            onError("Cannot open camera: ${e.message}")
        } catch (e: SecurityException) {
            onError("Camera permission was revoked.")
        }
    }

    fun attachPreview(texture: SurfaceTexture?, size: Size) {
        handler.post {
            previewSurface?.release()
            previewTexture = texture
            previewSurface = texture?.let { it.setDefaultBufferSize(size.width, size.height); Surface(it) }
            if (device != null) createSession()
        }
    }

    fun setTorch(on: Boolean) {
        torch = on
        handler.post { repeat() }
    }

    private fun createSession() {
        val dev = device ?: return
        val targets = listOfNotNull(encoderSurface, previewSurface)
        try {
            session?.close()
            @Suppress("DEPRECATION") // createCaptureSession(List) is the API-26-compatible variant
            dev.createCaptureSession(targets, object : CameraCaptureSession.StateCallback() {
                override fun onConfigured(s: CameraCaptureSession) { session = s; repeat() }
                override fun onConfigureFailed(s: CameraCaptureSession) { onError("Camera could not be configured for this resolution.") }
            }, handler)
        } catch (e: Exception) {
            onError("Camera session failed: ${e.message}")
        }
    }

    private fun repeat() {
        val s = session ?: return
        val dev = device ?: return
        try {
            val req = dev.createCaptureRequest(CameraDevice.TEMPLATE_RECORD).apply {
                encoderSurface?.let { addTarget(it) }
                previewSurface?.let { addTarget(it) }
                fpsRange?.let { set(CaptureRequest.CONTROL_AE_TARGET_FPS_RANGE, it) }
                set(CaptureRequest.CONTROL_MODE, CaptureRequest.CONTROL_MODE_AUTO)
                set(CaptureRequest.CONTROL_AF_MODE, CaptureRequest.CONTROL_AF_MODE_CONTINUOUS_VIDEO)
                set(CaptureRequest.FLASH_MODE, if (torch && lens?.hasFlash == true) CaptureRequest.FLASH_MODE_TORCH else CaptureRequest.FLASH_MODE_OFF)
            }
            s.setRepeatingRequest(req.build(), null, handler)
        } catch (e: Exception) {
            onError("Camera request failed: ${e.message}")
        }
    }

    fun close() {
        try { session?.close() } catch (_: Exception) {}
        try { device?.close() } catch (_: Exception) {}
        previewSurface?.release()
        session = null
        device = null
        previewSurface = null
    }
}
