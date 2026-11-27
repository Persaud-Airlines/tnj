package com.detechtive.fleettracker.camera.ui

import android.Manifest
import android.content.Intent
import android.content.pm.PackageManager
import android.graphics.SurfaceTexture
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.os.PowerManager
import android.provider.Settings
import android.view.TextureView
import androidx.activity.ComponentActivity
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.compose.setContent
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.aspectRatio
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.Card
import androidx.compose.material3.CardDefaults
import androidx.compose.material3.FilterChip
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Surface
import androidx.compose.material3.Switch
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.material3.darkColorScheme
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.compose.ui.viewinterop.AndroidView
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import com.detechtive.fleettracker.camera.net.NvrApi
import com.detechtive.fleettracker.camera.net.PairedNvr
import com.detechtive.fleettracker.camera.net.PairingParser
import com.detechtive.fleettracker.camera.net.PairingPayload
import com.detechtive.fleettracker.camera.net.SecureStore
import com.detechtive.fleettracker.camera.net.StreamSettings
import com.detechtive.fleettracker.camera.stream.Phase
import com.detechtive.fleettracker.camera.stream.StreamState
import com.detechtive.fleettracker.camera.stream.StreamingService
import com.detechtive.fleettracker.camera.util.LinkQuality
import com.journeyapps.barcodescanner.ScanContract
import com.journeyapps.barcodescanner.ScanOptions
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext

const val PRODUCT = "DE-TECH-TIVE Fleet Tracker"

private val Bg = Color(0xFF0B1119)
private val PanelColor = Color(0xFF141E2C)
private val Accent = Color(0xFF4FB3FF)
private val Rec = Color(0xFFFF4D4D)
private val Warn = Color(0xFFF5B942)
private val Ok = Color(0xFF3CCF8E)

class MainActivity : ComponentActivity() {
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        val store = SecureStore(this)
        setContent {
            MaterialTheme(colorScheme = darkColorScheme(primary = Accent, background = Bg, surface = PanelColor)) {
                Surface(modifier = Modifier.fillMaxSize(), color = Bg) {
                    var pairing by remember { mutableStateOf(store.loadPairing()) }
                    var screen by remember { mutableStateOf("home") }
                    when {
                        pairing == null -> PairScreen(store) { pairing = it }
                        screen == "battery" -> BatteryScreen { screen = "home" }
                        else -> HomeScreen(store, pairing!!, onBattery = { screen = "battery" }, onUnpair = {
                            StreamingService.send(this, StreamingService.ACTION_STOP)
                            store.clearPairing()
                            pairing = null
                        })
                    }
                }
            }
        }
    }
}

