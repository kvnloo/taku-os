// SPDX-License-Identifier: Apache-2.0
package org.agentos.audio

import android.content.Context
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import android.util.Base64
import java.security.KeyStore
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec

/**
 * Device-local z0live settings. The broker bearer token is sealed with a non-exportable
 * Android Keystore AES-GCM key; reads only ever expose the masked tail.
 */
object Z0liveStore {
    private const val FILE = "z0live"
    private const val KEY_ALIAS = "org.agentos.audio.z0live.token"

    @Volatile private var bridge: Z0liveBridge? = null

    fun bridge(context: Context): Z0liveBridge = bridge ?: synchronized(this) {
        bridge ?: context.applicationContext.let { app -> Z0liveBridge({ config(app) }, { token(app) }) }.also { bridge = it }
    }

    private fun prefs(context: Context) = context.createDeviceProtectedStorageContext().getSharedPreferences(FILE, Context.MODE_PRIVATE)

    fun config(context: Context): Z0liveConfig {
        val prefs = prefs(context)
        val endpoints = prefs.getString("endpoints", null)?.split('\n')?.filter { it.isNotBlank() }
        return Z0liveConfig(
            enabled = prefs.getBoolean("enabled", false),
            endpoints = endpoints.orEmpty()
        )
    }

    fun token(context: Context): String? {
        val sealed = prefs(context).getString("token", null) ?: return null
        return try {
            val bytes = Base64.decode(sealed, Base64.NO_WRAP)
            val cipher = Cipher.getInstance("AES/GCM/NoPadding")
            cipher.init(Cipher.DECRYPT_MODE, key(), GCMParameterSpec(128, bytes, 0, 12))
            String(cipher.doFinal(bytes, 12, bytes.size - 12), Charsets.UTF_8)
        } catch (_: Exception) {
            null
        }
    }

    /** Applies one command and returns the masked snapshot (never the token). */
    fun execute(context: Context, command: Z0liveCommand): Map<String, Any?> {
        val prefs = prefs(context)
        val bridge = bridge(context)
        when (command) {
            Z0liveCommand.Read -> Unit
            Z0liveCommand.Probe -> bridge.invalidate()
            is Z0liveCommand.SetEnabled -> {
                prefs.edit().putBoolean("enabled", command.enabled).commit()
                if (!command.enabled) bridge.revokeAll()
            }
            is Z0liveCommand.SetEndpoints -> prefs.edit().putString("endpoints", command.endpoints.joinToString("\n")).commit()
            is Z0liveCommand.SaveToken -> prefs.edit().putString("token", seal(command.token)).commit()
            Z0liveCommand.RemoveToken -> {
                prefs.edit().remove("token").commit()
                bridge.revokeAll()
            }
        }
        bridge.invalidate()
        val route = if (command == Z0liveCommand.Probe) bridge.route(force = true) else null
        return Z0liveCommand.snapshot(config(context), token(context), route, bridge.activeSessions())
    }

    private fun seal(token: String): String {
        val cipher = Cipher.getInstance("AES/GCM/NoPadding")
        cipher.init(Cipher.ENCRYPT_MODE, key())
        val body = cipher.doFinal(token.toByteArray(Charsets.UTF_8))
        return Base64.encodeToString(cipher.iv + body, Base64.NO_WRAP)
    }

    private fun key(): SecretKey {
        val store = KeyStore.getInstance("AndroidKeyStore").apply { load(null) }
        (store.getKey(KEY_ALIAS, null) as? SecretKey)?.let { return it }
        val generator = KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, "AndroidKeyStore")
        generator.init(KeyGenParameterSpec.Builder(KEY_ALIAS, KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT)
            .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
            .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
            .setKeySize(256).build())
        return generator.generateKey()
    }
}
