// SPDX-FileCopyrightText: 2026 Taku AI Inc.
// SPDX-License-Identifier: Apache-2.0
package org.taku.plugins.ui;

import android.app.Activity;
import android.hardware.biometrics.BiometricManager;
import android.hardware.biometrics.BiometricPrompt;
import android.os.Bundle;
import android.os.CancellationSignal;
import java.io.File;
import java.io.FileOutputStream;
import java.nio.charset.StandardCharsets;

/**
 * Biometric confirmation for privileged God Mode plugin tools (z0live-godmode).
 * Not exported: only root (the taku_godmode host) or system can start it. The verdict is written
 * to this app's private files/confirm/NONCE, which only this app and root can write, so a receipt
 * cannot be forged by another app. Fingerprint/face first, device credential as the fallback.
 */
public final class ConfirmActivity extends Activity {
    static boolean validNonce(String nonce) { return nonce != null && nonce.matches("[0-9a-f]{32}"); }
    static String reason(String value) {
        if (value == null || value.isBlank()) return "Confirm a God Mode action";
        String clean = value.replaceAll("[\\p{Cntrl}]", " ").strip();
        return clean.length() > 120 ? clean.substring(0, 120) : clean;
    }

    private final CancellationSignal cancel = new CancellationSignal();
    private String nonce;
    private boolean done;

    @Override public void onCreate(Bundle state) {
        super.onCreate(state);
        nonce = getIntent().getStringExtra("nonce");
        if (!validNonce(nonce)) { finish(); return; }
        int authenticators = BiometricManager.Authenticators.BIOMETRIC_STRONG | BiometricManager.Authenticators.DEVICE_CREDENTIAL;
        BiometricPrompt prompt = new BiometricPrompt.Builder(this)
            .setTitle("Confirm with fingerprint")
            .setDescription(reason(getIntent().getStringExtra("reason")))
            .setAllowedAuthenticators(authenticators)
            .build();
        prompt.authenticate(cancel, getMainExecutor(), new BiometricPrompt.AuthenticationCallback() {
            @Override public void onAuthenticationSucceeded(BiometricPrompt.AuthenticationResult result) { verdict("ok"); }
            @Override public void onAuthenticationError(int code, CharSequence message) { verdict("no"); }
        });
    }

    private void verdict(String value) {
        if (done) return;
        done = true;
        File dir = new File(getFilesDir(), "confirm");
        File tmp = new File(dir, nonce + ".tmp");
        try {
            if (!dir.isDirectory() && !dir.mkdirs()) throw new java.io.IOException("confirm dir");
            try (FileOutputStream out = new FileOutputStream(tmp)) { out.write(value.getBytes(StandardCharsets.UTF_8)); }
            if (!tmp.renameTo(new File(dir, nonce))) tmp.delete();
        } catch (Exception ignored) {
            tmp.delete();
        }
        finish();
    }

    // No onStop cancel: the device-credential fallback is its own activity and stops this one.
    // An abandoned prompt simply never writes a receipt, and the plugin times out.
    @Override protected void onDestroy() {
        if (!done) cancel.cancel();
        super.onDestroy();
    }
}
