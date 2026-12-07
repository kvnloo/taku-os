// SPDX-License-Identifier: Apache-2.0
package org.agentos.audio

import java.net.HttpURLConnection
import java.net.URI
import java.util.UUID

/**
 * z0live Frameless Bidi bridge: routes Taku's six audio session methods to a z0live broker
 * (`:8791`, normally reached over Tailscale) and falls back to the on-device engine when the
 * broker is disabled, unconfigured, unauthorized or unreachable.
 *
 * The phone keeps owning its microphone and speaker. Uplink: on-device dictation text is appended
 * to the session and settled as one z0live lane turn on finish. Downlink: z0live replies and broker
 * pushes (`/v1/inbox` "say" items) come back through `audio.session.status`, so the caller can speak
 * them with the local SPEAK profile. No audio, key or token leaves through this class except the
 * bearer token in the Authorization header of requests to the configured broker.
 *
 * Pure JVM (no Android imports) so it runs under the host test suite.
 */
object Z0live {
    const val PROFILE = "z0live"
    const val SESSION_PREFIX = "z0live:"
    val METHODS = setOf(
        "audio.capabilities", "audio.session.open", "audio.session.append",
        "audio.session.finish", "audio.session.close", "audio.session.status"
    )
    const val MAX_TURN_CHARS = 2000
    const val MAX_ENDPOINTS = 4
}

data class Z0liveConfig(
    val enabled: Boolean = false,
    // No built-in broker address: the owner sets it (setEndpoints or the z0live page).
    val endpoints: List<String> = emptyList(),
    val probeTimeoutMs: Int = 800,
    val requestTimeoutMs: Int = 15_000,
    val probeTtlMs: Long = 10_000
)

/** Where a z0live request goes right now. Local carries the reason the caller falls back. */
sealed class Z0liveRoute {
    abstract fun json(): Map<String, Any?>
    data class Remote(val endpoint: String, val version: String?) : Z0liveRoute() {
        override fun json() = mapOf("route" to "REMOTE", "endpoint" to endpoint, "version" to version)
    }
    data class Local(val reason: String) : Z0liveRoute() {
        override fun json() = mapOf("route" to "LOCAL", "reason" to reason)
    }
}

/** The caller should serve this request from the local engine instead (clean fallback). */
class Z0liveFallback(val reason: String) : Exception("z0live unavailable: $reason")

data class Z0liveResponse(val code: Int, val body: String)

fun interface Z0liveTransport {
    /** Throws on connect/read failure; returns any HTTP status otherwise. */
    fun exchange(method: String, url: String, token: String?, body: String?, timeoutMs: Int): Z0liveResponse
}

object HttpZ0liveTransport : Z0liveTransport {
    override fun exchange(method: String, url: String, token: String?, body: String?, timeoutMs: Int): Z0liveResponse {
        val connection = URI(url).toURL().openConnection() as HttpURLConnection
        try {
            connection.requestMethod = method
            connection.connectTimeout = timeoutMs
            connection.readTimeout = timeoutMs
            connection.instanceFollowRedirects = false
            connection.useCaches = false
            if (token != null) connection.setRequestProperty("Authorization", "Bearer $token")
            if (body != null) {
                val bytes = body.toByteArray(Charsets.UTF_8)
                connection.doOutput = true
                connection.setRequestProperty("Content-Type", "application/json")
                connection.setFixedLengthStreamingMode(bytes.size)
                connection.outputStream.use { it.write(bytes) }
            }
            val code = connection.responseCode
            val stream = if (code >= 400) connection.errorStream else connection.inputStream
            val text = stream?.use { input -> String(input.readNBytes(1_000_000), Charsets.UTF_8) } ?: ""
            return Z0liveResponse(code, text)
        } finally {
            connection.disconnect()
        }
    }
}

