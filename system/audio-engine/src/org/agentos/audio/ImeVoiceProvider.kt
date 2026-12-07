// SPDX-License-Identifier: Apache-2.0
package org.agentos.audio

import android.content.ContentProvider
import android.content.ContentValues
import android.content.Context
import android.content.pm.PackageManager
import android.net.Uri
import android.os.Binder
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.os.Process
import android.provider.Settings
import org.json.JSONObject
import java.util.concurrent.CountDownLatch
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit

/**
 * Voice capture for the Taku IME's voice-first strip (`content://org.agentos.audio.ime-voice`).
 *
 * The IME is deliberately not platform-signed and holds no microphone or network permission, so
 * it cannot bind the engine itself. It holds `org.agentos.audio.permission.IME_VOICE` (signature
 * or the pinned IME signer), and must also be the current default input method: a background
 * app with the same signer cannot open the microphone. Capture runs as an engine DICTATION
 * session (local ASR, the same audio policy switch); COMMAND results go to z0live for composing
 * when it is reachable. Methods: status, start, poll, stop, cancel (JSON `arg`, JSON `result`).
 */
class ImeVoiceProvider : ContentProvider() {
    private val main = Handler(Looper.getMainLooper())
    private val compose = Executors.newSingleThreadExecutor()
    private val voices = ImeVoiceSessions()
    private var client: AudioClient? = null
    private var connected = false
    private val pending = ArrayList<() -> Unit>()
    private val opens = HashMap<String, String>() // engine request id -> voiceId

    override fun onCreate() = true

    override fun call(method: String, arg: String?, extras: Bundle?): Bundle {
        val uid = Binder.getCallingUid()
        return try {
            val ctx = context ?: throw AudioFailure("ENGINE_UNAVAILABLE", "Taku Audio is starting")
            if (!allowed(ctx, uid)) throw AudioFailure("PERMISSION_DENIED", "Voice input is only for the active Taku keyboard")
            if (extras != null && !extras.isEmpty) throw AudioFailure("INVALID_ARGUMENT", "Extras are not accepted")
            val params = if (arg.isNullOrBlank()) JSONObject() else JSONObject(arg)
            if (arg != null && arg.length > 4000) throw AudioFailure("INVALID_PARAMS", "Voice request is too long")
            val result: Map<String, Any?> = when (method) {
                "status" -> {
                    val route = Binder.clearCallingIdentity().let { token -> try { Z0liveStore.bridge(ctx).route() } finally { Binder.restoreCallingIdentity(token) } }
                    mapOf("available" to true, "modes" to ImeVoiceMode.values().map { it.name }, "composer" to route.json(), "live" to voices.live().size)
                }
                "start" -> start(ctx, uid, params)
                "poll" -> voices.get(uid, params.getString("voiceId")).json()
                "stop" -> voices.get(uid, params.getString("voiceId")).also { entry -> onMain { entry.audioSession.takeIf { it.isNotEmpty() }?.let { runCatching { client?.finish(it) } } } }.json()
                "cancel" -> voices.get(uid, params.getString("voiceId")).also { entry ->
                    voices.update(entry.id) { it.phase = ImeVoicePhase.CANCELLED }
                    onMain { entry.audioSession.takeIf { it.isNotEmpty() }?.let { runCatching { client?.cancel(it) } } }
                }.json()
                else -> throw AudioFailure("UNSUPPORTED_OPERATION", "Unknown voice method")
            }
            Bundle().apply { putString("result", JSONObject().put("ok", true).put("result", JSONObject(result)).toString()) }
        } catch (error: AudioFailure) {
            failure(error.code, error.message)
        } catch (_: org.json.JSONException) {
            failure("INVALID_PARAMS", "Voice request must be JSON")
        }
    }

    private fun failure(code: String, message: String?) =
        Bundle().apply { putString("result", JSONObject().put("ok", false).put("code", code).put("message", message).toString()) }

    private fun allowed(ctx: Context, uid: Int): Boolean {
        if (uid == 0 || uid == Process.SHELL_UID || uid == Process.SYSTEM_UID) return true
        if (ctx.checkPermission(PERMISSION, -1, uid) != PackageManager.PERMISSION_GRANTED) return false
        val ime = Settings.Secure.getString(ctx.contentResolver, Settings.Secure.DEFAULT_INPUT_METHOD)?.substringBefore('/') ?: return false
        return ctx.packageManager.getPackagesForUid(uid)?.contains(ime) == true
    }

