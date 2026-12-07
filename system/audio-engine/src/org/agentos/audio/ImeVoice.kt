// SPDX-License-Identifier: Apache-2.0
package org.agentos.audio

/**
 * Voice input for the Taku IME's voice-first strip. Pure JVM logic, so host tests cover it:
 * the spoken-intent parser, the z0live compose prompt and the per-field session table.
 *
 * DIRECT inserts what was said. COMMAND treats it as an instruction: "reply saying I'm 5 min
 * away" becomes "I'm 5 min away" locally; other instructions go to z0live when it is reachable,
 * and otherwise the transcript is inserted verbatim (`composed:false`).
 */
enum class ImeVoiceMode { DIRECT, COMMAND }

sealed class ImeVoiceIntent {
    /** The person dictated the exact words to insert. */
    data class Literal(val text: String) : ImeVoiceIntent()
    /** An instruction that needs composing (z0live), e.g. "tell her I'll be late but sorry". */
    data class Compose(val instruction: String) : ImeVoiceIntent()
}

object ImeVoiceCommand {
    const val MAX_TEXT = 2000

    private val verbs = "(?:reply|respond|answer|say|type|write|text|send|tell (?:him|her|them|it)|let (?:him|her|them) know)"
    private val joiners = "(?:saying|that|with|back|:|,)?"
    private val literal = Regex("^\\s*(?:please\\s+)?$verbs\\s*(?:back\\s+)?$joiners\\s*(?:\"|“)?(.+?)(?:\"|”)?\\s*[.!]?\\s*$", RegexOption.IGNORE_CASE)
    private val dangling = Regex("^(?:saying|that|with)\\s+", RegexOption.IGNORE_CASE)
    private val composing = Regex("\\b(?:politely|nicely|formally|casually|briefly|summari[sz]e|rephrase|translate|draft|something like|in (?:english|chinese|spanish|french|german|japanese))\\b", RegexOption.IGNORE_CASE)

    fun parse(utterance: String): ImeVoiceIntent {
        val spoken = utterance.trim()
        if (spoken.isEmpty()) return ImeVoiceIntent.Literal("")
        if (composing.containsMatchIn(spoken)) return ImeVoiceIntent.Compose(spoken)
        val match = literal.matchEntire(spoken) ?: return ImeVoiceIntent.Compose(spoken)
        val words = match.groupValues[1].replace(dangling, "").trim()
        if (words.isEmpty()) return ImeVoiceIntent.Compose(spoken)
        return ImeVoiceIntent.Literal(firstPerson(words))
    }

    /** "that I'm" stays; "that he's" stays; reported speech is left to z0live when ambiguous. */
    private fun firstPerson(words: String) = words.replaceFirstChar { if (it.isLowerCase()) it.titlecase() else it.toString() }

    /** The turn text sent to z0live; field hints are coarse (no package, no field content). */
    fun prompt(instruction: String, field: String): String =
        "[taku-ime compose] Reply with only the text to insert into a $field field, no quotes or commentary. " +
            "The person said: ${instruction.take(MAX_TEXT)}"

    /** Coarse, non-identifying field label for the compose prompt. */
    fun fieldHint(hint: String?): String = when (hint?.lowercase()) {
        "email", "message", "search", "uri", "note", "subject", "name" -> hint.lowercase()
        else -> "text"
    }

    /** Strips wrappers models like to add ("Sure! Here's ...", quotes). */
    fun clean(reply: String): String {
        var text = reply.trim()
        text = text.replace(Regex("^(?:sure|okay|ok|here(?:'s| is)[^:]*)[,!:.]?\\s*(?=\\S)", RegexOption.IGNORE_CASE), "")
        if (text.length >= 2 && (text.first() == '"' && text.last() == '"' || text.first() == '“' && text.last() == '”')) text = text.substring(1, text.length - 1)
        return text.trim().take(MAX_TEXT)
    }
}

/** Phases the IME polls; a session id is bound to the IME uid that started it. */
enum class ImeVoicePhase { STARTING, LISTENING, FINALIZING, COMPOSING, DONE, FAILED, CANCELLED }

class ImeVoiceSessions(private val limit: Int = 2, private val clock: () -> Long = System::currentTimeMillis) {
    data class Entry(
        val id: String, val uid: Int, val mode: ImeVoiceMode, val field: String,
        var phase: ImeVoicePhase = ImeVoicePhase.STARTING, var preview: String = "", var text: String = "",
        var composed: Boolean = false, var route: String = "LOCAL", var error: String? = null,
        var audioSession: String = "", val startedAt: Long
    ) {
        val terminal get() = phase == ImeVoicePhase.DONE || phase == ImeVoicePhase.FAILED || phase == ImeVoicePhase.CANCELLED
        fun json(): Map<String, Any?> = mapOf(
            "voiceId" to id, "mode" to mode.name, "phase" to phase.name, "preview" to preview, "text" to text,
            "composed" to composed, "route" to route, "error" to error, "done" to terminal
        )
    }

    private val entries = LinkedHashMap<String, Entry>()

    @Synchronized
    fun start(uid: Int, mode: ImeVoiceMode, field: String): Entry {
        // One live capture per IME: a new start supersedes the previous one.
        entries.values.filter { it.uid == uid && !it.terminal }.forEach { it.phase = ImeVoicePhase.CANCELLED }
        while (entries.size >= limit * 4) entries.remove(entries.keys.first())
        val entry = Entry(java.util.UUID.randomUUID().toString(), uid, mode, ImeVoiceCommand.fieldHint(field), startedAt = clock())
        entries[entry.id] = entry
        return entry
    }

    @Synchronized
    fun get(uid: Int, id: String): Entry {
        val entry = entries[id] ?: throw AudioFailure("SESSION_NOT_FOUND", "This voice input ended")
        if (entry.uid != uid) throw AudioFailure("PERMISSION_DENIED", "This voice input belongs to another caller")
        return entry
    }

    @Synchronized
    fun byAudio(audioSession: String): Entry? = entries.values.lastOrNull { it.audioSession == audioSession && !it.terminal }

    @Synchronized
    fun update(id: String, change: (Entry) -> Unit) { entries[id]?.takeIf { !it.terminal }?.let(change) }

    @Synchronized
    fun live(): List<Entry> = entries.values.filter { !it.terminal }

    /** Applies one audio-engine dictation event; returns the final transcript when capture closes. */
    @Synchronized
    fun event(id: String, kind: String, text: String?, final: Boolean, reason: String?): String? {
        val entry = entries[id]?.takeIf { !it.terminal } ?: return null
        when (kind) {
            "Running" -> entry.phase = ImeVoicePhase.LISTENING
            "SourceEnded", "Draining" -> entry.phase = ImeVoicePhase.FINALIZING
            "Text" -> if (text != null) {
                if (final) {
                    entry.text = (entry.text + " " + text).trim().take(ImeVoiceCommand.MAX_TEXT)
                    entry.preview = entry.text
                } else entry.preview = (entry.text + " " + text).trim().take(ImeVoiceCommand.MAX_TEXT)
            }
            "Closed" -> {
                // Only a completed capture yields text; a failure never inserts a half-heard preview.
                when (reason) {
                    "completed" -> return entry.text.trim().also { if (it.isEmpty()) { entry.phase = ImeVoicePhase.FAILED; entry.error = "NO_SPEECH" } }.ifEmpty { null }
                    "canceled" -> entry.phase = ImeVoicePhase.CANCELLED
                    else -> { entry.phase = ImeVoicePhase.FAILED; entry.error = reason?.ifBlank { null } ?: "ENGINE_UNAVAILABLE" }
                }
            }
        }
        return null
    }
}
