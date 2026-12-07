// SPDX-License-Identifier: Apache-2.0
package org.agentos.audio

/** Host regression for the z0live bridge: routing, the six session methods, fallback and secrets. */

private class FakeBroker : Z0liveTransport {
    data class Call(val method: String, val url: String, val token: String?, val body: String?)
    val calls = ArrayList<Call>()
    val down = HashSet<String>()
    var healthCode = 200
    var inbox = """{"items":[{"id":7,"say":"Build finished","action":null,"params":{},"session_id":"s-1"},{"id":8,"say":"other call","action":null,"params":{},"session_id":"s-9"}]}"""
    override fun exchange(method: String, url: String, token: String?, body: String?, timeoutMs: Int): Z0liveResponse {
        calls.add(Call(method, url, token, body))
        val endpoint = url.substringBefore("/v1/")
        if (endpoint in down) throw java.net.ConnectException("refused")
        if (token != "secret-token") return Z0liveResponse(401, """{"error":"device bearer token required"}""")
        val path = "/v1/" + url.substringAfter("/v1/")
        return when {
            path == "/v1/health" -> Z0liveResponse(healthCode, """{"ok":true,"version":"0.9.0"}""")
            path == "/v1/realtime/session" -> Z0liveResponse(200, """{"session_id":"s-1","transport":"bidi"}""")
            path == "/v1/lanes/turn" -> Z0liveResponse(200,
                if (body!!.contains("\"final\":false")) """{"ok":true,"partial":true,"receipt":{}}"""
                else """{"ok":true,"receipt":{"say":"On it","lane":"smol"},"checking":false}""")
            path.startsWith("/v1/lanes/status") -> Z0liveResponse(200, """{"lanes":[{"id":"smol","state":"idle"}]}""")
            path.startsWith("/v1/inbox") -> Z0liveResponse(200, inbox)
            path == "/v1/events" -> Z0liveResponse(200, """{"accepted":1}""")
            else -> Z0liveResponse(404, """{"error":"not found"}""")
        }
    }
}

private fun check(condition: Boolean, message: String) { if (!condition) throw AssertionError(message) }

private inline fun <reified T : Throwable> expect(block: () -> Unit): T {
    try { block() } catch (error: Throwable) { if (error is T) return error; throw AssertionError("Expected ${T::class.simpleName}, got $error") }
    throw AssertionError("Expected ${T::class.simpleName}")
}