class Z0liveBridge(
    private val config: () -> Z0liveConfig,
    private val token: () -> String?,
    private val transport: Z0liveTransport = HttpZ0liveTransport,
    private val clock: () -> Long = System::currentTimeMillis
) {
    private class Session(
        val owner: String,
        val remoteId: String,
        val endpoint: String,
        val language: String
    ) {
        val text = StringBuilder()
        var nextIndex = 0L
        var turns = 0
        var inboxCursor = 0L
        var lastReceipt: Any? = null
    }

    private val sessions = LinkedHashMap<String, Session>()
    private var cachedRoute: Z0liveRoute? = null
    private var cachedAt = 0L

    /** True when this bridge, not the local runtime, owns the request. */
    fun handles(method: String, params: Map<String, Any?>): Boolean {
        if (method !in Z0live.METHODS) return false
        val sessionId = params["sessionId"] as? String
        if (sessionId != null) return sessionId.startsWith(Z0live.SESSION_PREFIX)
        return params["profileId"] == Z0live.PROFILE
    }

    /** Route probe with a short TTL; a failed probe never throws. */
    @Synchronized
    fun route(force: Boolean = false): Z0liveRoute {
        val now = clock()
        // Disabling or removing the token takes effect at once, never after the probe TTL.
        if (!config().enabled) return Z0liveRoute.Local("DISABLED")
        if (config().endpoints.isEmpty() || token() == null) return Z0liveRoute.Local("NOT_CONFIGURED")
        val cached = cachedRoute
        if (!force && cached != null && now - cachedAt < config().probeTtlMs) return cached
        val next = probe()
        cachedRoute = next
        cachedAt = now
        return next
    }

    private fun probe(): Z0liveRoute {
        val current = config()
        if (!current.enabled) return Z0liveRoute.Local("DISABLED")
        val bearer = token() ?: return Z0liveRoute.Local("NOT_CONFIGURED")
        var reason = "UNREACHABLE"
        for (endpoint in current.endpoints.take(Z0live.MAX_ENDPOINTS)) {
            try {
                val response = transport.exchange("GET", "$endpoint/v1/health", bearer, null, current.probeTimeoutMs)
                when (response.code) {
                    200 -> {
                        val health = Z0liveJson.parse(response.body) as? Map<*, *>
                        if (health?.get("ok") == true) return Z0liveRoute.Remote(endpoint, health["version"] as? String)
                        reason = "UNHEALTHY"
                    }
                    401, 403 -> reason = "AUTH_REJECTED"
                    else -> reason = "UNHEALTHY"
                }
            } catch (_: Exception) {
                // Try the next endpoint (LAN, then Tailscale MagicDNS, ...).
            }
        }
        return Z0liveRoute.Local(reason)
    }

    /**
     * Executes one of the six session methods for [owner]. Returns the result object.
     * Throws [Z0liveFallback] when `audio.session.open` cannot reach z0live, so the caller
     * serves the same request locally; throws [AudioFailure] for caller errors.
     */
    @Synchronized
    fun dispatch(owner: String, method: String, params: Map<String, Any?>): Map<String, Any?> = when (method) {
        "audio.capabilities" -> capabilities()
        "audio.session.open" -> open(owner, params)
        "audio.session.append" -> append(owner, string(params, "sessionId"), long(params, "index"), string(params, "text"))
        "audio.session.finish" -> finish(owner, string(params, "sessionId"))
        "audio.session.close" -> close(owner, string(params, "sessionId"))
        "audio.session.status" -> status(owner, string(params, "sessionId"))
        else -> throw AudioFailure("METHOD_NOT_FOUND", "Audio method is not implemented")
    }

    private fun capabilities(): Map<String, Any?> {
        val route = route()
        return mapOf(
            "profileId" to Z0live.PROFILE,
            "available" to (route is Z0liveRoute.Remote),
            "purposes" to listOf("LIVE_TALK", "DICTATION"),
            "methods" to Z0live.METHODS.sorted(),
            "fallback" to "local"
        ) + route.json()
    }

    private fun open(owner: String, params: Map<String, Any?>): Map<String, Any?> {
        val purpose = params["purpose"] as? String ?: "LIVE_TALK"
        if (purpose != "LIVE_TALK" && purpose != "DICTATION") throw AudioFailure("UNSUPPORTED_PROFILE", "z0live serves Live Talk and dictation")
        val language = params["language"] as? String ?: "en-US"
        val requestKey = params["requestKey"] as? String
        if (requestKey != null) sessions.entries.firstOrNull { it.value.owner == owner && it.key.endsWith(":$requestKey") }?.let {
            return sessionInfo(it.key, it.value)
        }
        val route = route()
        if (route !is Z0liveRoute.Remote) throw Z0liveFallback((route as Z0liveRoute.Local).reason)
        val body = Z0liveJson.encode(mapOf(
            "client" to "assistant",
            "transports" to listOf("bidi"),
            "context" to mapOf("surface" to "taku-os", "purpose" to purpose, "language" to language)
        ))
        val response = try {
            call("POST", route, "/v1/realtime/session", body)
        } catch (_: Exception) {
            invalidate()
            throw Z0liveFallback("UNREACHABLE")
        }
        if (response.code != 200) {
            invalidate()
            throw Z0liveFallback(if (response.code == 401 || response.code == 403) "AUTH_REJECTED" else "UNHEALTHY")
        }
        val remoteId = (Z0liveJson.parse(response.body) as? Map<*, *>)?.get("session_id") as? String
            ?: throw Z0liveFallback("UNHEALTHY")
        val id = Z0live.SESSION_PREFIX + UUID.randomUUID() + (requestKey?.let { ":$it" } ?: "")
        val session = Session(owner, remoteId, route.endpoint, language)
        sessions[id] = session
        return sessionInfo(id, session)
    }

    private fun append(owner: String, id: String, index: Long, text: String): Map<String, Any?> {
        val session = owned(owner, id)
        if (index < session.nextIndex) return emptyMap() // retried chunk: already applied
        if (index != session.nextIndex) throw AudioFailure("INVALID_PARAMS", "Chunks must arrive in order")
        if (session.text.length + text.length > Z0live.MAX_TURN_CHARS) throw AudioFailure("INVALID_PARAMS", "A z0live turn holds at most 2000 characters")
        session.text.append(text)
        session.nextIndex++
        // Partial transcript keeps z0live's lanes warm; losing one heartbeat is harmless.
        try {
            remote(session, "POST", "/v1/lanes/turn", Z0liveJson.encode(mapOf(
                "session_id" to session.remoteId, "text" to session.text.toString(), "final" to false
            )))
        } catch (_: Exception) {
        }
        return emptyMap()
    }

    private fun finish(owner: String, id: String): Map<String, Any?> {
        val session = owned(owner, id)
        val text = session.text.toString().trim()
        if (text.isEmpty()) throw AudioFailure("INVALID_STATE", "Nothing was said in this z0live turn")
        val response = try {
            remote(session, "POST", "/v1/lanes/turn", Z0liveJson.encode(mapOf(
                "session_id" to session.remoteId, "text" to text, "final" to true
            )))
        } catch (_: Exception) {
            invalidate()
            throw AudioFailure("PROVIDER_UNAVAILABLE", "z0live is unreachable; the local engine keeps working")
        }
        if (response.code != 200) throw AudioFailure("PROVIDER_UNAVAILABLE", "z0live rejected the turn")
        val reply = Z0liveJson.parse(response.body) as? Map<*, *>
        session.lastReceipt = reply?.get("receipt") ?: reply?.get("epoch")
        session.turns++
        // The next turn starts on the same session with chunk index 0.
        session.text.setLength(0)
        session.nextIndex = 0
        return mapOf("receipt" to session.lastReceipt, "checking" to (reply?.get("checking") == true), "turn" to session.turns)
    }

    private fun close(owner: String, id: String): Map<String, Any?> {
        val session = sessions[id] ?: return emptyMap() // idempotent
        if (session.owner != owner) throw AudioFailure("PERMISSION_DENIED", "This session belongs to another caller")
        sessions.remove(id)
        try {
            remote(session, "POST", "/v1/events", Z0liveJson.encode(listOf(mapOf(
                "type" to "app_state", "session_id" to session.remoteId,
                "data" to mapOf("surface" to "taku-os", "session_end" to true)
            ))))
        } catch (_: Exception) {
            // The broker ends idle sessions itself; local close never fails on the network.
        }
        return emptyMap()
    }

    private fun status(owner: String, id: String): Map<String, Any?> {
        val session = owned(owner, id)
        val lanes = try {
            val response = remote(session, "GET", "/v1/lanes/status?session_id=" + session.remoteId, null)
            if (response.code == 200) Z0liveJson.parse(response.body) else null
        } catch (_: Exception) { null }
        val say = ArrayList<Map<String, Any?>>()
        try {
            val response = remote(session, "GET", "/v1/inbox?after=" + session.inboxCursor, null)
            val items = ((Z0liveJson.parse(response.body) as? Map<*, *>)?.get("items") as? List<*>).orEmpty()
            for (item in items) {
                val entry = item as? Map<*, *> ?: continue
                val itemId = (entry["id"] as? Number)?.toLong() ?: continue
                if (itemId > session.inboxCursor) session.inboxCursor = itemId
                val sid = entry["session_id"] as? String
                val text = entry["say"] as? String
                if (text != null && (sid == null || sid == session.remoteId)) say.add(mapOf("id" to itemId, "say" to text))
            }
        } catch (_: Exception) {
        }
        return sessionInfo(id, session) + mapOf("lanes" to lanes, "downlink" to say, "receipt" to session.lastReceipt)
    }

    private fun sessionInfo(id: String, session: Session): Map<String, Any?> = mapOf(
        "sessionId" to id, "profileId" to Z0live.PROFILE, "route" to "REMOTE",
        "endpoint" to session.endpoint, "language" to session.language,
        "phase" to if (session.text.isEmpty()) "Ready" else "Listening"
    )

    /**
     * One IME Voice-Command turn: opens a short z0live session, sends [instruction] as a single
     * final turn and waits up to [waitMs] for the broker's "say" reply. Returns null on any
     * fallback (disabled, unreachable, no reply in time); the session is always closed.
     * Not synchronized as a whole, so status polls do not hold the bridge lock while waiting.
     */
    fun compose(owner: String, instruction: String, field: String, waitMs: Long = 8000, pollMs: Long = 400,
                sleep: (Long) -> Unit = Thread::sleep): String? {
        val opened = try {
            dispatch(owner, "audio.session.open", mapOf("profileId" to Z0live.PROFILE, "purpose" to "DICTATION", "language" to "en-US"))
        } catch (_: Z0liveFallback) { return null } catch (_: AudioFailure) { return null }
        val id = opened["sessionId"] as String
        try {
            // Skip whatever the inbox already holds, so an older or unscoped "say" is never typed.
            dispatch(owner, "audio.session.status", mapOf("sessionId" to id))
            dispatch(owner, "audio.session.append", mapOf("sessionId" to id, "index" to 0L, "text" to ImeVoiceCommand.prompt(instruction, field).take(Z0live.MAX_TURN_CHARS)))
            dispatch(owner, "audio.session.finish", mapOf("sessionId" to id))
            val deadline = clock() + waitMs
            while (true) {
                val down = dispatch(owner, "audio.session.status", mapOf("sessionId" to id))["downlink"] as? List<*>
                val say = down.orEmpty().mapNotNull { (it as? Map<*, *>)?.get("say") as? String }.joinToString(" ").trim()
                if (say.isNotEmpty()) return ImeVoiceCommand.clean(say).ifEmpty { null }
                if (clock() >= deadline) return null
                sleep(pollMs)
            }
        } catch (_: AudioFailure) {
            return null
        } finally {
            runCatching { dispatch(owner, "audio.session.close", mapOf("sessionId" to id)) }
        }
    }

    fun activeSessions(): Int = synchronized(this) { sessions.size }

    /** Revokes everything a caller owns (client death, policy revocation). */
    @Synchronized
    fun revokeOwner(owner: String) {
        sessions.entries.filter { it.value.owner == owner }.map { it.key }.forEach { close(owner, it) }
    }

    /** Drops every session (bridge disabled or token removed). */
    @Synchronized
    fun revokeAll() {
        sessions.values.map { it.owner }.distinct().forEach(::revokeOwner)
    }

    @Synchronized
    fun invalidate() { cachedRoute = null }

    private fun owned(owner: String, id: String): Session {
        val session = sessions[id] ?: throw AudioFailure("SESSION_NOT_FOUND", "The z0live session does not exist")
        if (session.owner != owner) throw AudioFailure("PERMISSION_DENIED", "This session belongs to another caller")
        return session
    }

    private fun call(method: String, route: Z0liveRoute.Remote, path: String, body: String?) =
        transport.exchange(method, route.endpoint + path, token(), body, config().requestTimeoutMs)

    private fun remote(session: Session, method: String, path: String, body: String?) =
        transport.exchange(method, session.endpoint + path, token(), body, config().requestTimeoutMs)

    private fun string(params: Map<String, Any?>, key: String) =
        params[key] as? String ?: throw AudioFailure("INVALID_PARAMS", "$key is required")

    private fun long(params: Map<String, Any?>, key: String): Long {
        val value = params[key] as? Number ?: throw AudioFailure("INVALID_PARAMS", "$key is required")
        return value.toLong().also { if (it < 0) throw AudioFailure("INVALID_PARAMS", "$key must be >= 0") }
    }
}