@Composable
private fun Panel(content: @Composable () -> Unit) {
    Card(colors = CardDefaults.cardColors(containerColor = PanelColor), shape = RoundedCornerShape(10.dp), modifier = Modifier.fillMaxWidth()) {
        Column(Modifier.padding(14.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) { content() }
    }
}

@Composable
private fun Header(subtitle: String) {
    Column {
        Text(PRODUCT, fontWeight = FontWeight.Bold, fontSize = 20.sp, color = Color.White)
        Text(subtitle, color = Color(0xFF9FB0C4), fontSize = 14.sp)
    }
}

@Composable
fun PairScreen(store: SecureStore, onPaired: (PairedNvr) -> Unit) {
    val scope = rememberCoroutineScope()
    var url by remember { mutableStateOf("") }
    var code by remember { mutableStateOf("") }
    var fp by remember { mutableStateOf("") }
    var name by remember { mutableStateOf(Build.MODEL ?: "Android phone") }
    var busy by remember { mutableStateOf(false) }
    var error by remember { mutableStateOf<String?>(null) }

    fun doPair(p: PairingPayload) {
        busy = true; error = null
        scope.launch {
            try {
                val (paired, settings) = withContext(Dispatchers.IO) { NvrApi.pair(p, name, "${Build.MANUFACTURER} ${Build.MODEL} (Android ${Build.VERSION.RELEASE})") }
                store.savePairing(paired)
                store.saveSettings(settings)
                onPaired(paired)
            } catch (e: Exception) {
                error = e.message ?: "Pairing failed"
            } finally { busy = false }
        }
    }

    val scan = rememberLauncherForActivityResult(ScanContract()) { r ->
        val text = r.contents ?: return@rememberLauncherForActivityResult
        try { doPair(PairingParser.parseQr(text)) } catch (e: IllegalArgumentException) { error = e.message }
    }

    Column(Modifier.fillMaxSize().verticalScroll(rememberScrollState()).padding(16.dp), verticalArrangement = Arrangement.spacedBy(14.dp)) {
        Header("Use this phone as a camera")
        Panel {
            Text("Pair with your NVR", fontWeight = FontWeight.SemiBold)
            Text("In Fleet Tracker on the NVR computer: Cameras → Add camera → Android phone, then scan the QR code shown there. The phone must be able to reach the NVR (same Wi-Fi or VPN).", color = Color(0xFFB8C4D2))
            OutlinedTextField(value = name, onValueChange = { name = it.take(64) }, label = { Text("Name for this phone") }, singleLine = true, modifier = Modifier.fillMaxWidth())
            Button(onClick = {
                scan.launch(ScanOptions().setDesiredBarcodeFormats(ScanOptions.QR_CODE).setPrompt("Scan the Fleet Tracker pairing code").setBeepEnabled(false).setOrientationLocked(false))
            }, enabled = !busy, modifier = Modifier.fillMaxWidth().height(52.dp)) { Text(if (busy) "Pairing…" else "Scan pairing QR code") }
        }
        Panel {
            Text("Or enter details manually", fontWeight = FontWeight.SemiBold)
            OutlinedTextField(value = url, onValueChange = { url = it }, label = { Text("NVR address, e.g. https://192.168.1.10:7443") }, singleLine = true, modifier = Modifier.fillMaxWidth())
            OutlinedTextField(value = code, onValueChange = { code = it }, label = { Text("Pairing code (XXXX-XXXX)") }, singleLine = true, modifier = Modifier.fillMaxWidth())
            OutlinedTextField(value = fp, onValueChange = { fp = it }, label = { Text("Certificate fingerprint (64 hex characters)") }, modifier = Modifier.fillMaxWidth())
            OutlinedButton(onClick = {
                try {
                    doPair(PairingPayload(listOf(PairingParser.normalizeUrl(url)), PairingParser.normalizeCode(code), PairingParser.normalizeFingerprint(fp), ""))
                } catch (e: IllegalArgumentException) { error = e.message }
            }, enabled = !busy, modifier = Modifier.fillMaxWidth()) { Text("Pair") }
            Text("The fingerprint makes sure this phone only ever streams to your NVR.", color = Color(0xFF9FB0C4), fontSize = 12.sp)
        }
        error?.let { ErrorText(it) }
    }
}

@Composable
private fun ErrorText(msg: String) {
    Box(Modifier.fillMaxWidth().background(Color(0xFF2C1418), RoundedCornerShape(8.dp)).padding(12.dp)) { Text(msg, color = Color(0xFFFFC9C9)) }
}

@Composable
fun HomeScreen(store: SecureStore, pairing: PairedNvr, onBattery: () -> Unit, onUnpair: () -> Unit) {
    val ctx = LocalContext.current
    val status by StreamState.status.collectAsStateWithLifecycle()
    var settings by remember { mutableStateOf(store.loadSettings()) }
    var confirmUnpair by remember { mutableStateOf(false) }
    var permError by remember { mutableStateOf<String?>(null) }
    val active = status.phase in setOf(Phase.STARTING, Phase.CONNECTING, Phase.STREAMING, Phase.RECONNECTING)

    val needed = buildList {
        add(Manifest.permission.CAMERA)
        if (Build.VERSION.SDK_INT >= 33) add(Manifest.permission.POST_NOTIFICATIONS)
    }
    val permLauncher = rememberLauncherForActivityResult(ActivityResultContracts.RequestMultiplePermissions()) { res ->
        if (res[Manifest.permission.CAMERA] == true || ctx.checkSelfPermission(Manifest.permission.CAMERA) == PackageManager.PERMISSION_GRANTED) {
            permError = null
            store.shouldStream = true
            StreamingService.send(ctx, StreamingService.ACTION_START)
        } else {
            permError = "Camera access is needed to stream video to your NVR. You can grant it in Android Settings → Apps → $PRODUCT Camera → Permissions."
        }
    }

    fun update(s: StreamSettings) {
        settings = s
        store.saveSettings(s)
        if (active) StreamingService.send(ctx, StreamingService.ACTION_RESTART)
    }

    Column(Modifier.fillMaxSize().verticalScroll(rememberScrollState()).padding(16.dp), verticalArrangement = Arrangement.spacedBy(12.dp)) {
        Header("Camera: ${pairing.cameraName}")
        // Unmistakable on-device indicator for people near the camera.
        if (active) {
            Row(Modifier.fillMaxWidth().background(Rec, RoundedCornerShape(8.dp)).padding(12.dp).semantics { contentDescription = "Camera is active" }, verticalAlignment = Alignment.CenterVertically) {
                Text("●  CAMERA ACTIVE", fontWeight = FontWeight.Bold, color = Color.White)
                Spacer(Modifier.weight(1f))
                Text(if (status.phase == Phase.STREAMING) "Streaming" else "Connecting…", color = Color.White)
            }
        }
        if (active) {
            Box(Modifier.fillMaxWidth().aspectRatio(16f / 9f).background(Color.Black, RoundedCornerShape(8.dp))) {
                PreviewView()
            }
        }
        Panel {
            Row(verticalAlignment = Alignment.CenterVertically) {
                StatusDot(status.phase)
                Spacer(Modifier.padding(4.dp))
                Text(phaseLabel(status.phase), fontWeight = FontWeight.SemiBold)
            }
            status.message?.let { Text(it, color = if (status.phase == Phase.ERROR) Color(0xFFFFC9C9) else Color(0xFFB8C4D2)) }
            Stat("NVR", status.nvrUrl.ifEmpty { pairing.urls.first() })
            if (status.width > 0) Stat("Video", "${status.width}×${status.height} @ ${status.fps} fps · ${status.bitrateKbps} kbit/s · ${if (status.lens == "front") "front" else "rear"} camera")
            Stat("Network", when (status.quality) {
                LinkQuality.GOOD -> "Good"; LinkQuality.FAIR -> "Fair"; LinkQuality.POOR -> "Poor — lowering quality"; LinkQuality.UNKNOWN -> "—"
            } + (status.rttMs?.let { " (${it} ms)" } ?: ""))
            if (status.phase == Phase.STREAMING) Stat("NVR recording", if (status.nvrRecording) "Yes" else (status.nvrNote ?: "No"))
        }
        permError?.let { ErrorText(it) }
        if (!active) {
            Button(onClick = { permLauncher.launch(needed.toTypedArray()) }, modifier = Modifier.fillMaxWidth().height(56.dp)) { Text("Start camera", fontSize = 18.sp) }
        } else {
            Button(onClick = { store.shouldStream = false; StreamingService.send(ctx, StreamingService.ACTION_STOP) }, colors = ButtonDefaults.buttonColors(containerColor = Rec), modifier = Modifier.fillMaxWidth().height(56.dp)) {
                Text("Stop camera", fontSize = 18.sp, color = Color.White)
            }
        }
        Panel {
            Text("Camera settings", fontWeight = FontWeight.SemiBold)
            ChipRow("Lens", listOf("back" to "Rear", "front" to "Front"), settings.lens) { update(settings.copy(lens = it)) }
            ChipRow("Resolution", listOf("640x480" to "480p", "1280x720" to "720p", "1920x1080" to "1080p"), "${settings.width}x${settings.height}") {
                val (w, h) = it.split("x").map(String::toInt); update(settings.copy(width = w, height = h))
            }
            ChipRow("Frame rate", listOf("10", "15", "20", "30").map { it to it }, settings.fps.toString()) { update(settings.copy(fps = it.toInt())) }
            ChipRow("Quality", listOf("800" to "Low", "2000" to "Medium", "4000" to "High"), settings.bitrateKbps.toString()) { update(settings.copy(bitrateKbps = it.toInt())) }
            if (active && status.torchAvailable) {
                Row(verticalAlignment = Alignment.CenterVertically) {
                    Text("Flashlight", modifier = Modifier.weight(1f))
                    Switch(checked = status.torch, onCheckedChange = { StreamingService.send(ctx, StreamingService.ACTION_TORCH) })
                }
            }
            Text("Mount the phone in landscape orientation; video is sent as the sensor captures it. Changing settings while streaming restarts the stream briefly.", color = Color(0xFF9FB0C4), fontSize = 12.sp)
        }
        Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            OutlinedButton(onClick = onBattery) { Text("Background & battery") }
            TextButton(onClick = { confirmUnpair = true }) { Text("Unpair", color = Warn) }
        }
        if (confirmUnpair) {
            Panel {
                Text("Remove the pairing with ${pairing.cameraName}? Streaming stops and you will need a new pairing code.")
                Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                    OutlinedButton(onClick = { confirmUnpair = false }) { Text("Cancel") }
                    Button(onClick = onUnpair, colors = ButtonDefaults.buttonColors(containerColor = Rec)) { Text("Unpair", color = Color.White) }
                }
            }
        }
    }
}

