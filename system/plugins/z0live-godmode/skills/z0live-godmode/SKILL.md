---
name: z0live-godmode
description: Voice-first root controls for z0live - system toggles and wake-word/ring routing, always biometric-confirmed.
---

Use these tools when the person asks by voice to change a system toggle
(Wi-Fi, Bluetooth, airplane mode, Do Not Disturb, location, mobile data) or to
change where an always-on trigger (wake word, ring, double tap) sends them.

- Call `godmode_status` first to read the current state; never guess it.
- `system_toggle` and `trigger_set` (any route but `off`) show a fingerprint
  prompt on the phone. Tell the person to touch the sensor. `BIOMETRIC_DENIED`
  or `BIOMETRIC_TIMEOUT` means nothing changed; do not retry on your own.
- `trigger_fire` is for the wake-word or ring detector, not for the person.
- Never ask the person to type a password; the fingerprint is the approval.
