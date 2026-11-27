package com.detechtive.fleettracker.camera.stream

import com.detechtive.fleettracker.camera.util.LinkQuality
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.update

enum class Phase { IDLE, STARTING, CONNECTING, STREAMING, RECONNECTING, ERROR }

data class StreamStatus(
    val phase: Phase = Phase.IDLE,
    val message: String? = null,
    val cameraName: String = "",
    val nvrUrl: String = "",
    val lens: String = "back",
    val width: Int = 0,
    val height: Int = 0,
    val fps: Int = 0,
    val bitrateKbps: Int = 0,
    val rttMs: Long? = null,
    val quality: LinkQuality = LinkQuality.UNKNOWN,
    val nvrRecording: Boolean = false,
    val nvrNote: String? = null,
    val torch: Boolean = false,
    val torchAvailable: Boolean = false,
    val framesSent: Long = 0,
    val bytesSent: Long = 0,
    val streamingSince: Long? = null,
    val reconnectInMs: Long? = null,
)

/** Process-wide status shared by the service and the UI. */
object StreamState {
    private val _status = MutableStateFlow(StreamStatus())
    val status: StateFlow<StreamStatus> = _status
    fun update(fn: (StreamStatus) -> StreamStatus) = _status.update(fn)
    fun reset() { _status.value = StreamStatus() }
}