@Composable
private fun PreviewView() {
    AndroidView(factory = { c ->
        TextureView(c).apply {
            surfaceTextureListener = object : TextureView.SurfaceTextureListener {
                override fun onSurfaceTextureAvailable(st: SurfaceTexture, w: Int, h: Int) = StreamingService.attachPreview(st)
                override fun onSurfaceTextureSizeChanged(st: SurfaceTexture, w: Int, h: Int) = Unit
                override fun onSurfaceTextureDestroyed(st: SurfaceTexture): Boolean { StreamingService.attachPreview(null); return true }
                override fun onSurfaceTextureUpdated(st: SurfaceTexture) = Unit
            }
        }
    }, modifier = Modifier.fillMaxSize())
    DisposableEffect(Unit) { onDispose { StreamingService.attachPreview(null) } }
}

@Composable
private fun ChipRow(label: String, options: List<Pair<String, String>>, selected: String, onSelect: (String) -> Unit) {
    Column {
        Text(label, color = Color(0xFF9FB0C4), fontSize = 13.sp)
        Row(horizontalArrangement = Arrangement.spacedBy(6.dp)) {
            options.forEach { (value, text) -> FilterChip(selected = value == selected, onClick = { onSelect(value) }, label = { Text(text) }) }
        }
    }
}