/** Settings commands for the open-access `z0live` method. The token never appears in toString or reads. */
sealed class Z0liveCommand {
    open val isCredential: Boolean get() = false
    object Read : Z0liveCommand()
    object Probe : Z0liveCommand()
    data class SetEnabled(val enabled: Boolean) : Z0liveCommand()
    data class SetEndpoints(val endpoints: List<String>) : Z0liveCommand()
    class SaveToken(val token: String) : Z0liveCommand() {
        override val isCredential get() = true
        override fun toString() = "SaveToken([redacted])"
    }
    object RemoveToken : Z0liveCommand() { override val isCredential get() = true }

    companion object {
        fun decode(arg: String?): Z0liveCommand {
            val request = (if (arg == null) null else try { Z0liveJson.parse(arg) } catch (_: Exception) { null }) as? Map<*, *>
                ?: throw AudioFailure("INVALID_ARGUMENT", "Expected a JSON object")
            val action = request["action"] as? String ?: throw AudioFailure("INVALID_ARGUMENT", "action is required")
            val fields = when (action) {
                "read", "probe", "removeToken" -> setOf("action")
                "setEnabled" -> setOf("action", "enabled")
                "setEndpoints" -> setOf("action", "endpoints")
                "saveToken" -> setOf("action", "token")
                else -> throw AudioFailure("UNSUPPORTED_OPERATION", "Unsupported z0live action")
            }
            if (request.keys != fields) throw AudioFailure("INVALID_ARGUMENT", "Fields for $action: ${fields.sorted()}")
            return when (action) {
                "read" -> Read
                "probe" -> Probe
                "removeToken" -> RemoveToken
                "setEnabled" -> SetEnabled(request["enabled"] as? Boolean ?: throw AudioFailure("INVALID_ARGUMENT", "enabled must be boolean"))
                "setEndpoints" -> SetEndpoints(endpoints(request["endpoints"]))
                else -> {
                    val token = request["token"] as? String
                    if (token == null || token.isBlank() || token.length > 512 || token.any { it.isWhitespace() })
                        throw AudioFailure("INVALID_ARGUMENT", "token must be one non-empty word")
                    SaveToken(token)
                }
            }
        }

        fun endpoints(value: Any?): List<String> {
            val list = value as? List<*> ?: throw AudioFailure("INVALID_ARGUMENT", "endpoints must be an array")
            if (list.isEmpty() || list.size > Z0live.MAX_ENDPOINTS) throw AudioFailure("INVALID_ARGUMENT", "1..4 endpoints")
            return list.map { item ->
                val text = (item as? String)?.trimEnd('/') ?: throw AudioFailure("INVALID_ARGUMENT", "endpoint must be a string")
                val uri = try { URI(text) } catch (_: Exception) { throw AudioFailure("INVALID_ARGUMENT", "Invalid endpoint") }
                if (uri.scheme !in setOf("http", "https") || uri.host.isNullOrEmpty() || uri.userInfo != null ||
                    !(uri.rawPath.isNullOrEmpty()) || uri.rawQuery != null || uri.rawFragment != null)
                    throw AudioFailure("INVALID_ARGUMENT", "Endpoint must be http(s)://host[:port]")
                text
            }.distinct()
        }

        fun mask(token: String?): String? = token?.let { if (it.length <= 4) "••••" else "••••" + it.takeLast(4) }

        fun snapshot(config: Z0liveConfig, token: String?, route: Z0liveRoute?, active: Int): Map<String, Any?> = mapOf(
            "enabled" to config.enabled,
            "endpoints" to config.endpoints,
            "configured" to (token != null),
            "masked" to mask(token),
            "profileId" to Z0live.PROFILE,
            "activeSessions" to active,
            "status" to route?.json()
        )
    }
}