fun main() {
    // JSON round trip, strictness and escaping.
    val encoded = Z0liveJson.encode(mapOf("a" to "q\"\n\u0001", "b" to listOf(1, 2L, true, null), "c" to mapOf<String, Any?>()))
    check(encoded == """{"a":"q\"\n\u0001","b":[1,2,true,null],"c":{}}""", encoded)
    check(Z0liveJson.parse(encoded) == mapOf("a" to "q\"\n\u0001", "b" to listOf(1L, 2L, true, null), "c" to mapOf<String, Any?>()), "round trip")
    expect<IllegalArgumentException> { Z0liveJson.parse("{\"a\":1} x") }
    expect<IllegalArgumentException> { Z0liveJson.parse("[1,]") }

    val broker = FakeBroker()
    var config = Z0liveConfig(enabled = true, endpoints = listOf("http://lan:8791", "http://studio.ts.net:8791"))
    var token: String? = "secret-token"
    var now = 0L
    val bridge = Z0liveBridge({ config }, { token }, broker, { now })

    // Ownership routing: only profile z0live or z0live: sessions go to the bridge.
    check(bridge.handles("audio.session.open", mapOf("profileId" to "z0live")), "open z0live")
    check(!bridge.handles("audio.session.open", mapOf("profileId" to "zipformer")), "local profile stays local")
    check(!bridge.handles("audio.session.append", mapOf("sessionId" to "abc", "profileId" to "z0live")), "local session stays local")
    check(bridge.handles("audio.session.status", mapOf("sessionId" to "z0live:x")), "bridge session")
    check(!bridge.handles("audio.live.text", mapOf("profileId" to "z0live")), "only six methods")
    check(Z0live.METHODS.size == 6, "six methods")

    // Route: first endpoint down -> second (Tailscale) endpoint; probe is cached for the TTL.
    broker.down.add("http://lan:8791")
    val route = bridge.route()
    check(route == Z0liveRoute.Remote("http://studio.ts.net:8791", "0.9.0"), "tailscale route $route")
    val probes = broker.calls.size
    bridge.route(); check(broker.calls.size == probes, "cached probe")
    now += 10_001; bridge.route(); check(broker.calls.size > probes, "probe refreshes after TTL")

    // capabilities -> health.
    val caps = bridge.dispatch("1000:a", "audio.capabilities", mapOf("profileId" to "z0live"))
    check(caps["available"] == true && caps["route"] == "REMOTE", "capabilities $caps")

    // open -> /v1/realtime/session with bidi transport and assistant client.
    val opened = bridge.dispatch("1000:a", "audio.session.open", mapOf("profileId" to "z0live", "purpose" to "LIVE_TALK", "language" to "en-US", "requestKey" to "k1"))
    val sid = opened["sessionId"] as String
    check(sid.startsWith("z0live:"), sid)
    val openCall = broker.calls.last { it.url.endsWith("/v1/realtime/session") }
    check(openCall.body!!.contains("\"client\":\"assistant\"") && openCall.body.contains("\"transports\":[\"bidi\"]"), openCall.body)
    // Repeated requestKey returns the same session without a second broker session.
    val again = bridge.dispatch("1000:a", "audio.session.open", mapOf("profileId" to "z0live", "requestKey" to "k1"))
    check(again["sessionId"] == sid && broker.calls.count { it.url.endsWith("/v1/realtime/session") } == 1, "idempotent open")

    // append -> partial lane turns, in order, deduplicated.
    bridge.dispatch("1000:a", "audio.session.append", mapOf("sessionId" to sid, "index" to 0L, "text" to "reply saying "))
    bridge.dispatch("1000:a", "audio.session.append", mapOf("sessionId" to sid, "index" to 0L, "text" to "reply saying "))
    bridge.dispatch("1000:a", "audio.session.append", mapOf("sessionId" to sid, "index" to 1L, "text" to "I'm 5 min away"))
    expect<AudioFailure> { bridge.dispatch("1000:a", "audio.session.append", mapOf("sessionId" to sid, "index" to 5L, "text" to "x")) }
    val partials = broker.calls.filter { it.url.endsWith("/v1/lanes/turn") }
    check(partials.size == 2 && partials.all { it.body!!.contains("\"final\":false") }, "two partials")

    // Another caller cannot touch the session.
    val denied = expect<AudioFailure> { bridge.dispatch("10123:b", "audio.session.status", mapOf("sessionId" to sid)) }
    check(denied.code == "PERMISSION_DENIED", denied.code)

    // finish -> final lane turn carrying the whole utterance; receipt comes back.
    val finished = bridge.dispatch("1000:a", "audio.session.finish", mapOf("sessionId" to sid))
    val finalCall = broker.calls.last { it.url.endsWith("/v1/lanes/turn") }
    check(finalCall.body!!.contains("\"text\":\"reply saying I'm 5 min away\"") && finalCall.body.contains("\"final\":true"), finalCall.body)
    check((finished["receipt"] as Map<*, *>)["say"] == "On it", "receipt $finished")
    expect<AudioFailure> { bridge.dispatch("1000:a", "audio.session.finish", mapOf("sessionId" to sid)) } // empty next turn

    // status -> lanes + downlink filtered to this call; cursor advances.
    val status = bridge.dispatch("1000:a", "audio.session.status", mapOf("sessionId" to sid))
    check(status["downlink"] == listOf(mapOf("id" to 7L, "say" to "Build finished")), "downlink ${status["downlink"]}")
    check(status["lanes"] is Map<*, *>, "lanes")
    bridge.dispatch("1000:a", "audio.session.status", mapOf("sessionId" to sid))
    check(broker.calls.last().url.endsWith("/v1/inbox?after=8"), broker.calls.last().url)

    // close -> session_end event, idempotent.
    bridge.dispatch("1000:a", "audio.session.close", mapOf("sessionId" to sid))
    val closeCall = broker.calls.last()
    check(closeCall.url.endsWith("/v1/events") && closeCall.body!!.contains("\"session_end\":true"), "close event")
    check(bridge.dispatch("1000:a", "audio.session.close", mapOf("sessionId" to sid)).isEmpty(), "idempotent close")
    check(bridge.activeSessions() == 0, "no sessions")

    // Fallbacks: disabled, no token, rejected token, unreachable. open never blocks the local engine.
    config = config.copy(enabled = false)
    check(expect<Z0liveFallback> { bridge.dispatch("1000:a", "audio.session.open", mapOf("profileId" to "z0live")) }.reason == "DISABLED", "disabled at once")
    check(bridge.route(force = true) == Z0liveRoute.Local("DISABLED"), "disabled route")
    config = config.copy(enabled = true)
    token = null
    check(bridge.route(force = true) == Z0liveRoute.Local("NOT_CONFIGURED"), "no token")
    token = "secret-token"
    check(Z0liveConfig().endpoints.isEmpty() && !Z0liveConfig().enabled, "no built-in broker address, off by default")
    val saved = config
    config = config.copy(endpoints = emptyList())
    check(bridge.route(force = true) == Z0liveRoute.Local("NOT_CONFIGURED"), "no endpoint")
    config = saved
    token = "wrong"
    check(bridge.route(force = true) == Z0liveRoute.Local("AUTH_REJECTED"), "bad token")
    token = "secret-token"
    broker.down.add("http://studio.ts.net:8791")
    bridge.invalidate()
    val fallback = expect<Z0liveFallback> { bridge.dispatch("1000:a", "audio.session.open", mapOf("profileId" to "z0live")) }
    check(fallback.reason == "UNREACHABLE", fallback.reason)

    // A live session survives losing the network: append keeps buffering, finish fails cleanly.
    broker.down.clear(); bridge.invalidate()
    val live = bridge.dispatch("1000:a", "audio.session.open", mapOf("profileId" to "z0live"))["sessionId"] as String
    broker.down.add("http://lan:8791")
    bridge.dispatch("1000:a", "audio.session.append", mapOf("sessionId" to live, "index" to 0L, "text" to "hello"))
    check(expect<AudioFailure> { bridge.dispatch("1000:a", "audio.session.finish", mapOf("sessionId" to live)) }.code == "PROVIDER_UNAVAILABLE", "finish offline")
    bridge.revokeOwner("1000:a")
    check(bridge.activeSessions() == 0, "revoked")

    // Settings commands: strict fields, credential flag, masking, endpoint validation.
    check(Z0liveCommand.decode("""{"action":"read"}""") == Z0liveCommand.Read, "read")
    check(Z0liveCommand.decode("""{"action":"setEnabled","enabled":true}""") == Z0liveCommand.SetEnabled(true), "enable")
    val save = Z0liveCommand.decode("""{"action":"saveToken","token":"abcd1234"}""")
    check(save.isCredential && !save.toString().contains("abcd1234"), "token redacted")
    check(Z0liveCommand.RemoveToken.isCredential && !Z0liveCommand.Probe.isCredential, "credential flags")
    check(Z0liveCommand.decode("""{"action":"setEndpoints","endpoints":["http://100.64.0.1:8791/","https://studio.ts.net:8791"]}""") ==
        Z0liveCommand.SetEndpoints(listOf("http://100.64.0.1:8791", "https://studio.ts.net:8791")), "endpoints")
    for (bad in listOf("""{"action":"read","x":1}""", """{"action":"setEndpoints","endpoints":["file:///etc"]}""",
            """{"action":"setEndpoints","endpoints":["http://u:p@h:1"]}""", """{"action":"setEndpoints","endpoints":["http://h:1/v1"]}""",
            """{"action":"saveToken","token":"a b"}""", """{"action":"setEnabled","enabled":"yes"}""", "nope", null))
        expect<AudioFailure> { Z0liveCommand.decode(bad) }
    check(expect<AudioFailure> { Z0liveCommand.decode("""{"action":"wipe"}""") }.code == "UNSUPPORTED_OPERATION", "unsupported")
    val snapshot = Z0liveCommand.snapshot(config, "abcd1234", bridge.route(force = true), 0)
    check(snapshot["masked"] == "••••1234" && !Z0liveJson.encode(snapshot).contains("abcd1234"), "masked snapshot")
    check(broker.calls.none { it.body?.contains("secret-token") == true || it.url.contains("secret-token") }, "token only in header")

    // IME Voice-Command composing through z0live: one final turn, the say reply, always closed.
    broker.down.clear(); bridge.invalidate()
    broker.inbox = """{"items":[{"id":20,"say":"Sure! \"Running 10 minutes late, sorry!\"","session_id":"s-1"}]}"""
    var slept = 0
    val composed = bridge.compose("ime:10234", "tell her I'm running ten minutes late, politely", "message", sleep = { slept++ })
    check(composed == "Running 10 minutes late, sorry!", "composed $composed")
    val composeTurn = broker.calls.last { it.url.endsWith("/v1/lanes/turn") && it.body!!.contains("\"final\":true") }
    check(composeTurn.body!!.contains("[taku-ime compose]") && composeTurn.body.contains("message field"), composeTurn.body)
    check(bridge.activeSessions() == 0 && slept == 0, "compose closes its session")
    // No reply before the deadline -> null (the IME inserts the transcript instead); still closed.
    broker.inbox = """{"items":[]}"""
    val quiet = bridge.compose("ime:10234", "draft a reply", "text", waitMs = 1000, pollMs = 400, sleep = { now += it })
    check(quiet == null && bridge.activeSessions() == 0, "compose timeout")
    config = config.copy(enabled = false)
    check(bridge.compose("ime:10234", "draft a reply", "text", sleep = {}) == null, "compose disabled -> local")
    config = config.copy(enabled = true)

    // Spoken intents: literal reply templates stay local; anything needing judgment composes.
    fun literal(s: String) = (ImeVoiceCommand.parse(s) as? ImeVoiceIntent.Literal)?.text
    check(literal("reply saying I'm 5 min away") == "I'm 5 min away", "reply saying")
    check(literal("Say \"on my way\".") == "On my way", "say quoted")
    check(literal("tell them that the build is green") == "The build is green", "tell them that")
    check(literal("type hello world") == "Hello world", "type")
    check(ImeVoiceCommand.parse("reply politely that I can't make it") is ImeVoiceIntent.Compose, "politely composes")
    check(ImeVoiceCommand.parse("what time is the meeting") is ImeVoiceIntent.Compose, "free instruction composes")
    check(ImeVoiceCommand.parse("translate thank you in japanese") is ImeVoiceIntent.Compose, "translate composes")
    check(ImeVoiceCommand.fieldHint("com.secret.app") == "text" && ImeVoiceCommand.fieldHint("EMAIL") == "email", "coarse field hint")
    check(ImeVoiceCommand.clean("Here's a reply: \"Ok see you\"") == "Ok see you", "clean wrapper")

    // Session table: owner-bound, superseding, final text only on a completed capture.
    val voices = ImeVoiceSessions()
    val first = voices.start(10234, ImeVoiceMode.DIRECT, "message")
    voices.update(first.id) { it.audioSession = "a-1" }
    check(voices.event(first.id, "Running", null, false, null) == null && voices.get(10234, first.id).phase == ImeVoicePhase.LISTENING, "listening")
    voices.event(first.id, "Text", "hello", false, null)
    check(voices.get(10234, first.id).preview == "hello" && voices.get(10234, first.id).text == "", "partial preview only")
    voices.event(first.id, "Text", "hello there", true, null)
    voices.event(first.id, "Text", "again", false, null)
    check(voices.get(10234, first.id).preview == "hello there again", "preview after final")
    check(voices.event(first.id, "Closed", null, false, "completed") == "hello there", "final text")
    check(expect<AudioFailure> { voices.get(10999, first.id) }.code == "PERMISSION_DENIED", "other uid")
    val failed = voices.start(10234, ImeVoiceMode.COMMAND, "text")
    voices.event(failed.id, "Text", "half heard", false, null)
    check(voices.event(failed.id, "Closed", null, false, "ENGINE_FAILED") == null && voices.get(10234, failed.id).phase == ImeVoicePhase.FAILED, "failure inserts nothing")
    val a = voices.start(10234, ImeVoiceMode.DIRECT, "text")
    val b = voices.start(10234, ImeVoiceMode.DIRECT, "text")
    check(voices.get(10234, a.id).phase == ImeVoicePhase.CANCELLED && voices.live().map { it.id } == listOf(b.id), "new start supersedes")
    check(voices.event(b.id, "Closed", null, false, "completed") == null && voices.get(10234, b.id).error == "NO_SPEECH", "silence is not text")

    println("PASS Z0liveBridgeTest: tailscale route probe/TTL, six session methods, ownership, idempotent open/append/close, downlink inbox, local fallback reasons, strict settings and token redaction, IME compose/intents/sessions")
}