    private fun start(ctx: Context, uid: Int, params: JSONObject): Map<String, Any?> {
        val mode = runCatching { ImeVoiceMode.valueOf(params.optString("mode", "DIRECT")) }.getOrElse { throw AudioFailure("INVALID_PARAMS", "mode is DIRECT or COMMAND") }
        val entry = voices.start(uid, mode, params.optString("field", "text"))
        val open = JSONObject().put("purpose", "DICTATION").put("settingsScope", "assistant-entry")
        onMain {
            val previous = voices.live().filter { it.id != entry.id && it.audioSession.isNotEmpty() }
            previous.forEach { runCatching { client?.cancel(it.audioSession) } }
            withClient(ctx) { audio ->
                if (entry.terminal) return@withClient
                runCatching { opens[audio.open(open)] = entry.id }.onFailure { voices.update(entry.id) { e -> e.phase = ImeVoicePhase.FAILED; e.error = "ENGINE_UNAVAILABLE" } }
            }
        }
        return entry.json()
    }

    private fun withClient(ctx: Context, then: (AudioClient) -> Unit) {
        client?.takeIf { connected }?.let { then(it); return }
        pending.add { client?.let(then) }
        if (client != null) return
        client = AudioClient(ctx, object : AudioClient.Listener {
            override fun connected() { connected = true; pending.toList().also { pending.clear() }.forEach { it() } }
            override fun event(event: String) = handle(ctx, JSONObject(event))
            override fun failed(message: String) {
                connected = false; client = null; pending.clear(); opens.clear()
                voices.live().forEach { e -> voices.update(e.id) { it.phase = ImeVoicePhase.FAILED; it.error = "ENGINE_UNAVAILABLE" } }
            }
        }).also { it.connect() }
    }

    private fun handle(ctx: Context, message: JSONObject) {
        if (message.optString("type") == "response") {
            val voiceId = opens.remove(message.optString("id")) ?: return
            if (!message.optBoolean("ok")) {
                voices.update(voiceId) { it.phase = ImeVoicePhase.FAILED; it.error = message.optJSONObject("error")?.optString("code") ?: "ENGINE_UNAVAILABLE" }
                return
            }
            val session = message.optJSONObject("result")?.optString("sessionId").orEmpty()
            voices.update(voiceId) { it.audioSession = session }
            return
        }
        val data = message.optJSONObject("data") ?: return
        val entry = voices.byAudio(data.optString("sessionId")) ?: return
        val text = voices.event(entry.id, data.optString("kind"), if (data.has("text")) data.optString("text") else null,
            data.optBoolean("final"), if (data.has("reason")) data.optString("reason") else null) ?: return
        finalize(ctx, entry, text)
    }

    private fun finalize(ctx: Context, entry: ImeVoiceSessions.Entry, transcript: String) {
        if (entry.mode == ImeVoiceMode.DIRECT) {
            voices.update(entry.id) { it.text = transcript; it.phase = ImeVoicePhase.DONE }
            return
        }
        when (val intent = ImeVoiceCommand.parse(transcript)) {
            is ImeVoiceIntent.Literal -> voices.update(entry.id) { it.text = intent.text; it.composed = true; it.phase = ImeVoicePhase.DONE }
            is ImeVoiceIntent.Compose -> {
                voices.update(entry.id) { it.phase = ImeVoicePhase.COMPOSING }
                compose.execute {
                    val reply = Z0liveStore.bridge(ctx).compose("ime:${entry.uid}", intent.instruction, entry.field)
                    voices.update(entry.id) {
                        it.text = reply ?: transcript
                        it.composed = reply != null
                        it.route = if (reply != null) "REMOTE" else "LOCAL"
                        it.phase = ImeVoicePhase.DONE
                    }
                }
            }
        }
    }

    private fun onMain(block: () -> Unit) {
        if (Looper.myLooper() == Looper.getMainLooper()) { block(); return }
        val done = CountDownLatch(1)
        main.post { try { block() } finally { done.countDown() } }
        done.await(2, TimeUnit.SECONDS)
    }

    override fun query(uri: Uri, projection: Array<out String>?, selection: String?, selectionArgs: Array<out String>?, sortOrder: String?) = null
    override fun getType(uri: Uri): String? = null
    override fun insert(uri: Uri, values: ContentValues?): Uri? = null
    override fun delete(uri: Uri, selection: String?, selectionArgs: Array<out String>?) = 0
    override fun update(uri: Uri, values: ContentValues?, selection: String?, selectionArgs: Array<out String>?) = 0

    companion object {
        const val AUTHORITY = "org.agentos.audio.ime-voice"
        const val PERMISSION = "org.agentos.audio.permission.IME_VOICE"
    }
}