/** Minimal strict JSON for the bridge (Android's org.json is not on the host test classpath). */
object Z0liveJson {
    fun encode(value: Any?): String = StringBuilder().also { write(it, value) }.toString()

    private fun write(out: StringBuilder, value: Any?) {
        when (value) {
            null -> out.append("null")
            is String -> quote(out, value)
            is Boolean -> out.append(value)
            is Int, is Long -> out.append(value)
            is Number -> { val d = value.toDouble(); require(d.isFinite()); out.append(d) }
            is Map<*, *> -> {
                out.append('{')
                var first = true
                for ((k, v) in value) {
                    if (!first) out.append(',')
                    first = false
                    quote(out, k as String); out.append(':'); write(out, v)
                }
                out.append('}')
            }
            is Iterable<*> -> {
                out.append('[')
                var first = true
                for (v in value) { if (!first) out.append(','); first = false; write(out, v) }
                out.append(']')
            }
            else -> throw IllegalArgumentException("Unsupported JSON value")
        }
    }

    private fun quote(out: StringBuilder, s: String) {
        out.append('"')
        for (c in s) when {
            c == '"' -> out.append("\\\"")
            c == '\\' -> out.append("\\\\")
            c == '\n' -> out.append("\\n")
            c == '\r' -> out.append("\\r")
            c == '\t' -> out.append("\\t")
            c < ' ' -> out.append(String.format("\\u%04x", c.code))
            else -> out.append(c)
        }
        out.append('"')
    }