@Composable
private fun Stat(label: String, value: String) {
    Row { Text("$label: ", color = Color(0xFF9FB0C4)); Text(value, fontFamily = if (label == "NVR") FontFamily.Monospace else FontFamily.Default) }
}

@Composable
private fun StatusDot(phase: Phase) {
    val c = when (phase) { Phase.STREAMING -> Ok; Phase.ERROR -> Rec; Phase.IDLE -> Color.Gray; else -> Warn }
    Box(Modifier.padding(2.dp).background(c, RoundedCornerShape(50)).height(12.dp).aspectRatio(1f))
}

private fun phaseLabel(p: Phase) = when (p) {
    Phase.IDLE -> "Camera off"
    Phase.STARTING -> "Starting camera…"
    Phase.CONNECTING -> "Connecting to NVR…"
    Phase.STREAMING -> "Streaming to NVR"
    Phase.RECONNECTING -> "Reconnecting…"
    Phase.ERROR -> "Stopped"
}

@Composable
fun BatteryScreen(onBack: () -> Unit) {
    val ctx = LocalContext.current
    val pm = ctx.getSystemService(PowerManager::class.java)
    var ignoring by remember { mutableStateOf(pm.isIgnoringBatteryOptimizations(ctx.packageName)) }
    Column(Modifier.fillMaxSize().verticalScroll(rememberScrollState()).padding(16.dp), verticalArrangement = Arrangement.spacedBy(12.dp)) {
        Header("Background streaming & battery")
        Panel {
            Text("How background streaming works", fontWeight = FontWeight.SemiBold)
            Text("While streaming, the app runs a foreground service with a permanent notification, so it keeps streaming with the screen off or when you switch apps. Keep the phone on a charger for continuous use.")
            Text("Streaming stops — and cannot be resumed automatically — if you force-stop the app, the phone restarts or is switched off, camera permission is revoked, or Android/the manufacturer's battery manager terminates the app. After a restart you will get a notification to resume.", color = Color(0xFFB8C4D2))
        }
        Panel {
            Text("Battery optimization", fontWeight = FontWeight.SemiBold)
            Text(if (ignoring) "Unrestricted — Android will not put the app to sleep." else "Optimized — some phones may pause the app in the background.", color = if (ignoring) Ok else Warn)
            Button(onClick = {
                ctx.startActivity(Intent(Settings.ACTION_IGNORE_BATTERY_OPTIMIZATION_SETTINGS))
            }) { Text("Open battery optimization settings") }
            TextButton(onClick = { ignoring = pm.isIgnoringBatteryOptimizations(ctx.packageName) }) { Text("Refresh status") }
            Text("Choose \"$PRODUCT Camera\" and select \"Don't optimize\" / \"Unrestricted\".", fontSize = 13.sp, color = Color(0xFF9FB0C4))
        }
        Panel {
            Text("Manufacturer-specific settings", fontWeight = FontWeight.SemiBold)
            Text("• Samsung: Settings → Battery → Background usage limits → Never sleeping apps → add this app.")
            Text("• Xiaomi/Redmi/POCO: App info → Battery saver → No restrictions; also enable Autostart.")
            Text("• Huawei/Honor: Battery → App launch → turn off \"Manage automatically\" and allow background activity.")
            Text("• OnePlus/OPPO/realme: Battery → Battery optimization → Don't optimize; allow background activity.")
            TextButton(onClick = { ctx.startActivity(Intent(Intent.ACTION_VIEW, Uri.parse("https://dontkillmyapp.com/"))) }) { Text("More devices: dontkillmyapp.com") }
        }
        OutlinedButton(onClick = onBack) { Text("Back") }
    }
}
