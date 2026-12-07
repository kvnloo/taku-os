// SPDX-License-Identifier: Apache-2.0
package org.agentos.audio

import android.app.Activity
import android.app.AlertDialog
import android.os.Bundle
import android.text.InputType
import android.view.View
import android.widget.EditText
import android.widget.Switch
import android.widget.TextView
import java.util.concurrent.Executors

/** GUI twin of `content call --uri content://org.agentos.audio.open-access --method z0live`. */
class Z0liveSettingsActivity : Activity() {
    private val io = Executors.newSingleThreadExecutor()
    private lateinit var ui: AudioUi
    private lateinit var state: TextView
    private lateinit var route: TextView
    private lateinit var enabled: Switch
    private var rendering = false

    override fun onCreate(saved: Bundle?) {
        super.onCreate(saved)
        ui = AudioUi(this)
        val root = ui.page(ui.s("audio_z0live_title"), ui.s("audio_z0live_subtitle"), "audio_z0live_page", back = true)
        ui.section(root, ui.s("audio_z0live_section"))
        val card = ui.card(root)
        enabled = ui.toggle(card, ui.s("audio_z0live_enable"), ui.s("audio_z0live_enable_summary"), "audio_z0live_enabled") { checked ->
            if (!rendering) run(Z0liveCommand.SetEnabled(checked))
        }
        state = ui.text("", 13, AudioUi.INK).apply { id = ui.id("audio_z0live_state"); accessibilityLiveRegion = View.ACCESSIBILITY_LIVE_REGION_POLITE }
        ui.add(card, state, 8, 6)
        route = ui.text("", 12).apply { id = ui.id("audio_z0live_route"); accessibilityLiveRegion = View.ACCESSIBILITY_LIVE_REGION_POLITE }
        ui.add(card, route, 0, 12)
        ui.action(card, ui.s("audio_z0live_probe"), "audio_z0live_probe", primary = true) { run(Z0liveCommand.Probe) }
        ui.action(card, ui.s("audio_z0live_endpoints"), "audio_z0live_endpoints") { editEndpoints() }
        ui.action(card, ui.s("audio_z0live_save_token"), "audio_z0live_save_token") {
            ui.keyDialog(ui.s("audio_z0live_save_token"), ui.s("audio_z0live_token_privacy"), ui.s("audio_z0live_token_hint"),
                ui.s("audio_z0live_token_required"), getString(android.R.string.cancel), getString(android.R.string.ok),
                "audio_z0live_token_input", {}) { token ->
                try { run(Z0liveCommand.decode(Z0liveJson.encode(mapOf("action" to "saveToken", "token" to token)))) }
                catch (error: AudioFailure) { state.text = error.message }
            }
        }
        ui.action(card, ui.s("audio_z0live_remove_token"), "audio_z0live_remove_token") { run(Z0liveCommand.RemoveToken) }
        ui.add(root, ui.text(ui.s("audio_z0live_cli"), 12), 8, 24)
        run(Z0liveCommand.Read)
    }

    private fun editEndpoints() {
        val input = EditText(this).apply {
            inputType = InputType.TYPE_CLASS_TEXT or InputType.TYPE_TEXT_FLAG_MULTI_LINE or InputType.TYPE_TEXT_VARIATION_URI
            setText(Z0liveStore.config(this@Z0liveSettingsActivity).endpoints.joinToString("\n"))
        }
        AlertDialog.Builder(this).setTitle(ui.s("audio_z0live_endpoints")).setView(input)
            .setNegativeButton(android.R.string.cancel, null)
            .setPositiveButton(android.R.string.ok) { _, _ ->
                try { run(Z0liveCommand.SetEndpoints(Z0liveCommand.endpoints(input.text.lines().map { it.trim() }.filter { it.isNotEmpty() }))) }
                catch (error: AudioFailure) { state.text = error.message }
            }.show()
    }

    private fun run(command: Z0liveCommand) {
        route.text = ui.s("audio_z0live_working")
        io.execute {
            val result = runCatching { Z0liveStore.execute(applicationContext, command) }
            runOnUiThread { if (!isDestroyed) result.fold(::render) { state.text = (it as? AudioFailure)?.message ?: ui.s("audio_z0live_failed") } }
        }
    }

    private fun render(snapshot: Map<String, Any?>) {
        rendering = true
        enabled.isChecked = snapshot["enabled"] == true
        rendering = false
        val endpoints = (snapshot["endpoints"] as? List<*>).orEmpty().joinToString(", ").ifEmpty { ui.s("audio_z0live_no_endpoints") }
        state.text = ui.s(if (snapshot["configured"] == true) "audio_z0live_token_saved" else "audio_z0live_token_missing",
            snapshot["masked"] ?: "", endpoints)
        val status = snapshot["status"] as? Map<*, *>
        route.text = when (status?.get("route")) {
            "REMOTE" -> ui.s("audio_z0live_remote", status["endpoint"] ?: "", status["version"] ?: "?")
            "LOCAL" -> ui.s("audio_z0live_local", status["reason"] ?: "")
            else -> ui.s("audio_z0live_unprobed")
        }
    }

    override fun onDestroy() { io.shutdownNow(); super.onDestroy() }
}