    fun parse(text: String): Any? {
        val parser = Parser(text)
        val value = parser.value(0)
        parser.ws()
        require(parser.i == text.length) { "Trailing JSON" }
        return value
    }

    private class Parser(val s: String) {
        var i = 0
        fun ws() { while (i < s.length && s[i] in " \t\r\n") i++ }
        fun value(depth: Int): Any? {
            require(depth < 64) { "JSON too deep" }
            ws()
            require(i < s.length) { "Unexpected end" }
            return when (s[i]) {
                '{' -> {
                    i++
                    val map = LinkedHashMap<String, Any?>()
                    ws()
                    if (s.getOrNull(i) == '}') { i++; return map }
                    while (true) {
                        ws(); require(s.getOrNull(i) == '"') { "Expected key" }
                        val key = string()
                        ws(); require(s.getOrNull(i) == ':') { "Expected :" }; i++
                        map[key] = value(depth + 1)
                        ws()
                        when (s.getOrNull(i)) { ',' -> i++; '}' -> { i++; return map }; else -> throw IllegalArgumentException("Expected , or }") }
                    }
                }
                '[' -> {
                    i++
                    val list = ArrayList<Any?>()
                    ws()
                    if (s.getOrNull(i) == ']') { i++; return list }
                    while (true) {
                        list.add(value(depth + 1))
                        ws()
                        when (s.getOrNull(i)) { ',' -> i++; ']' -> { i++; return list }; else -> throw IllegalArgumentException("Expected , or ]") }
                    }
                }
                '"' -> string()
                't' -> literal("true", true)
                'f' -> literal("false", false)
                'n' -> literal("null", null)
                else -> number()
            }
        }
        fun literal(word: String, result: Any?): Any? {
            require(s.startsWith(word, i)) { "Invalid literal" }
            i += word.length
            return result
        }
        fun number(): Number {
            val start = i
            while (i < s.length && (s[i].isDigit() || s[i] in "+-.eE")) i++
            val token = s.substring(start, i)
            require(token.isNotEmpty() && token != "-") { "Invalid number" }
            return if (token.any { it in ".eE" }) token.toDouble() else token.toLong()
        }
        fun string(): String {
            i++
            val out = StringBuilder()
            while (true) {
                require(i < s.length) { "Unterminated string" }
                val c = s[i++]
                when {
                    c == '"' -> return out.toString()
                    c == '\\' -> {
                        require(i < s.length) { "Bad escape" }
                        when (val e = s[i++]) {
                            '"' -> out.append('"'); '\\' -> out.append('\\'); '/' -> out.append('/')
                            'b' -> out.append('\b'); 'f' -> out.append('\u000c'); 'n' -> out.append('\n')
                            'r' -> out.append('\r'); 't' -> out.append('\t')
                            'u' -> { require(i + 4 <= s.length); out.append(s.substring(i, i + 4).toInt(16).toChar()); i += 4 }
                            else -> throw IllegalArgumentException("Bad escape $e")
                        }
                    }
                    c < ' ' -> throw IllegalArgumentException("Control character in string")
                    else -> out.append(c)
                }
            }
        }
    }
}
